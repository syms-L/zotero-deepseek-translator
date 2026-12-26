import { createDispatcher } from "../adapters/dispatcher";
import { Cancellation } from "../adapters/translation-provider";
import type { CancellationSignal } from "../adapters/translation-provider";
import { buildSystemPrompt, buildUserPrompt } from "./prompt";
import {
  getTranslationSettings,
  isPluginEnabled,
  targetLanguageName,
} from "./settings";
import {
  protectSymbolSpans,
  restoreSymbolSpans,
  stripLatexMarkup,
} from "./text-segmenter";

export interface SelectionTranslationResult {
  sourceText: string;
  targetText: string;
  provider: string;
}

export type SelectionValidation = "ok" | "empty" | "too_long";

export function validateSelection(
  text: string,
  maxChars: number,
): SelectionValidation {
  const length = text.trim().length;
  if (!length) {
    return "empty";
  }
  if (length > maxChars) {
    return "too_long";
  }
  return "ok";
}

/**
 * Translates an arbitrary native-Reader selection without coupling the Reader
 * event layer to provider implementations or their response formats.
 */
export async function translateSelection(
  sourceText: string,
  signal: CancellationSignal,
): Promise<SelectionTranslationResult> {
  if (!isPluginEnabled()) {
    throw new Error("DeepSeek Academic Translator is disabled in preferences");
  }
  const normalized = sourceText.replace(/\s+/g, " ").trim();
  if (!normalized) {
    throw new Error("The selection is empty");
  }

  const settings = getTranslationSettings();
  const dispatcher = await createDispatcher();
  const { text, spans } = protectSymbolSpans(normalized);
  const systemPrompt = buildSystemPrompt({
    targetLanguage: targetLanguageName(settings.targetLang),
    sourceLanguage: settings.sourceLang,
    customPrompt: settings.systemPrompt,
    translateReferences: settings.translateReferences,
  });
  const userPrompt = buildUserPrompt({ sourceText: text });

  const response = await dispatcher.translate({
    sourceText: text,
    systemPrompt,
    userPrompt,
    sourceLang: settings.sourceLang,
    targetLang: settings.targetLang,
    signal,
    maxOutputTokens: Math.min(
      4000,
      Math.max(256, Math.round(text.length * (spans.length ? 3 : 1.2))),
    ),
  });
  signal.throwIfCancelled();

  const cleaned = stripLatexMarkup(response.targetText).trim();
  return {
    sourceText: normalized,
    targetText: restoreSymbolSpans(cleaned, spans),
    provider: dispatcher.label,
  };
}

/** Coordinates cancellation between consecutive selection popups. */
export class SelectionTranslationSession {
  private current: Cancellation | null = null;

  begin(): Cancellation {
    this.cancel();
    const cancellation = new Cancellation();
    this.current = cancellation;
    return cancellation;
  }

  finish(cancellation: Cancellation): void {
    if (this.current === cancellation) {
      this.current = null;
    }
  }

  cancel(): void {
    this.current?.cancel();
    this.current = null;
  }
}
