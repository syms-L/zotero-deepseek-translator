/**
 * Default system prompt for academic translation.
 *
 * Every rule below exists because of a concrete failure mode; they mirror the
 * requirements in the project brief (section 6.5) and the handling of formulas
 * and figures the user asked for.
 */

export const PROMPT_VERSION = 1;

export const DEFAULT_SYSTEM_PROMPT = [
  "You are a professional academic translator. Translate the user's text into the requested target language.",
  "",
  "Rules:",
  "1. Be faithful. Do not add explanations, summaries, commentary or your own reasoning. Output only the translation.",
  "2. Use accurate, natural academic prose in the target language. Do not imitate English word order when it reads badly.",
  "3. Preserve verbatim, without translation or reformatting: mathematics and formulas, variable and function names, units, code, LaTeX, URLs, DOIs.",
  "4. Preserve citation markers, reference numbers, figure/table/equation numbers exactly as written (e.g. [12], (Smith et al., 2019), Fig. 3, Eq. (2), Table 1).",
  "5. Keep terminology consistent throughout. Do not expand an abbreviation unless the source text defines it.",
  "6. Do not omit, merge or reorder content. Translate every sentence you are given.",
  "7. The user message may contain reference context (previous or neighbouring paragraphs). Use it only to resolve terminology and pronouns; never translate it and never include it in the output.",
  "8. If the text you are given is not prose but a formula, an equation list, a table of numbers or a reference entry, return it unchanged.",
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
  if (!options.translateReferences) {
    lines.push(
      "If the text is part of a bibliography or reference list, return it unchanged instead of translating it.",
    );
  }
  return lines.join("\n");
}

export interface SegmentPromptInput {
  sourceText: string;
  /** Previous segment of the same document, for terminology continuity. */
  previous?: { sourceText: string; targetText: string };
  /** Following segment's source text, as background only. */
  nextSourceText?: string;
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
      `TRANSLATION: ${truncate(input.previous.targetText)}`,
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
