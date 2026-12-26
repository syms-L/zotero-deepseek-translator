/**
 * Default system prompt for academic translation.
 *
 * Every rule below exists because of a concrete failure mode; they mirror the
 * requirements in the project brief (section 6.5) and the handling of formulas
 * and figures the user asked for.
 */

import type { InlineFormulaRun } from "./types";

export const PROMPT_VERSION = 8;

export const DEFAULT_SYSTEM_PROMPT = [
  "You are a professional academic translator. Translate the user's text into the requested target language.",
  "",
  "Rules:",
  "1. Be faithful. Do not add explanations, summaries, commentary or your own reasoning. Output only the translation.",
  "2. Use accurate, natural academic prose in the target language. Do not imitate English word order when it reads badly.",
  "3. Preserve verbatim, without translation or reformatting: variable and function names, units, numbers, symbols, code, URLs and DOIs. They arrive as plain text from a PDF, so copy them exactly as they appear - do not convert them into any markup or formula syntax.",
  "4. Preserve citation markers, reference numbers, figure/table/equation numbers exactly as written (e.g. [12], (Smith et al., 2019), Fig. 3, Eq. (2), Table 1).",
  "5. Keep terminology consistent throughout. Do not expand an abbreviation unless the source text defines it.",
  "6. Do not omit, merge or reorder content. Translate every sentence you are given.",
  "7. The user message may contain reference context (previous or neighbouring paragraphs). Use it only to resolve terminology and pronouns; never translate it and never include it in the output.",
  "8. If the text you are given is not prose but a formula, an equation list, a table of numbers or a reference entry, return it unchanged.",
  "9. The source may contain placeholders of the form \u27e60\u27e7, \u27e61\u27e7 and so on, each standing for a formula or symbol that must not be translated. Copy every placeholder into the translation exactly as written, in the same position, and never translate, space out, renumber, drop or explain it.",
  "10. The user message may also contain a <formula_map> explaining what each placeholder represents. Use it only to understand the mathematical meaning. In the output, reproduce only the placeholder identifier, never the mapped formula, and never include the formula map itself.",
  "11. Never add markup of your own. Do not wrap anything in \\(...\\), \\[...\\], \\text{...} or any other command, and never spell a symbol as a command name. Write what you see - write t, not \\(t\\) or \\tau.",
  "",
  "Output the translation only. No preamble, no notes, no quotes.",
].join("\n");

export interface PromptOptions {
  targetLanguage: string;
  sourceLanguage: string;
  /** Custom prompt from the settings; replaces the default when non-empty. */
  customPrompt?: string;
  /** Whether the reference list should be left untranslated. */
  translateReferences: boolean;
}

export function buildSystemPrompt(options: PromptOptions): string {
  const base = options.customPrompt?.trim()
    ? options.customPrompt.trim()
    : DEFAULT_SYSTEM_PROMPT;
  const lines = [
    base,
    "",
    `Target language: ${options.targetLanguage}.`,
    `Source language: ${options.sourceLanguage === "auto" ? "detect it from the text" : options.sourceLanguage}.`,
  ];
  if (options.targetLanguage === "Simplified Chinese") {
    /**
     * The model picks the script itself otherwise, and a page can come back half
     * Simplified and half Traditional. Naming the target "Simplified Chinese" is
     * not always enough on its own, so the script is spelled out here.
     */
    lines.push(
      "Write the translation in Simplified Chinese characters (简体中文). Never use Traditional Chinese characters.",
    );
  }
  if (!options.translateReferences) {
    lines.push(
      "If the text is part of a bibliography or reference list, return it unchanged instead of translating it.",
    );
  }
  return lines.join("\n");
}

/** Formula values keyed by the placeholder ids already present in the text. */
export function buildFormulaMap(
  spans: readonly string[],
  runs: readonly InlineFormulaRun[] = [],
): string {
  return spans
    .map((span, index) => {
      const normalized = span.replace(/\s+/g, "");
      const run =
        runs.find(
          (candidate) => candidate.text.replace(/\s+/g, "") === normalized,
        ) ?? runs[index];
      const glyphs = run?.glyphs?.map((glyph) => ({
        t: glyph.text,
        f: glyph.font,
        s: glyph.size,
        x: glyph.x,
        y: glyph.y,
        w: glyph.width,
      }));
      return [
        `${formulaPlaceholder(index)} = ${span}`,
        ...(glyphs?.length ? [`glyphs = ${JSON.stringify(glyphs)}`] : []),
      ].join("\n");
    })
    .join("\n\n");
}

/**
 * Adds formula meaning as context for prompt-driven models. The placeholder
 * remains in `sourceText`, so restoration still works exactly as before.
 */
export function withFormulaMap(userPrompt: string, formulaMap: string): string {
  if (!formulaMap) {
    return userPrompt;
  }
  return [
    "<formula_map>",
    formulaMap,
    "</formula_map>",
    "",
    "Use this map only to understand the mathematical meaning. The glyphs array contains compact typography: t=text, f=font resource, s=font size, x=horizontal offset, y=baseline offset, w=width.",
    'Return one JSON object only, with the shape {"translation":"...⟦0⟧...","formulas":{"0":"<math>...</math>"}}.',
    "The translation must contain every original placeholder identifier and no formula text. Each formulas value must be valid MathML using only math, mrow, mi, mo, mn, msup, msub, msubsup, mfrac, msqrt, mroot, munder, mover, munderover, mtable, mtr, and mtd elements. Never output scripts, styles, links or attributes beginning with on.",
    "",
    userPrompt,
  ].join("\n");
}

function formulaPlaceholder(index: number): string {
  return `\u27e6${index}\u27e7`;
}

export interface SegmentPromptInput {
  sourceText: string;
  /** Previous segment of the same document, for terminology continuity. */
  previous?: { sourceText: string; targetText?: string | null };
  /** Following segment's source text, as background only. */
  nextSourceText?: string;
  /** True when this block continues a paragraph across a page or column. */
  continuation?: boolean;
}

/**
 * Builds the user message. Target and context are clearly separated so the
 * model cannot mistake reference material for the text to translate
 * (requirement 6.4: each request must distinguish the two).
 */
export function buildUserPrompt(input: SegmentPromptInput): string {
  const parts: string[] = [];
  if (input.previous) {
    parts.push(
      "<previous_context>",
      `SOURCE: ${truncate(input.previous.sourceText)}`,
      ...(input.previous.targetText
        ? [`TRANSLATION: ${truncate(input.previous.targetText)}`]
        : []),
      "</previous_context>",
      "",
    );
  }
  if (input.nextSourceText) {
    parts.push(
      "<following_context>",
      truncate(input.nextSourceText),
      "</following_context>",
      "",
    );
  }
  if (input.continuation) {
    parts.push(
      "<continuation_context>",
      "The text to translate continues a paragraph across a page or column boundary. Use the adjacent source as context for pronouns, terminology and sentence connection, but output only the current text and do not repeat the context.",
      "</continuation_context>",
      "",
    );
  }
  parts.push(
    "<text_to_translate>",
    input.sourceText,
    "</text_to_translate>",
    "",
    "Translate only the content inside <text_to_translate>. Do not repeat the context.",
  );
  return parts.join("\n");
}

function truncate(text: string, maxChars = 600): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}
