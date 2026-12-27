import { getAutoOrder } from "../adapters/provider-config";
import { getBaseUrl, getModel } from "../storage/credential-store";
import { cacheKey, type CacheKeyParts } from "../storage/translation-cache";
import { fingerprint } from "./hash";
import { buildSystemPrompt, PROMPT_VERSION } from "./prompt";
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
    /** Marks translations whose result depends on a continuation context. */
    contextKey?: string;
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
  const modelKey = isLlm
    ? `deepseek:${getModel()}:think=${settings.thinkingEnabled ? settings.reasoningEffort : "off"}`
    : settings.providerId === "auto"
      ? `auto:${[...getAutoOrder()].sort().join(",")}`
      : settings.providerId;
  const parts: CacheKeyParts = {
    attachmentKey: document_.attachmentKey,
    attachmentHash: document_.attachmentHash,
    pageIndex: page.pageIndex,
    ordinal: segment.ordinal,
    sourceHash: segment.sourceHash,
    sourceLang: settings.sourceLang,
    targetLang: settings.targetLang,
    // Separate LLM rich-text cache entries from MT plain-text entries,
    // distinguish thinking mode settings, and reflect auto-pool selection.
    model: modelKey,
    baseUrl: isLlm ? getBaseUrl() : "",
    // The version is folded in so that a prompt change invalidates cached
    // translations even for readers who supplied their own prompt: their text
    // never changes, but the rules around it (here, the symbol placeholders) do.
    promptHash: fingerprint(
      `${PROMPT_VERSION}\u0000${systemPrompt}\u0000${options.contextKey ?? ""}`,
    ),
    segmenterVersion: SEGMENTER_VERSION,
  };
  return cacheKey(parts);
}
