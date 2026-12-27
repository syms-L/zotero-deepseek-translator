/**
 * Rejects responses that are not translations, and provides a resilient parser
 * for structured rich-text JSON responses containing KaTeX LaTeX.
 *
 * Why this module has zero relative imports: `scripts/check-response-validation.mjs`
 * runs it directly in Node without a bundler. Keep it self-contained.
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
  /** Structured JSON is expected when rich-text or formula metadata was supplied. */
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
  /please\s+select\s+two\s+distinct\s+languages/i,
  /older\s+version\s+of\s+deepl/i,
  /update\s+to\s+the\s+latest\s+version/i,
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

const PROMPT_LEAK_SIGNATURES: RegExp[] = [
  /<\/?(?:text_to_translate|previous_context|following_context|continuation_context|rich_formula_format|document_topic|formula_map)>/i,
];

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const LATIN_LETTER = /[A-Za-z]/g;

/**
 * LaTeX command tails whose leading letter collides with a JSON escape
 * (`\t`, `\b`, `\f`, `\r`, `\n`). When a model writes a single backslash inside
 * JSON (e.g. `$\tau$`, `$\frac{1}{2}$`, `$\beta$`, `$\right)$`, `$\nabla$`),
 * `JSON.parse` silently turns it into a control character unless repaired.
 */
const LATEX_ESCAPE_COLLISIONS: Record<string, RegExp> = {
  t: /^(?:au|heta|imes|ext|extbf|extit|extrm|extsf|exttt|frac|ilde|o|op|riangle|riangleleft|riangleright|anh|an|iny|hickspace|hinspace)\b/,
  b: /^(?:eta|ar|egin|inom|m|f|oldsymbol|ig|igg|igl|igr|iggl|iggr|igskip|lackboard|ot|oxed|ullet|arwedge)\b/,
  f: /^(?:rac|orall|lat|rown|ootnotesize|box)\b/,
  r: /^(?:ight|ho|angle|ceil|floor|m|ightarrow|ightharpoonup|ightharpoondown|ightleftharpoons|ightleftarrows|ightarrowtail|elax)\b/,
  n: /^(?:abla|eq|e|u|ot|otin|orm|leq|geq|i|less|gtr|mid|parallel|subset|supset|subseteq|supseteq|ewline|olimits)\b/,
};

const CONTROL_TO_LETTER: Record<string, string> = {
  "\t": "t",
  "\b": "b",
  "\f": "f",
  "\r": "r",
  "\n": "n",
};

/**
 * Parses a structured JSON response `{"translation": "..."}`, repairing common
 * LLM formatting defects (code fences, stray wrapper text, single-escaped
 * LaTeX backslashes, and JSON control-character corruption in LaTeX commands).
 */
export function parseRichTranslationResponse(
  text: string,
): { translation: string } | null {
  const stripped = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  if (!stripped) {
    return null;
  }

  const candidates = [stripped];
  const firstBrace = stripped.indexOf("{");
  const lastBrace = stripped.lastIndexOf("}");
  if (
    firstBrace >= 0 &&
    lastBrace > firstBrace &&
    (firstBrace > 0 || lastBrace < stripped.length - 1)
  ) {
    candidates.push(stripped.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    for (const attempt of [candidate, repairJsonBackslashes(candidate)]) {
      try {
        const parsed = JSON.parse(attempt) as { translation?: unknown };
        if (
          parsed &&
          typeof parsed === "object" &&
          typeof parsed.translation === "string"
        ) {
          const cleaned = sanitizeParsedTranslation(parsed.translation);
          if (cleaned) {
            return { translation: cleaned };
          }
        }
      } catch {
        // Try next repair candidate.
      }
    }
  }
  return null;
}

/**
 * Repairs unescaped single backslashes inside JSON string literals so LaTeX
 * commands like `\alpha`, `\sum`, `\frac`, `\tau`, `\beta`, `\right`, `\nabla`
 * survive `JSON.parse` intact instead of throwing or turning into control chars.
 */
export function repairJsonBackslashes(raw: string): string {
  let out = "";
  let inString = false;
  let index = 0;

  while (index < raw.length) {
    const ch = raw[index];
    if (!inString) {
      out += ch;
      if (ch === '"') {
        inString = true;
      }
      index++;
      continue;
    }

    if (ch === '"') {
      out += ch;
      inString = false;
      index++;
      continue;
    }

    if (ch !== "\\") {
      // Raw unescaped newline/tab inside a JSON string literal breaks JSON.parse.
      if (ch === "\n") {
        out += "\\n";
      } else if (ch === "\r") {
        out += "\\r";
      } else if (ch === "\t") {
        out += "\\t";
      } else {
        out += ch;
      }
      index++;
      continue;
    }

    const next = raw[index + 1];
    if (next === undefined) {
      out += "\\\\";
      index++;
      continue;
    }
    if (next === "\\" || next === '"' || next === "/") {
      out += `\\${next}`;
      index += 2;
      continue;
    }
    if (
      next === "u" &&
      /^[0-9a-fA-F]{4}/.test(raw.slice(index + 2, index + 6))
    ) {
      out += raw.slice(index, index + 6);
      index += 6;
      continue;
    }
    if (
      next === "t" ||
      next === "b" ||
      next === "f" ||
      next === "r" ||
      next === "n"
    ) {
      const rest = raw.slice(index + 2);
      if (LATEX_ESCAPE_COLLISIONS[next].test(rest)) {
        out += `\\\\${next}`;
        index += 2;
        continue;
      }
      out += `\\${next}`;
      index += 2;
      continue;
    }

    // Any other `\X` is invalid JSON (most commonly a LaTeX command like \alpha,
    // \sum, \mathbb, \hat, \left, \{, \}, \_, \,). Double-escape it.
    out += `\\\\${next}`;
    index += 2;
  }

  return out;
}

/**
 * Restores LaTeX commands corrupted into ASCII control characters (`\f` from
 * `\frac`, `\t` from `\tau`, etc.) and strips accidental prompt-tag wrappers.
 */
function sanitizeParsedTranslation(text: string): string {
  const restored = text.replace(
    /(\$\$[\s\S]*?\$\$|\$[^$\n]+?\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\))/g,
    (segment) =>
      segment.replace(/[\t\b\f\r\n]([A-Za-z]+)/g, (match, tail: string) => {
        const letter = CONTROL_TO_LETTER[match[0]];
        if (letter && LATEX_ESCAPE_COLLISIONS[letter]?.test(tail)) {
          return `\\${letter}${tail}`;
        }
        return match;
      }),
  );
  return restored
    .replace(
      /^\s*(?:<\/?text_to_translate>|TRANSLATION\s*[:：]|译文\s*[:：])\s*/i,
      "",
    )
    .replace(/\s*<\/text_to_translate>\s*$/i, "")
    .trim();
}

export function validateTranslation(input: ValidationInput): ValidationResult {
  const source = input.sourceText;
  const rawTarget = input.targetText;
  if (!rawTarget.trim()) {
    return { valid: false, reason: "the response was empty" };
  }

  let target = rawTarget;
  if (input.allowStructured) {
    const parsed = parseRichTranslationResponse(rawTarget);
    if (!parsed) {
      return {
        valid: false,
        reason: "the response is not valid structured translation JSON",
      };
    }
    target = parsed.translation;
  } else if (
    rawTarget.trim().startsWith("{") &&
    rawTarget.trim().endsWith("}")
  ) {
    // Only reject genuine JSON objects (not mathematical set notation such as
    // `{x \in \mathbb{R} : x > 0}` which also starts with `{` and ends with `}`).
    try {
      const parsed: unknown = JSON.parse(rawTarget.trim());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { valid: false, reason: "the response is a JSON object" };
      }
    } catch {
      /* not valid JSON — allow normal text/math brace expressions through */
    }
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

  for (const pattern of PROMPT_LEAK_SIGNATURES) {
    const match = pattern.exec(target);
    if (match && !sourceLower.includes(match[0].toLowerCase())) {
      return {
        valid: false,
        reason: `the response leaked prompt markup ("${match[0]}")`,
      };
    }
  }

  const repeated = repetitionRatio(target);
  if (repeated !== null && repeated > 0.5) {
    return {
      valid: false,
      reason: "the response repeats the same sentence",
    };
  }

  const maxLengthMultiplier = input.allowStructured ? 8 : 6;
  if (target.length > Math.max(500, source.length * maxLengthMultiplier)) {
    return {
      valid: false,
      reason: `the response is ${Math.round(target.length / Math.max(1, source.length))}x the source length`,
    };
  }

  /**
   * Language check, for prose only.
   *
   * `translateReferences` is off by default and the model is told to return
   * reference entries and pure formulas unchanged. Genuine English prose
   * returned unchanged (or without any CJK characters) is rejected so it can be
   * retried instead of getting cached as untranslated English.
   */
  const proseSource = stripMathForLanguageCheck(source);
  const proseTarget = stripMathForLanguageCheck(target);
  const echoed =
    normalizeForCompare(proseTarget) === normalizeForCompare(proseSource);
  const exemptFromTranslation = isExemptSource(source);

  if (isCjkTarget(input.targetLang)) {
    if (echoed) {
      if (input.providerKind === "llm" && exemptFromTranslation) {
        return { valid: true };
      }
      if (input.providerKind === "llm" && !looksLikeTranslatableProse(source)) {
        return { valid: true };
      }
      return {
        valid: false,
        reason: "the service returned the source text unchanged",
      };
    }

    if (!exemptFromTranslation && looksLikeTranslatableProse(source)) {
      const sourceLetters = (proseSource.match(LATIN_LETTER) ?? []).length;
      const targetLetters = (proseTarget.match(LATIN_LETTER) ?? []).length;
      if (
        sourceLetters >= 40 &&
        !CJK.test(proseTarget) &&
        targetLetters >= sourceLetters * 0.45
      ) {
        return {
          valid: false,
          reason:
            "the response is still in the source language (no target-language text)",
        };
      }
    }
  } else if (/^en\b/i.test(input.targetLang)) {
    if (echoed) {
      if (input.providerKind === "llm" && exemptFromTranslation) {
        return { valid: true };
      }
      if (
        input.providerKind === "llm" &&
        !CJK.test(proseSource) &&
        !looksLikeTranslatableProse(source)
      ) {
        return { valid: true };
      }
      return {
        valid: false,
        reason: "the service returned the source text unchanged",
      };
    }

    // Reject predominantly CJK output when the requested target language is English.
    const cjkChars = (
      proseTarget.match(
        /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g,
      ) ?? []
    ).length;
    const latinChars = (proseTarget.match(LATIN_LETTER) ?? []).length;
    if (cjkChars >= 8 && cjkChars > latinChars) {
      return {
        valid: false,
        reason:
          "the response is not in English (contains predominantly CJK characters)",
      };
    }
  }

  return { valid: true };
}

/** Whitespace- and case-insensitive comparison, for the echo test. */
function normalizeForCompare(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Removes LaTeX math spans and placeholders before evaluating prose language. */
function stripMathForLanguageCheck(text: string): string {
  return text
    .replace(/\$\$[\s\S]*?\$\$/g, " ")
    .replace(/\$[^$\n]+?\$/g, " ")
    .replace(/\\\[[\s\S]*?\\\]/g, " ")
    .replace(/\\\([\s\S]*?\\\)/g, " ")
    .replace(/\u27e6\s*\d+\s*\u27e7/g, " ");
}

/**
 * True when the source is legitimately left untranslated in CJK mode:
 * bibliography entries, URLs/DOIs, or pure formulas.
 */
function isExemptSource(source: string): boolean {
  const trimmed = source.trim();
  if (!trimmed) {
    return true;
  }
  if (/^(?:https?:\/\/|doi:\s*|10\.\d{4,9}\/)/i.test(trimmed)) {
    return true;
  }
  // Numbered citation entry, e.g. "[1] Y. Jin, ... (2011) 145-160."
  if (/^\[\d{1,3}\]/.test(trimmed)) {
    return true;
  }
  // Unnumbered bibliography entry: author initials + year/page range + commas.
  const commas = (trimmed.match(/,/g) ?? []).length;
  const initials = (trimmed.match(/\b[A-Z]\./g) ?? []).length;
  const hasYear = /\b(?:19|20)\d{2}[a-z]?\b/.test(trimmed);
  const hasJournalOrPages =
    /\b(?:IEEE|ACM|Trans|Proc|Int|Conf|Journal|Vol|pp|eds?)\b\.?/i.test(
      trimmed,
    ) || /\b\d{2,4}\s*[-–]\s*\d{1,4}\b/.test(trimmed);
  if (commas >= 3 && hasYear && (initials >= 2 || hasJournalOrPages)) {
    const sentenceOpenings = (
      trimmed.match(/[.!?]["”'’)\]]?\s+["“'‘]?[A-Z][a-z]/g) ?? []
    ).length;
    if (sentenceOpenings < 2) {
      return true;
    }
  }
  return false;
}

/**
 * True when the source is natural English prose (either multi-sentence or a
 * substantial clause/sentence) that should contain CJK characters once
 * translated into a CJK language.
 */
function looksLikeTranslatableProse(source: string): boolean {
  const cleaned = stripMathForLanguageCheck(source);
  const letters = (cleaned.match(LATIN_LETTER) ?? []).length;
  if (letters < 40) {
    return false;
  }
  const words = cleaned.match(/\b[A-Za-z]{2,}\b/g) ?? [];
  if (words.length < 6) {
    return false;
  }
  if (proseSentences(cleaned) >= 2 && letters >= 80) {
    return true;
  }
  const functionWords =
    cleaned.match(
      /\b(?:the|and|for|with|that|this|these|those|from|into|where|when|which|while|are|was|were|have|has|can|will|our|their|between|using|based|shows|show|propose|proposed|method|model|results|paper|figure|table)\b/gi,
    ) ?? [];
  return functionWords.length >= 2;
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
  // Split on both Western (`.!?`) and CJK (`。！？`) sentence terminators
  // without requiring whitespace after CJK punctuation.
  const sentences = text
    .split(/[.!?。！？]+/)
    .map((sentence) => sentence.trim().toLowerCase())
    .filter((sentence) =>
      CJK.test(sentence) ? sentence.length >= 6 : sentence.length >= 12,
    );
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
