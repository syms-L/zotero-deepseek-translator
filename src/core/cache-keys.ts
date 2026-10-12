import { getBaseUrl, getModel } from "../storage/credential-store";
import { cacheKey, type CacheKeyParts } from "../storage/translation-cache";
import { fingerprint } from "./hash";
import { buildSystemPrompt } from "./prompt";
import { getTranslationSettings, targetLanguageName } from "./settings";
import { SEGMENTER_VERSION } from "./text-segmenter";
import type { AttachmentDocument, PageRecord, SegmentRecord } from "./types";

/**
 * The cache key of one segment, computed the same way everywhere.
 *
 * It lives in its own module because two very different places need it - the
 * document builder, which restores cached translations when a document is opened
 * (resume), and the translation service, which stores new ones - and a key that
 * drifted between the two would silently turn every cache hit into a miss.
 */
export function segmentCacheKey(
  document_: Pick<AttachmentDocument, "attachmentKey" | "attachmentHash">,
  page: Pick<PageRecord, "pageIndex">,
  segment: Pick<SegmentRecord, "ordinal" | "sourceHash">,
  options: {
    /** Overrides the current settings, for callers that already read them. */
    systemPrompt?: string;
  } = {},
): string {
  const settings = getTranslationSettings();
  const systemPrompt =
    options.systemPrompt ??
    buildSystemPrompt({
      targetLanguage: targetLanguageName(settings.targetLang),
      sourceLanguage: settings.sourceLang,
      customPrompt: settings.systemPrompt,
      translateReferences: settings.translateReferences,
    });
  const isLlm = settings.providerId === "deepseek";
  const parts: CacheKeyParts = {
    attachmentKey: document_.attachmentKey,
    attachmentHash: document_.attachmentHash,
    pageIndex: page.pageIndex,
    ordinal: segment.ordinal,
    sourceHash: segment.sourceHash,
    sourceLang: settings.sourceLang,
    targetLang: settings.targetLang,
    model: isLlm ? getModel() : "",
    baseUrl: isLlm ? getBaseUrl() : "",
    promptHash: fingerprint(systemPrompt),
    segmenterVersion: SEGMENTER_VERSION,
  };
  return cacheKey(parts);
}
