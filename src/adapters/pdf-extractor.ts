import { logger } from "../core/logger";
import type { ExtractionReport, TranslationErrorCode } from "../core/types";
import { analyzeDocumentLayout, extractPageLayout } from "./pdf-blocks";
import type { BlockRect, PageBlock } from "./pdf-blocks";
import { getPageCount } from "./pdf-renderer";

/**
 * PDF -> positioned blocks, page by page.
 *
 * Stage 2 used Zotero's PDF worker, which returns one flat string per page.
 * That is enough to translate, but not enough to *place* a translation, and it
 * loses where the figures are. pdf.js (already bundled for rendering) gives text
 * with positions and fonts plus the rectangles of the images, so it is used
 * here instead; see docs/architecture.md D7.
 *
 * A missing text layer is still reported explicitly rather than silently
 * producing empty pages (requirement 4.1).
 */

const MODULE = "pdf";

/** Above this share of empty pages the file is treated as having no text layer. */
const BLANK_PAGE_RATIO_LIMIT = 0.6;

/** Running heads/feet are only meaningful with enough pages. */
const REPEATED_LINE_MIN_PAGES = 4;

/** Share of pages a line must appear on to count as a running head/foot. */
const REPEATED_LINE_RATIO = 0.6;

export class ExtractionError extends Error {
  readonly code: TranslationErrorCode;

  constructor(code: TranslationErrorCode, message: string, detail?: string) {
    super(detail ? `${message} (${detail})` : message);
    this.name = "ExtractionError";
    this.code = code;
  }
}

export interface ExtractedPage {
  pageIndex: number;
  /** PDF page size in points. */
  width: number;
  height: number;
  /** Concatenated block text, used for hashing and the plain-text fallback. */
  text: string;
  blocks: PageBlock[];
  images: BlockRect[];
}

export interface PdfExtractionResult {
  attachmentID: number;
  /** One entry per page, 0-based. */
  pages: ExtractedPage[];
  report: ExtractionReport;
}

export async function extractPdfPages(
  attachmentID: number,
): Promise<PdfExtractionResult> {
  const attachment = Zotero.Items.get(attachmentID);
  if (!attachment) {
    throw new ExtractionError(
      "not_attachment",
      `No item with id ${attachmentID}`,
    );
  }
  if (!attachment.isPDFAttachment()) {
    throw new ExtractionError(
      "not_pdf",
      "The selected item is not a PDF attachment",
    );
  }

  const path = await attachment.getFilePathAsync();
  if (!path) {
    throw new ExtractionError("missing_file", "The PDF file is not available");
  }

  logger.info(
    MODULE,
    `extracting text for attachment ${attachment.libraryKey}`,
  );
  const startedAt = Date.now();

  let totalPages: number;
  try {
    totalPages = await getPageCount(attachmentID);
  } catch (error) {
    throw new ExtractionError(
      "extraction_failed",
      "The PDF could not be opened",
      error instanceof Error ? error.message : String(error),
    );
  }
  if (!totalPages) {
    throw new ExtractionError(
      "no_text_layer",
      "No text layer found - this looks like a scanned PDF",
    );
  }

  const layoutProfile =
    totalPages >= 3
      ? await analyzeDocumentLayout(attachmentID, totalPages)
      : undefined;

  const warnings: string[] = [];
  const pages: ExtractedPage[] = [];
  for (let pageIndex = 0; pageIndex < totalPages; pageIndex++) {
    const layout = await extractPageLayout(
      attachmentID,
      pageIndex,
      layoutProfile,
    );
    const text = layout.blocks
      .map((block) => block.text)
      .filter(Boolean)
      .join("\n\n");
    pages.push({
      pageIndex,
      width: layout.width,
      height: layout.height,
      text,
      blocks: layout.blocks,
      images: layout.images,
    });
    if (!text && layout.images.length) {
      warnings.push(
        `page ${pageIndex + 1} has images but no text (scanned page?)`,
      );
    }
    /**
     * Hand the main thread back between pages.
     *
     * pdf.js runs without a worker here, so every page is parsed and rendered
     * synchronously on the same thread Zotero's own UI (including a native
     * reader loading in another tab) runs on. Without this yield a long file is
     * one uninterrupted block of CPU and the whole application stutters;
     * with it, the window repaints and queued work runs between pages.
     */
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  const pageTexts = pages.map((page) => page.text);
  const blankPages = pages
    .filter((page) => !page.text)
    .map((page) => page.pageIndex);

  const blankRatio = pages.length ? blankPages.length / pages.length : 1;
  if (blankRatio > BLANK_PAGE_RATIO_LIMIT) {
    throw new ExtractionError(
      "no_text_layer",
      "Most pages contain no extractable text - this looks like a scanned PDF",
      `${blankPages.length}/${pages.length} pages empty`,
    );
  }

  const repeatedLines =
    pages.length >= REPEATED_LINE_MIN_PAGES
      ? detectRepeatedLines(pageTexts)
      : [];
  if (repeatedLines.length) {
    warnings.push(
      `possible running heads/feet on most pages: ${repeatedLines.slice(0, 3).join(" | ")}`,
    );
  }

  const report: ExtractionReport = {
    strategy: "pdfjs-blocks",
    totalPages,
    extractedPages: pages.length - blankPages.length,
    blankPages,
    repeatedLines,
    warnings,
  };

  logger.info(
    MODULE,
    `extracted ${pages.length} page(s) from ${attachment.libraryKey} in ${Date.now() - startedAt} ms ` +
      `(strategy=${report.strategy}, blank=${blankPages.length}, ` +
      `chars=${pageTexts.reduce((sum, text) => sum + text.length, 0)}, ` +
      `blocks=${pages.reduce((sum, page) => sum + page.blocks.length, 0)}, ` +
      `images=${pages.reduce((sum, page) => sum + page.images.length, 0)})`,
  );
  for (const warning of warnings) {
    logger.warn(MODULE, warning);
  }

  return { attachmentID, pages, report };
}

/**
 * Finds lines that repeat at the top or bottom of most pages - typically
 * running heads, journal names or page numbers. Detected only; nothing is
 * stripped from the page text.
 */
function detectRepeatedLines(pageTexts: string[]): string[] {
  const counts = new Map<string, number>();
  for (const pageText of pageTexts) {
    const lines = pageText.split("\n").filter((line) => line.trim());
    if (!lines.length) {
      continue;
    }
    const candidates = new Set(
      [lines[0], lines[lines.length - 1]]
        .map((line) => line.trim())
        .filter((line) => line.length > 1 && line.length <= 80),
    );
    for (const candidate of candidates) {
      counts.set(candidate, (counts.get(candidate) ?? 0) + 1);
    }
  }

  const threshold = Math.ceil(pageTexts.length * REPEATED_LINE_RATIO);
  return [...counts.entries()]
    .filter(([, count]) => count >= threshold)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([line]) => line);
}
