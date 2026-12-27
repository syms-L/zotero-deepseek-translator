import { config } from "../../package.json";
import { DEFAULT_SYSTEM_PROMPT } from "./prompt";

/**
 * Typed access to every preference the translation pipeline reads.
 * A single place, so stage 6 only has to add the UI on top.
 */

const PREFIX = config.prefsPrefix;

export interface TranslationSettings {
  /** Selected translation source: a provider id or "auto". */
  providerId: string;
  targetLang: string;
  sourceLang: string;
  systemPrompt: string;
  translateReferences: boolean;
  thinkingEnabled: boolean;
  reasoningEffort: string;
  concurrency: number;
  timeoutMs: number;
  maxRetries: number;
  segmentMaxChars: number;
  contextMaxChars: number;
  /** Longest text handed to a machine-translation backend in one request. */
  mtChunkChars: number;
  /** Minimum spacing between requests to the same machine-translation service. */
  mtMinIntervalMs: number;
  /** How long an availability probe may take before the backend is skipped. */
  probeTimeoutMs: number;
  /** Whether finished translations are stored in the persistent cache. */
  cacheEnabled: boolean;
  /** Pages pre-translated on either side of the page on screen. */
  prefetchRadius: number;
  /** Master switch for pre-translation; the radius only applies when on. */
  prefetchEnabled: boolean;
  /** Translate the page as soon as it is shown. */
  autoTranslatePage: boolean;
  /** Generate a compact AI summary automatically after translation (default off). */
  aiAutoSummary: boolean;
  /** Translate text selected in the native PDF reader popup (default off). */
  selectionPopupEnabled: boolean;
  /** User-supplied CSV glossary (`source,target` per line). */
  glossaryCsv: string;
  /** How many log lines the item pane's compact strip may show. */
  logLines: number;
}

function getString(key: string, fallback: string): string {
  try {
    const value = Zotero.Prefs.get(`${PREFIX}.${key}`, true);
    return typeof value === "string" ? value : fallback;
  } catch {
    return fallback;
  }
}

function getNumber(key: string, fallback: number): number {
  try {
    const value = Zotero.Prefs.get(`${PREFIX}.${key}`, true);
    return typeof value === "number" && Number.isFinite(value)
      ? value
      : fallback;
  } catch {
    return fallback;
  }
}

function getBoolean(key: string, fallback: boolean): boolean {
  try {
    const value = Zotero.Prefs.get(`${PREFIX}.${key}`, true);
    return typeof value === "boolean" ? value : fallback;
  } catch {
    return fallback;
  }
}

export function isPluginEnabled(): boolean {
  return getBoolean("enable", true);
}

export function getTranslationSettings(): TranslationSettings {
  const custom = getString("translate.systemPrompt", "").trim();
  return {
    providerId: getString("translate.provider", "deepseek"),
    targetLang: getString("translate.targetLang", "zh-CN"),
    sourceLang: getString("translate.sourceLang", "auto"),
    systemPrompt: custom || DEFAULT_SYSTEM_PROMPT,
    translateReferences: getBoolean("translate.translateReferences", false),
    thinkingEnabled: getBoolean("translate.thinkingEnabled", false),
    reasoningEffort: getString("translate.reasoningEffort", "high"),
    concurrency: clamp(getNumber("perf.concurrency", 3), 1, 10),
    timeoutMs: clamp(getNumber("perf.timeoutMs", 30_000), 5_000, 300_000),
    maxRetries: clamp(getNumber("perf.maxRetries", 3), 0, 8),
    segmentMaxChars: clamp(getNumber("perf.segmentMaxChars", 1200), 200, 4000),
    contextMaxChars: clamp(getNumber("perf.contextMaxChars", 2000), 0, 8000),
    mtChunkChars: clamp(getNumber("mt.chunkChars", 2000), 100, 10_000),
    mtMinIntervalMs: clamp(getNumber("mt.minIntervalMs", 200), 0, 10_000),
    probeTimeoutMs: clamp(getNumber("mt.probeTimeoutMs", 8000), 1000, 60_000),
    cacheEnabled: getBoolean("cache.enabled", true),
    prefetchRadius: clamp(getNumber("prefetch.radius", 2), 0, 10),
    prefetchEnabled: getBoolean("prefetch.enabled", true),
    autoTranslatePage: getBoolean("translate.auto", false),
    aiAutoSummary: getBoolean("ai.autoSummary", false),
    selectionPopupEnabled: getBoolean("reader.selectionPopup", false),
    glossaryCsv: getString("translate.glossaryCsv", ""),
    logLines: Math.round(clamp(getNumber("ui.logLines", 5), 1, 15)),
  };
}

/** Human-readable target language name for the prompt. */
export function targetLanguageName(code: string): string {
  switch (code) {
    case "zh-CN":
      return "Simplified Chinese";
    case "zh-TW":
      return "Traditional Chinese";
    case "en-US":
      return "English";
    case "ja-JP":
      return "Japanese";
    default:
      return code;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}
