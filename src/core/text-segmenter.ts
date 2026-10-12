/**
 * Page text -> ordered segments.
 *
 * Splitting rules actually implemented in stage 2
 * (see docs/roadmap.md; stage 3 extends this module):
 *
 *   1. Split on paragraph boundaries only - never on a line break that the PDF
 *      produced for layout reasons.
 *   2. Keep the original order and drop nothing: empty fragments created by the
 *      page separator are the only things removed.
 *   3. Never rewrite the text. Whitespace inside a paragraph is normalized
 *      (multiple spaces collapse, trailing spaces go) because the PDF worker
 *      emits layout padding, but no characters are reordered or dropped.
 *
 * Why this is already needed in stage 2: the page data model carries a segment
 * list, and the dual-pane view marks every not-yet-translated segment. Stage 3
 * adds the length budget, sentence-boundary splitting and the context policy on
 * top of the same drafts.
 *
 * What `Zotero.PDFWorker.getFullText()` actually emits (verified in the
 * document-worker source, not guessed):
 *   - within a paragraph, layout line breaks become a single space;
 *   - a paragraph break becomes "\n";
 *   - each page ends with "\n\n" and pages are separated by "\f".
 * So "\n" is the paragraph separator, and blank lines only appear at page ends.
 */

export const SEGMENTER_VERSION = 1;

/**
 * The IEEE/ACM "Surname, “Title,” in Proc. ..." shape: a double-quoted article
 * title that follows a comma.
 *
 * The comma is what separates it from prose that quotes a phrase - "moving
 * towards“the design of predictable, ... conditions”" carries the same quotes
 * but no comma before them, and is part of a sentence, not a citation.
 */
const QUOTED_TITLE = /,\s*[“"][^”"]{12,}[”"]/;

/**
 * Does this block belong to a reference list?
 *
 * Requirement 6.5: reference entries are kept in the source language by default,
 * because translating them costs a request per entry, mangles author names and
 * journal titles, and is of no use to a reader who needs to find the citation.
 *
 * Two shapes cover academic bibliographies:
 *
 *   1. a numbered entry - `[12] A. Author, Title, Journal 12 (3) (2019) 45-67.`;
 *   2. a continuation or unnumbered entry - lowercase start with commas and a
 *      year/page range/journal marker, or a capitalised author list marked by
 *      initials ("Song, Y."), an ampersand ("A & B") or a quoted article title
 *      ("Surname, “Title,” in Proc. ..."). Commas alone are not a citation:
 *      ordinary prose that cites several works has just as many.
 *
 * Deliberately conservative in one direction only: prose that merely contains a
 * year must stay prose, because a paragraph wrongly read as a reference is
 * never translated at all.
 */
export function looksLikeReference(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 25) {
    return false;
  }
  const markers = [
    /\(\d{4}[a-z]?\)/, // (2019)
    /\b\d{4}\b/, // 2019
    /\b\d{2,4}\s*[-–]\s*\d{1,4}\b/, // 45-67
    /\b(?:vol|no|pp|eds?)\.?\s*\d/i,
    /\b(?:IEEE|ACM|J|Trans|Proc|Int|Conf|Syst|Robot|Auton|Comput)\b\./,
  ];
  const markerCount = markers.filter((pattern) => pattern.test(trimmed)).length;
  if (/^\[\d{1,3}\]/.test(trimmed)) {
    // A numbered entry only has to look like a citation, not like prose.
    return markerCount >= 2 || /,\s*[A-Z]/.test(trimmed);
  }
  // Continuations start lowercase ("mental robotics, IEEE Trans. ...") and are
  // dense with citation punctuation.
  const startsLowercase = /^[a-z]/.test(trimmed);
  const commas = (trimmed.match(/,/g) ?? []).length;
  if (startsLowercase) {
    return markerCount >= 2 && commas >= 2;
  }
  /**
   * An uppercase start is only a reference when the entry actually carries the
   * marks of one: author initials ("Song, Y., Shi, K."), a joined author list
   * ("A & B") or a quoted article title ("Sukhatme, “Collision ... learning,”").
   *
   * Comma count alone is not enough. A body paragraph that discusses several
   * works - "was by Khatib (1986), who used ... The social potential fields
   * framework (Reif and Wang 1999) considers ... Later, Spears et al. (2004)
   * proposed" - carries two year markers and eight commas, so it was read as a
   * bibliography continuation and never sent for translation. That is how a
   * whole paragraph came out untranslated on a page whose other paragraphs were
   * translated.
   */
  const initials = (trimmed.match(/\b[A-Z]\./g) ?? []).length;
  return (
    markerCount >= 2 &&
    commas >= 3 &&
    (initials >= 2 || trimmed.includes("&") || QUOTED_TITLE.test(trimmed))
  );
}

export interface SegmentDraft {
  ordinal: number;
  text: string;
  kind: import("./types").SegmentKind;
}

const PARAGRAPH_SEPARATOR = /\n+/;
const MULTIPLE_SPACES = /[ \t\u00a0]{2,}/g;

export function normalizePageText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(MULTIPLE_SPACES, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function splitPageIntoParagraphs(pageText: string): SegmentDraft[] {
  const normalized = normalizePageText(pageText);
  if (!normalized) {
    return [];
  }
  const drafts: SegmentDraft[] = [];
  for (const chunk of normalized.split(PARAGRAPH_SEPARATOR)) {
    const text = chunk.replace(MULTIPLE_SPACES, " ").trim();
    if (!text) {
      continue;
    }
    drafts.push({
      ordinal: drafts.length,
      text,
      kind: looksLikeFormula(text) ? "formula" : "paragraph",
    });
  }
  return drafts;
}

/**
 * Formula / equation / numeric-table detection.
 *
 * Heuristic on purpose, and biased towards *not* flagging: a paragraph wrongly
 * marked as a formula would never be translated, while a formula wrongly sent
 * for translation is only a quality problem the prompt already guards against.
 *
 * The symbol set covers whole Unicode blocks rather than a hand-picked list -
 * the mathematical operators (U+2200-U+22FF), the supplemental operators
 * (U+2A00-U+2AFF), the arrows (U+2190-U+21FF) and the super/subscript digits
 * and signs (U+2070-U+209F) - which is what the formula-aware PDF translators
 * rely on. The plain ASCII hyphen is deliberately absent - it is far more
 * common inside words ("multi-robot") than as a minus sign.
 */
const MATH_SYMBOLS =
  /[=+\u00d7\u00f7\u00b7\u00b1\u2190-\u21ff\u2200-\u22ff\u2a00-\u2aff\u2070-\u209f\u2113\u2135]/g;
const GREEK_LETTERS = /[\u0391-\u03c9]/g;
/**
 * Leftover LaTeX source - the strongest text signal there is, and one the
 * character heuristics cannot see (`\frac{a}{b}` is letters and braces).
 * The whitelist keeps Windows paths (`C:\temp`) and escapes out.
 */
const LATEX_COMMAND =
  /\\(?:frac|dfrac|tfrac|int|oint|sum|prod|lim|sqrt|alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|pi|rho|sigma|tau|upsilon|phi|varphi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Upsilon|Phi|Psi|Omega|infty|partial|nabla|times|div|pm|mp|leq|geq|neq|approx|equiv|sim|propto|subset|subseteq|cup|cap|wedge|vee|forall|exists|mathbb|mathcal|mathrm|mathbf|operatorname|left|right|begin|end|hat|bar|vec|dot)\b/;

/**
 * True when a line reads as a sentence that merely carries inline mathematics.
 *
 * A math-dense paper mixes the two on one line constantly - "where T is the
 * total number of time steps", "We chose λ = 1, λ = 2 for our implementation" -
 * so a single math glyph, a math font on one variable, or an inline
 * sub/superscript is not enough to call such a line a formula. Treating those
 * as formulas is what held whole sentences back from translation and left
 * English on the translated page.
 *
 * The test is about shape, not vocabulary: a display equation has no reason to
 * open with a word. Prose that does open with one is prose unless the line is
 * mostly symbols, which keeps an equation that merely trails a clause
 * ("L = λvℒv + λcℒc, where λ are the weights" opens with the single letter `L`)
 * classified as a formula so its mathematics is never mangled.
 */
export function looksLikeProseLine(text: string): boolean {
  const trimmed = text.trim();
  const compact = trimmed.replace(/\s+/gu, "");
  if (!compact) {
    return false;
  }
  const words = trimmed
    .split(/\s+/)
    .filter((word) => /[A-Za-z]{2,}/.test(word)).length;
  const letters = (compact.match(/[A-Za-z]/g) ?? []).length;
  const letterShare = letters / compact.length;

  /**
   * Two shapes read as prose:
   *
   *   1. a sentence that opens with a word - "where T is the total number of
   *      time steps and v̄ is the average velocity ...";
   *   2. a sentence that *opens with an inline symbol* and is otherwise all
   *      words - "[vx, vy] and angular velocity ω. We use a total of 5 robots",
   *      "π̂ to clone the expert policy π. The input to the MLP consists".
   *
   * The second shape is why an opening-word test alone was not enough: those
   * lines were still held back from translation. It demands a higher letter
   * share so that an equation which merely trails a clause - "L = λvℒv + ...,
   * where λ are the weights", letter share ≈0.5 - is still read as a formula.
   */
  if (/^[A-Za-z]{2,}/.test(trimmed) && words >= 3 && letterShare >= 0.45) {
    return true;
  }
  return words >= 5 && letterShare >= 0.7;
}

export function looksLikeFormula(text: string): boolean {
  const compact = text.replace(/\s+/g, "");
  if (compact.length < 3) {
    return false;
  }
  // Already in the target language (CJK source text is not a formula).
  if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/.test(compact)) {
    return false;
  }
  if (LATEX_COMMAND.test(text)) {
    return true;
  }

  const symbols = (compact.match(MATH_SYMBOLS) ?? []).length;
  const greek = (compact.match(GREEK_LETTERS) ?? []).length;
  const digits = (compact.match(/[0-9]/g) ?? []).length;
  const letters = (compact.match(/[A-Za-z]/g) ?? []).length;
  const words = text.split(/\s+/).filter(Boolean).length;

  // A real equation needs at least a couple of operators or Greek symbols.
  const symbolCount = symbols + greek;
  if (symbolCount >= 2 && letters < compact.length * 0.75) {
    return true;
  }
  // Numeric tables, results rows, page-level math: almost no letters at all.
  if (digits + symbolCount >= compact.length * 0.8 && digits >= 4) {
    return true;
  }
  // Short fragments like "n = 42" or "α = 0.5".
  if (words <= 3 && symbolCount >= 1 && letters <= 6) {
    return true;
  }
  return false;
}

/**
 * Detects text that only *looks* like prose because it is full of letters, but
 * that actually came out of a symbol font.
 *
 * PDFs routinely encode mathematics with a font whose glyph codes have nothing
 * to do with Unicode, so a formula arrives as something like
 * `1⁄4 v!iðtÞ 1⁄4 v0ðcosðφiÞ` - letters and digits, so no formula heuristic
 * fires, but meaningless to a translator. Such a block is kept verbatim like a
 * formula, and rendered by copying the original page region.
 *
 * Combining marks are deliberately *not* in the set: a real overline such as
 * the average velocity `v̄` uses the combining macron, and counting it as an
 * artefact made every sentence that mentioned one untranslatable.
 */
const SYMBOL_FONT_ARTEFACT =
  /[\u2044\u00bc-\u00be\u00d0\u00de\u00fe\u00f0\u00ff\u02c6-\u02dc]/;

/** A single character that suggests mathematics rather than prose. */
const MATH_INDICATOR = /[=+×÷∑∏∫√∞≤≥≠≈±→←↔⇒∈∉∂∇^_{}]|[\u0391-\u03c9]/;

export function hasMathSymbol(text: string): boolean {
  return MATH_INDICATOR.test(text);
}

export function looksLikeSymbolText(text: string): boolean {
  if (SYMBOL_FONT_ARTEFACT.test(text)) {
    return true;
  }
  const compact = text.replace(/\s+/g, "");
  if (compact.length < 4) {
    return false;
  }
  /**
   * Only symbol-heavy text that also contains mathematical operators counts.
   * Without the operator test, ordinary strings such as
   * "SGPADGVS/02460/18, SGPADVS/01643/19" were treated as unreadable and left
   * untranslated, which is how leftover English stayed on the page.
   */
  const operators = (compact.match(/[=+×÷∑∫√≤≥≠≈±→←↔∈∂∇^_|!~]/g) ?? []).length;
  if (operators < 2) {
    return false;
  }
  const readable = (
    compact.match(/[A-Za-z0-9.,;:()[\]%'"/\u2013\u2014-]/g) ?? []
  ).length;
  return readable / compact.length < 0.55;
}
