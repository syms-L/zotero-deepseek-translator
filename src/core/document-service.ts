import { ExtractionError, extractPdfPages } from "../adapters/pdf-extractor";
import type { ExtractedPage } from "../adapters/pdf-extractor";
import { getAutoOrder } from "../adapters/provider-config";
import { getBaseUrl, getModel } from "../storage/credential-store";
import { getCached, loadCache } from "../storage/translation-cache";
import { segmentCacheKey } from "./cache-keys";
import { findSegmentNeighbors } from "./continuation";
import { fingerprint } from "./hash";
import { logger } from "./logger";
import {
  isPostReferenceSectionHeading,
  isReferenceHeading,
  looksLikeReference,
  assignFormulaPlaceholders,
  protectSymbolSpans,
  SEGMENTER_VERSION,
} from "./text-segmenter";
import { getTranslationSettings } from "./settings";
import type { AttachmentDocument, PageRecord, SegmentRecord } from "./types";

/**
 * Owns the extracted documents for this session.
 *
 * Stage 2 keeps them in memory: the workspace can be closed and reopened
 * without re-extracting, but nothing survives a Zotero restart yet. Stage 4
 * replaces the `Map` with the persistent cache without changing this API, which
 * is why every caller goes through `ensureDocument()` instead of touching
 * extraction directly.
 *
 * Concurrent calls for the same attachment share one extraction - opening the
 * workspace twice must never run the extractor twice.
 */

const MODULE = "document";

const documents = new Map<number, AttachmentDocument>();
const documentFingerprints = new Map<number, string>();
const inflight = new Map<number, Promise<AttachmentDocument>>();

function currentSettingsFingerprint(): string {
  const s = getTranslationSettings();
  return JSON.stringify([
    s.providerId,
    s.sourceLang,
    s.targetLang,
    s.translateReferences,
    s.cacheEnabled,
    s.thinkingEnabled,
    s.reasoningEffort,
    s.systemPrompt,
    s.providerId === "deepseek" ? getModel() : "",
    s.providerId === "deepseek" ? getBaseUrl() : "",
    s.providerId === "auto" ? [...getAutoOrder()].sort().join(",") : "",
  ]);
}

export function getDocument(attachmentID: number): AttachmentDocument | null {
  return documents.get(attachmentID) ?? null;
}

export function listDocuments(): AttachmentDocument[] {
  return [...documents.values()];
}

export function isExtracting(attachmentID: number): boolean {
  return inflight.has(attachmentID);
}

/**
 * Returns the document for an attachment, extracting it on first use.
 * Errors surface to the caller with a stable error code.
 */
export async function ensureDocument(
  attachmentID: number,
): Promise<AttachmentDocument> {
  const sig = currentSettingsFingerprint();
  const existing = documents.get(attachmentID);
  if (existing && documentFingerprints.get(attachmentID) === sig) {
    return existing;
  }
  if (existing) {
    invalidateDocument(attachmentID);
  }
  const pending = inflight.get(attachmentID);
  if (pending) {
    return pending;
  }

  const promise = buildDocument(attachmentID)
    .then((document) => {
      documents.set(attachmentID, document);
      documentFingerprints.set(attachmentID, sig);
      return document;
    })
    .finally(() => {
      inflight.delete(attachmentID);
    });

  inflight.set(attachmentID, promise);
  return promise;
}

export function invalidateDocument(attachmentID: number): void {
  documents.delete(attachmentID);
  documentFingerprints.delete(attachmentID);
  logger.debug(MODULE, `invalidated document for attachment ${attachmentID}`);
}

export function clearDocuments(): void {
  documents.clear();
  documentFingerprints.clear();
  inflight.clear();
}

async function buildDocument(
  attachmentID: number,
): Promise<AttachmentDocument> {
  const attachment = Zotero.Items.get(attachmentID);
  if (!attachment) {
    throw new ExtractionError(
      "not_attachment",
      `No item with id ${attachmentID}`,
    );
  }

  const extraction = await extractPdfPages(attachmentID);
  const now = Date.now();

  const referenceSection = { active: false };
  const pages: PageRecord[] = extraction.pages.map((page) =>
    buildPage(attachmentID, page, now, referenceSection),
  );

  let attachmentHash: string | null = null;
  try {
    attachmentHash = (await attachment.attachmentHash) ?? null;
  } catch (error) {
    // A missing hash only weakens cache invalidation; it must not block work.
    logger.warn(
      MODULE,
      `could not read attachment hash for ${attachment.libraryKey}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const document: AttachmentDocument = {
    attachmentID,
    libraryID: attachment.libraryID,
    attachmentKey: attachment.libraryKey,
    attachmentHash,
    pageCount: pages.length,
    pages,
    status: "pending",
    extraction: extraction.report,
    createdAt: now,
    updatedAt: now,
  };

  /**
   * Resume: a translation cached in an earlier session is applied to the page
   * model here, so a reopened workspace paints finished pages immediately and
   * never pays for them again. Cache identity includes the attachment's bytes,
   * the model, the prompt and the segmenter version (see storage/
   * translation-cache.ts), so anything that would change the answer misses.
   */
  const settings = getTranslationSettings();
  const cached = settings.cacheEnabled
    ? await loadCache(document.attachmentKey, attachmentHash)
    : new Map();
  if (cached.size) {
    const translateReferences = settings.translateReferences;
    const isTranslatable = (segment: SegmentRecord): boolean =>
      segment.kind === "paragraph" ||
      (segment.kind === "reference" && translateReferences);
    let restored = 0;
    for (const page of document.pages) {
      for (const segment of page.segments) {
        if (!isTranslatable(segment)) {
          continue;
        }
        const entry = getCached(
          document.attachmentKey,
          segmentCacheKey(document, page, segment, {
            contextKey: findSegmentNeighbors(document, segment)
              .cacheDiscriminator,
          }),
        );
        if (!entry) {
          continue;
        }
        segment.targetText = entry.targetText;
        segment.renderText = entry.renderText ?? entry.targetText;
        segment.richTextMode = entry.richTextMode ?? false;
        assignFormulaPlaceholders(
          segment.inlineFormulas ?? [],
          protectSymbolSpans(segment.sourceText).spans,
        );
        if (entry.formulaMathML) {
          for (const formula of segment.inlineFormulas ?? []) {
            formula.mathml = entry.formulaMathML[formula.text];
          }
        }
        segment.status = "done";
        segment.errorCode = null;
        segment.updatedAt = entry.createdAt;
        restored++;
      }
      const prose = page.segments.filter(isTranslatable);
      page.doneCount = prose.filter((s) => s.status === "done").length;
      page.status =
        page.doneCount === 0
          ? "pending"
          : page.doneCount === prose.length
            ? "done"
            : "partial";
    }
    if (restored) {
      logger.info(
        MODULE,
        `restored ${restored} cached translation(s) for ${document.attachmentKey}`,
      );
    }
  }

  logger.info(
    MODULE,
    `built document for ${attachment.libraryKey}: ${pages.length} page(s), ` +
      `segmenter v${SEGMENTER_VERSION}, ` +
      `segments=${pages.reduce((sum, page) => sum + page.segments.length, 0)}`,
  );
  return document;
}

function buildPage(
  attachmentID: number,
  page: ExtractedPage,
  now: number,
  referenceSection: { active: boolean },
): PageRecord {
  // Blocks arrive in reading order and already carry their position, type size
  // and kind, so nothing has to be re-segmented here. text-segmenter is still
  // the source of the formula heuristic for the blocks' classification.
  const segments: SegmentRecord[] = page.blocks.map((block, ordinal) => {
    const sourceHash = fingerprint(block.text);
    if (
      referenceSection.active &&
      block.kind === "paragraph" &&
      isPostReferenceSectionHeading(block.text)
    ) {
      // Appendix / Supplementary / Methods after References resume normal prose.
      referenceSection.active = false;
    }
    /**
     * Reference entries are marked here rather than translated and thrown away
     * later: the kind is what keeps them out of the request queue, out of the
     * "pending" count and out of the progress percentage (requirement 6.5).
     */
    const kind =
      block.kind === "paragraph" &&
      (referenceSection.active || looksLikeReference(block.text))
        ? "reference"
        : block.kind;
    // Keep the heading itself translatable, then mark everything after it.
    if (isReferenceHeading(block.text)) {
      referenceSection.active = true;
    }
    return {
      segmentID: `${attachmentID}:${page.pageIndex}:${ordinal}:${sourceHash}`,
      attachmentID,
      pageIndex: page.pageIndex,
      ordinal,
      kind,
      rect: block.rect,
      fontSize: block.fontSize,
      bold: block.bold,
      leadInBold: block.leadInBold,
      indent: block.indent,
      column: block.column,
      inlineFormulas: block.inlineFormulas ?? [],
      sourceText: block.text,
      sourceHash,
      targetText: null,
      status: "pending",
      attempts: 0,
      errorCode: null,
      createdAt: now,
      updatedAt: now,
    };
  });

  return {
    attachmentID,
    pageIndex: page.pageIndex,
    width: page.width,
    height: page.height,
    images: page.images,
    imageCount: page.images.length,
    // Printed page labels are not available yet; null means "unknown", and the
    // UI falls back to the physical page number.
    displayLabel: null,
    text: page.text,
    textHash: fingerprint(page.text),
    segments,
    status: page.text ? "pending" : "done",
    doneCount: 0,
    error: null,
    createdAt: now,
    updatedAt: now,
  };
}
