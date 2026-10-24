/**
 * Rejects responses that are not translations.
 *
 * Why this exists: free machine-translation endpoints answer with their *error
 * text* and a 200 status. The user saw a page where the Chinese column contained
 * "AUTO' IS AN INVALID SOURCE LANGUAGE. EXAMPLE: LANGPAIR=EN|IT ..." repeated
 * once per chunk: the request URL had been built wrong for that service, every
 * chunk came back as an error sentence, and nothing in the pipeline looked at
 * what the text actually said.
 *
 * Three signals are checked, all of them cheap and all of them about what the
 * text *is* rather than who sent it:
 *
 *  1. **Error sentences.** A fixed list of phrases the free services use, plus
 *     markup. A phrase only counts when the *source* does not contain it, so a
 *     paper about API errors cannot be flagged by quoting itself.
 *  2. **Repetition.** A paragraph of prose almost never contains the same
 *     sentence three times; an error message repeated per chunk always does.
 *  3. **Language.** If the source is prose and the target is Chinese but the
 *     answer has no CJK characters at all, the service did not translate it.
 *     Reference lists and equations are exempt: they carry no sentence
 *     punctuation and are deliberately returned unchanged.
 */

export interface ValidationInput {
  sourceText: string;
  targetText: string;
  /** Provider id, for the log message only. */
  provider: string;
  /**
   * `llm` backends are told to return reference entries and equations unchanged,
   * so an identical answer is deliberate there; `mt` services should always
   * translate, and an identical answer means they did not.
   */
  providerKind: "llm" | "mt";
  /** Target language code, e.g. `zh-CN`. */
  targetLang: string;
  /** Structured JSON is expected when formula metadata was supplied. */
  allowStructured?: boolean;
}

export type ValidationResult =
  | { valid: true }
  | { valid: false; reason: string };

/**
 * Phrases the free services put in a 200 response when they refuse the request.
 *
 * Deliberately specific: a false positive costs a failed segment, so the list
 * holds wording that a translation would not contain (rather than words like
 * "error" or "quota", which a paper may legitimately discuss).
 */
const ERROR_SIGNATURES: RegExp[] = [
  /invalid\s+(source|target)\s+language/i,
  /langpair\s*=/i,
  /almost all languages supported/i,
  /query length limit/i,
  /available free translations/i,
  /mymemory warning/i,
  /too many requests/i,
  /rate limit (exceeded|reached)/i,
  /quota (exceeded|exhausted|reached)/i,
  /invalid api key/i,
  /api key (is )?(missing|required|invalid)/i,
  /service (temporarily )?unavailable/i,
  /bad gateway/i,
  /internal server error/i,
  /translation (failed|error)/i,
  /no translation (was )?(found|available)/i,
  /unexpected (response|error)/i,
  /<!doctype html/i,
  /<html[\s>]/i,
];

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const LATIN_LETTER = /[A-Za-z]/g;

/** A source this long in Latin letters is prose worth checking. */
const PROSE_LETTERS = 120;
/** Words a sentence needs before it counts as prose. */
const PROSE_SENTENCE_WORDS = 4;
/** Whole sentences a source needs before the language check applies. */
const PROSE_SENTENCES = 2;

export function validateTranslation(input: ValidationInput): ValidationResult {
  const source = input.sourceText;
  const target = input.targetText;
  if (!target.trim()) {
    return { valid: false, reason: "the response was empty" };
  }

  const sourceLower = source.toLowerCase();
  for (const pattern of ERROR_SIGNATURES) {
    const match = pattern.exec(target);
    if (match && !sourceLower.includes(match[0].toLowerCase())) {
      return {
        valid: false,
        reason: `the response looks like an error message ("${match[0].slice(0, 60)}")`,
      };
    }
  }

  if (
    !input.allowStructured &&
    target.trim().startsWith("{") &&
    target.trim().endsWith("}")
  ) {
    return { valid: false, reason: "the response is a JSON object" };
  }

  const repeated = repetitionRatio(target);
  if (repeated !== null && repeated > 0.5) {
    return {
      valid: false,
      reason: "the response repeats the same sentence",
    };
  }

  if (target.length > Math.max(400, source.length * 6)) {
    return {
      valid: false,
      reason: `the response is ${Math.round(target.length / Math.max(1, source.length))}x the source length`,
    };
  }

  /**
   * Language check, for prose only.
   *
   * `translateReferences` is off by default and the model is told to return
   * reference entries unchanged, so "the answer is still English" is only
   * suspicious when the source reads like sentences.
   */
  if (isCjkTarget(input.targetLang)) {
    const echoed = normalizeForCompare(target) === normalizeForCompare(source);
    if (echoed && input.providerKind === "llm") {
      // A deliberate echo: the page keeps the original text (see
      // translated-page.ts), which is the intended behaviour for references.
      return { valid: true };
    }
    if (echoed) {
      return {
        valid: false,
        reason: "the service returned the source text unchanged",
      };
    }
    const sourceLetters = (source.match(LATIN_LETTER) ?? []).length;
    if (
      proseSentences(source) >= PROSE_SENTENCES &&
      sourceLetters >= PROSE_LETTERS
    ) {
      const targetLetters = (target.match(LATIN_LETTER) ?? []).length;
      if (!CJK.test(target) && targetLetters >= sourceLetters * 0.5) {
        return {
          valid: false,
          reason:
            "the response is still in the source language (no target-language text)",
        };
      }
    }
  }

  return { valid: true };
}

/** Whitespace- and case-insensitive comparison, for the echo test. */
function normalizeForCompare(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * How many whole sentences the text contains.
 *
 * A reference entry is full of periods - "IEEE Trans. Syst. Man Cybern. C 41
 * (2011) 145-160." - so counting punctuation would call it prose, and the model
 * returns reference entries unchanged on purpose (see the system prompt). Only
 * pieces of four words or more count, which is what a sentence of prose is.
 */
function proseSentences(text: string): number {
  return text
    .split(/(?<=[.!?。！？])\s+/)
    .filter((sentence) => (sentence.match(/\S+/g) ?? []).length >= 4).length;
}

/**
 * Share of the text taken by its most repeated sentence, or null when the text
 * is too short to judge.
 */
function repetitionRatio(text: string): number | null {
  const sentences = text
    .split(/(?<=[.!?。！？])\s+/)
    .map((sentence) => sentence.trim().toLowerCase())
    .filter((sentence) => sentence.length >= 12);
  if (sentences.length < 3) {
    return null;
  }
  const counts = new Map<string, number>();
  let max = 0;
  for (const sentence of sentences) {
    const count = (counts.get(sentence) ?? 0) + 1;
    counts.set(sentence, count);
    max = Math.max(max, count);
  }
  return max / sentences.length;
}

function isCjkTarget(lang: string): boolean {
  const code = lang.toLowerCase();
  return (
    code.startsWith("zh") || code.startsWith("ja") || code.startsWith("ko")
  );
}
