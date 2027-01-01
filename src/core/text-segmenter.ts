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

/**
 * Bumped whenever the block model changes shape, so cached translations made
 * from the previous segmentation are not reused. 28: refine table, OCR,
 * reference and display-equation boundaries.
 */
export const SEGMENTER_VERSION = 28;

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
 * A sentence opening: end punctuation followed by a capitalised word.
 *
 * A bibliography entry is one entry however many commas it carries, so it shows
 * at most one of these (from an abbreviation such as "IEEE Trans. Robot.").
 * Running prose shows several.
 */
const SENTENCE_OPENING = /[.!?]["”'’)\]]?\s+["“'‘]?[A-Z][a-z]/g;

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
  // Figure, table, and callout-box captions often cite many authors with
  // initials and years (e.g. "FIGURE 3 ... (K. Laskowski & J. Jolles, 2021)")
  // and must never be suppressed as bibliography entries.
  if (
    /^(?:f\s*i\s*g(?:\s*u\s*r\s*e)?\.?|t\s*a\s*b\s*l\s*e|b\s*o\s*x|s\s*c\s*h\s*e\s*m\s*e|p\s*l\s*a\s*t\s*e|图|表)\s*[A-Za-z]?\d+/i.test(
      trimmed,
    )
  ) {
    return false;
  }
  const markers = [
    /\(\d{4}[a-z]?\)/, // (2019)
    /\b\d{4}\b/, // 2019
    /\b\d{2,4}\s*[-–]\s*\d{1,4}\b/, // 45-67
    /\b(?:vol|no|pp|eds?)\.?\s*\d/i,
    /\b(?:IEEE|ACM|Trans|Proc|Int|Conf|Syst|Robot|Auton|Comput)\b\./,
  ];
  const markerCount = markers.filter((pattern) => pattern.test(trimmed)).length;
  if (/^\[\d{1,3}\]/.test(trimmed)) {
    // A numbered entry only has to look like a citation, not like prose.
    return markerCount >= 2 || /,\s*[A-Z]/.test(trimmed);
  }
  // Strip APA year-period "(2018)." before counting sentence openings so an
  // APA entry ("Author (2018). Title. Journal...") counts as 1 opening rather
  // than 2, while multi-sentence review prose still has >= 2 real openings.
  const withoutYearPeriod = trimmed.replace(/\(\d{4}[a-z]?\)\./g, "(year)");
  const sentenceOpenings = (withoutYearPeriod.match(SENTENCE_OPENING) ?? [])
    .length;
  // A single unnumbered bibliography entry never reads like multi-sentence
  // review prose (e.g. 10+ citations with author initials across several
  // sentences, or a long body paragraph).
  if (sentenceOpenings >= 2 || trimmed.length > 450) {
    return false;
  }
  // Continuations start lowercase ("mental robotics, IEEE Trans. ...") and are
  // dense with citation punctuation, whereas a cross-column body paragraph
  // continuation carries multiple running sentences and is much longer.
  const startsLowercase = /^[a-z]/.test(trimmed);
  const commas = (trimmed.match(/,/g) ?? []).length;
  if (startsLowercase) {
    return markerCount >= 2 && commas >= 2 && trimmed.length < 320;
  }
  /**
   * An uppercase start is only a reference when the entry actually carries the
   * marks of one: author initials ("Song, Y., Shi, K."), a joined author list
   * ("A & B") or a quoted article title ("Sukhatme, “Collision ... learning,”").
   */
  const initials = (trimmed.match(/\b[A-Z]\./g) ?? []).length;
  const joinedAuthors = trimmed.includes("&");
  return (
    markerCount >= 2 &&
    commas >= 3 &&
    (initials >= 2 || joinedAuthors || QUOTED_TITLE.test(trimmed))
  );
}

/**
 * A bibliography heading starts the reference section for the rest of the
 * document. Keep this anchored and short so a sentence that merely mentions
 * references cannot suppress translation of the pages after it.
 */
export function isReferenceHeading(text: string): boolean {
  const normalized = text.trim().replace(/\s+/g, " ");
  if (!normalized || normalized.length > 48) {
    return false;
  }
  return /^(?:(?:\d+(?:\.\d+)*)[.)]?\s+)?(?:references(?: and notes)?|bibliography|works cited|literature cited|参考文献|引用文献|参考资料)[\s:：.]*$/i.test(
    normalized,
  );
}

/**
 * True for major post-reference sections (appendices, supplementary material,
 * Nature-style Methods, ethics/acknowledgements) that should resume normal
 * prose translation instead of being suppressed as bibliography entries.
 */
export function isPostReferenceSectionHeading(text: string): boolean {
  const normalized = text.trim().replace(/\s+/g, " ");
  if (!normalized || normalized.length > 96) {
    return false;
  }
  return /^(?:(?:[A-Z]\.|\d+(?:\.\d+)*[.)]?)\s+)?(?:appendix(?:\s+[A-Z0-9]+)?|appendices|(?:electronic\s+)?supplementary\s+(?:material|materials|information|data|notes|methods)|supporting\s+information|methods|online\s+methods|acknowledg(?:e)?ments?|funding(?:\s+information)?|ethics\s+(?:statement|approval\b.*)|consent\s+for\s+publication|broader\s+impact|reproducibility\s+statement|authors?['’]?\s+contributions?|credit\s+authorship\s+contribution\s+statement|(?:declaration\s+of\s+)?(?:competing\s+interests?|conflicts?\s+of\s+interest)|(?:data|code)\s+availability|availability\s+of\s+data(?:\s+and\s+materials)?|abbreviations|publisher['’]?s\s+note|附录(?:\s*[A-Z0-9]+)?|补充材料|致谢|资金资助|利益冲突)(?:[\s:：.-].*)?$/i.test(
    normalized,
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
  /[=+\u00d7\u00f7\u00b7\u00b1\u2016\u2070-\u209f\u2113\u2135\u2190-\u21ff\u2200-\u22ff\u27e8\u27e9\u2a00-\u2aff\u{1D400}-\u{1D7FF}]|\u20d7/gu;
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
  // CJK body prose (Chinese/Japanese/Korean) with >= 6 ideographs.
  const cjkChars = (compact.match(/[\u4e00-\u9fff\u3040-\u30ff]/g) ?? [])
    .length;
  if (cjkChars >= 6) {
    return true;
  }
  const words = trimmed
    .split(/\s+/)
    .filter(
      (word) =>
        /[A-Za-z]{2,}/.test(word) &&
        !/[=∇∂∑∏∫≤≥∈∉∀∃±×÷−]|^[A-Za-z]{1,2},/.test(word),
    ).length;
  const letters = (compact.match(/[A-Za-z]/g) ?? []).length;
  const letterShare = letters / compact.length;

  /**
   * Strip leading list/section numbers, citations, or opening quotes before
   * checking whether the line opens with a word: headings like "3.2 Methods",
   * list items like "(1) First, we...", and quoted clauses are prose, not math.
   */
  const withoutLeadMarker = trimmed.replace(
    /^(?:(?:\d+(?:\.\d+)*[.)]?|\([A-Za-z0-9]{1,3}\)|\[\d{1,3}\]|[•·‣▪◦●○◆■□-])\s+|[“"'([]+)/u,
    "",
  );

  /**
   * Two shapes read as prose:
   *
   *   1. a sentence that opens with a word (optionally after a list/section
   *      marker) - "where T is the total number of time steps...";
   *   2. a sentence that *opens with an inline symbol* and is otherwise all
   *      words - "[vx, vy] and angular velocity ω. We use a total of 5 robots",
   *      "π̂ to clone the expert policy π. The input to the MLP consists".
   */
  if (
    /^[A-Za-z]{2,}/.test(withoutLeadMarker) &&
    !/^[A-Za-z]{1,2},/.test(withoutLeadMarker) &&
    words >= 3 &&
    letterShare >= 0.45
  ) {
    return true;
  }
  return words >= 5 && letterShare >= 0.7;
}

/**
 * True for a numbered display equation such as
 * `Iout = Itransferred Imask + Ibg (1-Imask), (13)` or `(1-1)`, even when
 * subscripted variable names resemble ASCII words.
 */
export function looksLikeNumberedEquation(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 220) {
    return false;
  }
  if (/^(?:\(\d{1,3}(?:[.-]\d{1,2})?[a-z]?\)|\[\d{1,3}\])$/.test(trimmed)) {
    return true;
  }
  if (
    !/(?:\(\d{1,3}(?:[.-]\d{1,2})?[a-z]?\)|\[\d{1,3}\])\s*$/.test(trimmed) ||
    /[\u3040-\u30ff\u3400-\u9fff]/.test(trimmed)
  )
    return false;
  // Some embedded math fonts expose inequality signs as unrelated letters.
  // A numbered expression with multiple Greek variables and no clause is
  // still recognizable even when its relation operator was lost.
  if (!/[=≈≠≤≥∑∏∫∂∇∈∉∪∩→←↔∀∃×]/.test(trimmed)) {
    return (
      (trimmed.match(GREEK_LETTERS)?.length ?? 0) >= 3 &&
      !hasNaturalLanguageClause(trimmed) &&
      !/\b[a-z]{6,}\b/i.test(trimmed)
    );
  }
  const proseConnectors = (
    trimmed.match(
      /\b(?:a|an|the|and|or|of|to|in|for|with|where|when|is|are|was|were|we|our|this|that|these|those|from|by|as|can|be|it|its|has|have|not)\b/gi,
    ) ?? []
  ).length;
  // Continuation line of a numbered equation opening with a math operator
  // (e.g. "×P({v, w} available at time t | F_t, ...) (49)").
  if (/^[=≈≠≤≥∑∏∫×+−-]/.test(trimmed) && proseConnectors <= 3) {
    return true;
  }
  return (
    proseConnectors <= 2 ||
    (!/\b[A-Za-z]{4,}\b/.test(trimmed) &&
      !/\b(?:the|and|we|is|are|for|let|if)\b/i.test(trimmed))
  );
}

/** Display equations can contain many letter-like identifiers (e.g. AB = 2BC; CD = DE = AD). */
export function looksLikeMultiAssignment(text: string): boolean {
  if (text.length > 180 || !/[=≈≠≤≥]/.test(text)) return false;
  const comparisons = text.match(/[=≈≠≤≥]/g)?.length ?? 0;
  if (comparisons < 2 || (comparisons === 2 && !/[;,]/.test(text)))
    return false;
  // Keep parameter lists, prose with sample counts, and mixed CJK sentences.
  if (
    /[\u3040-\u30ff\u3400-\u9fff]|\b(?:the|and|or|of|to|in|for|with|where|when|is|are|was|were|we|our|this|that|from|by|as|can|be|has|have|not)\b/i.test(
      text,
    ) ||
    /\b(?:a|an|it|its)\b/.test(text) ||
    /\bn\s*=\s*\d/i.test(text)
  )
    return false;
  const words = (text.match(/\b[A-Z]?[a-z]{4,}\b/g) ?? []).filter(
    (word) =>
      !/^(?:sin[a-z]?|cos[a-z]?|tanh|atan|asin|acos|sqrt|diag|trace)$/i.test(
        word,
      ),
  );
  return words.length <= 1 && !/^[A-Za-z]{4,}\s*:/.test(text);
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
  if (looksLikeNumberedEquation(text)) {
    return true;
  }

  if (looksLikeMultiAssignment(text)) return true;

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
  // Gradient / vector sums with long ASCII subscripts (e.g.
  // `ui,rob = −∇iUi,introbrob − ∇iUi,rob-tarrob − ∇iUi,reprob − ∇iUi,visrob`)
  // push letter share above 75% despite dense math operators and zero prose.
  const denseMathOps = (compact.match(/[=≈≠≤≥∑∏∫∂∇∈∉∪∩→←↔∀∃−±×÷]/g) ?? [])
    .length;
  const extendedMathOps =
    denseMathOps +
    (compact.includes("=") ? (compact.match(/[+<>〠&]/g) ?? []).length : 0);
  if (
    extendedMathOps >= 4 &&
    denseMathOps >= 2 &&
    text.length <= 180 &&
    !/\b(?:the|and|or|of|to|in|for|with|where|when|is|are|was|were|we|our|this|that|these|those|from|by|as|can|be|has|have|not)\b/i.test(
      text,
    )
  ) {
    const plainWords = (
      text.match(/(?:^|\s)[A-Z]?[a-z]{5,}(?=$|[\s.,;:!?])/g) ?? []
    )
      .map((word) => word.trim())
      .filter(
        (word) =>
          !/^(?:sin[a-z]?|cos[a-z]?|tanh|atan|asin|acos|sqrt|diag|trace)$/i.test(
            word,
          ),
      );
    if (plainWords.length <= 2) {
      return true;
    }
  }
  // Numeric tables, results rows, page-level math: almost no letters at all.
  if (digits + symbolCount >= compact.length * 0.8 && digits >= 4) {
    return true;
  }
  // Short fragments like "n = 42", "α = 0.5", or Unicode math like "𝐷(𝑥)".
  if (words <= 3 && symbolCount >= 1 && letters <= 6) {
    return true;
  }
  return false;
}

/**
 * True for the opening line of a display optimization objective.
 *
 * `minB ||...|| + ...` and `minC ||...|| + ...` contain enough lettered tokens
 * to pass the prose heuristic, but they are equations, not sentences. The
 * pattern deliberately requires a variable or delimiter immediately after
 * `min`/`max`, so ordinary words such as "minimum" and "maximize" stay prose.
 */
export function looksLikeOptimizationEquation(text: string): boolean {
  const trimmed = text.trim();
  const startsObjective =
    /^(?:min|max)(?=$|\s|[A-Z0-9_{[(\\])/.test(trimmed) ||
    /^arg\s*(?:min|max)\b/i.test(trimmed);
  return startsObjective && hasMathSymbol(trimmed);
}

/**
 * True for a line made only of mathematical notation and symbol-font glyphs.
 *
 * Some PDFs encode the absolute-value bars as `jj`, so a formula such as
 * `jjPS⊥(Z)jj2F βjjSjj1 Ep(S)` has enough letters to resemble prose while
 * containing no natural-language connector at all.
 */
export function looksLikeSymbolOnlyEquation(text: string): boolean {
  const trimmed = text.trim();
  // Bad character maps can turn a continued radical into repeated "fi"
  // ligatures (pffiffi, qffiffi, rffiffi, sffiffi, vffiffi, 2sffiffi) or the
  // relation sign of a bound into an accented letter.
  if (
    !/[\u3040-\u30ff\u3400-\u9fff]/.test(trimmed) &&
    !/\b(?:the|and|or|of|to|for|where|with|by|is|are|we|our|let|if)\b/i.test(
      trimmed,
    ) &&
    (/^(?:[\d.,+-]*[a-z])?(?:f+i){3,}/i.test(trimmed) ||
      /ffiffi/i.test(trimmed) ||
      (/^[\u0080-\uffff]\s/.test(trimmed) &&
        (trimmed.match(GREEK_LETTERS)?.length ?? 0) >= 3 &&
        /(?:max|min|[∇∑∏∫])/.test(trimmed) &&
        !/\b[a-z]{6,}\b/.test(trimmed)))
  )
    return true;
  // Corrupted ToUnicode CMap output: dense punctuation/Latin-1 noise with no
  // CJK or real English words (e.g. `1B=E1+<;3E.=,BE+=1?=<;3E.=,BE7,3,BE`,
  // `!KKK!KKK > !MKK ®ã yCJNK`, or `(¡01&`).
  const compactSym = trimmed.replace(/\s+/g, "");
  if (
    compactSym.length >= 5 &&
    !/[\u3040-\u30ff\u3400-\u9fff]/.test(compactSym)
  ) {
    const noiseCount = (
      compactSym.match(/[!"#$%&'()*+;<=>?@[\]^_`~¡-ÿ]/g) ?? []
    ).length;
    const realWords = (trimmed.match(/\b[A-Z]?[a-z]{2,}\b/g) ?? []).filter(
      (w) => !/^(.)\1{2,}$/i.test(w) && /[aeiouy]/i.test(w),
    ).length;
    if (
      realWords === 0 &&
      ((compactSym.length >= 8 &&
        noiseCount >= 4 &&
        noiseCount / compactSym.length >= 0.3) ||
        (noiseCount >= 3 && noiseCount / compactSym.length >= 0.45))
    ) {
      return true;
    }
  }
  // Word/MathType equations whose operators (`=`, `+`, `−`) are drawn as vector
  // strokes leave only subscripted variables, Kalman-filter `k1|k1` indices,
  // and parenthesized arguments in the text layer (`xk1 f (xk k| )Fk(xk xk k| )`,
  // `K12 1 3 T 12 2 3 T`, `S 1ijobj(Ci Ci)2`, `Knc2 i= kpni 4 sinwn coswn 05;`).
  if (
    compactSym.length >= 6 &&
    trimmed.length <= 180 &&
    !/[\u3040-\u30ff\u3400-\u9fff]/.test(trimmed) &&
    !/[A-Z][a-z]{3,}/.test(trimmed) &&
    !/\b(?:the|and|or|of|to|in|for|with|where|when|is|are|was|were|we|our|let|if|from|by|as|can|be|not|this|that)\b/i.test(
      trimmed,
    )
  ) {
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    const plainLongWords = tokens.filter((tok) =>
      /^[a-z]{5,}$/.test(tok),
    ).length;
    const mathVarTokens = tokens.filter(
      (tok) =>
        /^(?:[A-Za-z]{1,2}\d+|\d+[A-Za-z]+|[A-Za-z0-9|()[\]{};,'=¦-]+)$/.test(
          tok,
        ) &&
        (/[A-Za-z]\d|\d[A-Za-z]|[|()[\]=;¦']/.test(tok) ||
          /^[A-Za-z]{1,2}$/.test(tok) ||
          /^[A-Z]{2,}[a-z]?$/.test(tok) ||
          /^\d+(?:\.\d+)?$/.test(tok)),
    ).length;
    const strongCount = tokens.filter((tok) =>
      /[A-Za-z]\d|\d[A-Za-z]|[|()[\]=;¦']/.test(tok),
    ).length;
    const hasStrongMathToken =
      /[A-Za-z0-9]+\|[A-Za-z0-9\s)]/.test(trimmed) ||
      strongCount >= 2 ||
      (strongCount >= 1 &&
        tokens.length >= 4 &&
        mathVarTokens === tokens.length &&
        /\d/.test(trimmed) &&
        /[A-Za-z]/.test(trimmed));
    if (
      plainLongWords <= 1 &&
      hasStrongMathToken &&
      tokens.length >= 2 &&
      mathVarTokens / tokens.length >= 0.72
    ) {
      return true;
    }
  }
  if (!hasMathSymbol(trimmed)) {
    return false;
  }
  // Subscripts like "a,b" and repeated capital A are variables, not
  // articles, in symbolic bounds with no sentence words.
  if (
    /[∈∉∥∑∏∫]/.test(trimmed) &&
    /[=≥≤]/.test(trimmed) &&
    !/[\u3040-\u30ff\u3400-\u9fff]|\b[A-Z]?[a-z]{5,}\b/.test(trimmed) &&
    !/\b(?:the|and|or|of|to|for|is|are|we|our|let|if)\b/i.test(trimmed)
  )
    return true;
  // A line with 4+ regular multi-letter English words (e.g. a comma-separated
  // list of disease/cancer types with sample counts "(HNSC, n=506), Kidney
  // Chromophobe (KICH, n=66)") is prose, never a symbol-only equation.
  const longWords = (trimmed.match(/\b[A-Za-z]{4,}\b/g) ?? []).length;
  if (longWords >= 4) {
    return false;
  }
  const proseConnectors =
    trimmed.match(
      /\b(?:a|an|the|and|or|of|to|in|for|with|where|when|is|are|was|were|we|our|this|that|these|those|from|by|as|can|be|it|its|has|have|not)\b/gi,
    ) ?? [];
  return proseConnectors.length === 0;
}

/**
 * True when a math-heavy line still contains a natural-language clause.
 *
 * A line can begin with a display formula and continue with "..., denoted as
 * ... Then for bird-1, we ...". Treating the whole line as a formula leaves the
 * prose untranslated. Two common function words are enough here; optimization
 * objectives and symbol-only equations are checked before this rule.
 */
export function hasNaturalLanguageClause(text: string): boolean {
  const connectors =
    text.match(
      /\b(?:a|an|the|and|or|of|to|in|for|with|where|when|is|are|was|were|we|our|this|that|these|those|from|by|as|can|be|it|its|has|have|not|then|which|while|if|at)\b/gi,
    ) ?? [];
  const substantialWords = (text.match(/\b[A-Za-z]{3,}\b/g) ?? []).filter(
    (word) =>
      !/^(?:the|and|for|with|where|when|are|was|were|our|this|that|these|those|from|can|have|not|then|which|while)$/i.test(
        word,
      ),
  );
  return (
    connectors.length >= 2 ||
    (connectors.length >= 1 && substantialWords.length >= 3)
  );
}

/** True for prose openings such as `lowestL6=0.` attached to an equation. */
export function startsWithNaturalWordEquation(text: string): boolean {
  const trimmed = text.trim();
  return (
    /^[a-z]{3,}(?:\s*[A-Z]|\s+[A-Z])/.test(trimmed) && hasMathSymbol(trimmed)
  );
}

/**
 * Repairs common PDF text-layer formula artefacts for an LLM prompt.
 *
 * This does not replace the source page or the cached source text. It only
 * gives the model a faithful reading where the PDF font encoding has already
 * destroyed the visible notation: hats arrive as `^`, norm bars as `jj`, and
 * an inner product may be split into glyph-name fragments.
 */
export function repairFormulaPromptText(text: string): string {
  return text
    .replace(
      /x\^ij\(t\)=xj t xi\(t\)=jjxj t xi jjt/gi,
      "\\hat{x}_{ij}(t)=\\frac{x_j(t)-x_i(t)}{\\lVert x_j(t)-x_i(t)\\rVert}",
    )
    .replace(
      /\bvit\+\s*1=v\^i t \+ j2Siwij t v\^j t\b/gi,
      "v_i(t+1)=\\hat{v}_i(t)+\\sum_{j\\in S_i} w_{ij}(t)\\hat{v}_j(t)",
    )
    .replace(
      /\bwij\(t\)=\s*PMijMt,τ\(\)t,τ/gi,
      "w_{ij}(t)=\\frac{M_{ij}(t,\\tau)}{\\sum_{j\\in S_i}M_{ij}(t,\\tau)}",
    )
    .replace(/ffv\^i,x\^ij/gi, "\\langle \\hat{v}_i, \\hat{x}_{ij}\\rangle")
    .replace(/1 \+v\^i x\^ij=2/gi, "\\frac{1+\\hat{v}_i\\cdot\\hat{x}_{ij}}{2}")
    .replace(/\bv\^i x\^ij\b/gi, "\\hat{v}_i\\cdot\\hat{x}_{ij}")
    .replace(/\bv\^i\b/gi, "\\hat{v}_i")
    .replace(/\bv\^j\b/gi, "\\hat{v}_j")
    .replace(/\bx\^ij\b/gi, "\\hat{x}_{ij}")
    .replace(/\bMijt,τ\b/g, "M_{ij}(t,\\tau)")
    .replace(/\bMij\b/g, "M_{ij}")
    .replace(/\bwij\b/g, "w_{ij}")
    .replace(/\bSi(?= (?:indicates|represents|is)\b)/g, "S_i");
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

/**
 * The codes a PDF's text layer emits for glyphs it could not map to text.
 *
 * Separate from `SYMBOL_FONT_ARTEFACT`: that set is a *detector* - "this block
 * reads like a symbol font" - and is consulted before cleaning, so its Latin-1
 * members are also listed here for the cleaner to drop.
 */
const PDF_GLYPH_CODE =
  /[\ufffd\ufdd0-\ufdef\ufffe\uffff\ue000-\uf8ff\u2044\u00bc-\u00be\u00d0\u00de\u00fe\u00f0\u00ff\u02c6-\u02dc]/;

/**
 * Drops the codes that stand for glyphs the PDF never gave a Unicode meaning.
 *
 * A paper that sets mathematics in a font without a Unicode mapping makes pdf.js
 * report whatever the font's encoding happens to say: control codes (\u0002,
 * \u0005, \u0010), the replacement character for glyphs it cannot map at all,
 * and Latin-1 letters standing in for brackets and fraction bars ("r ðtÞ", the
 * "1⁄4 v!iðtÞ" shape). Such a run is meaningless to a translator, but it sits
 * *inside* a sentence that is otherwise prose, so it used to be carried into the
 * translation - the model echoed the codes back into the Chinese as fraction
 * signs and empty boxes. Cleaning here happens *after* the verbatim decision, so
 * a block that is entirely a mis-mapped formula is still recognised as one and
 * left as the original pixels; only the prose that does get translated is
 * cleaned.
 *
 * Only codes that cannot be content are removed. Accented letters, Greek, CJK
 * and the mathematical operators all survive, so an inline formula keeps every
 * symbol the text layer did map correctly.
 */
export function stripPdfGlyphArtefacts(text: string): string {
  const normalized = text
    // The symbol font used by some PDFs reports parentheses in either order.
    .replace(/\u00de\u00f0/g, "()")
    .replace(/\u00f0\u00de/g, "()")
    .replace(/\u00f0\s*([A-Za-z0-9]+)\s*\u00de/g, "($1)")
    // The same symbol font uses f/g for the braces in membership notation.
    .replace(/([∈∉])\s*f\s*([0-9]+)\s*,\s*g\s*([0-9]+)/g, "$1{$2, $3}")
    .replace(/([∈∉])\s*f\s*([0-9,\s]+)\s*g/g, "$1{$2}")
    // Script glyphs are separate text runs in this PDF, so pdf.js inserts a
    // layout space between rank/σ and their argument until we repair it here.
    .replace(/\brank\s+([A-Z])\s*\(\s*(\d+)\s*\)/g, "rank($1$2)")
    .replace(/\bσ\s+([A-Za-z])\s*\(/g, "σ$1(")
    // This symbol-font run encodes the two absolute-value bars as "j".
    .replace(/∑([A-Za-z0-9])j(σ[^()\s]*\([^()]*\))j([0-9])/g, "∑$1|$2|$3")
    // A common symbol-font encoding for "=" and the multiplication sign.
    .replace(/1\u20444/g, "=");
  const chars = Array.from(normalized);
  let result = "";
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index];
    const code = char.codePointAt(0) ?? 0;
    if (
      code === 0x02 &&
      /[A-Za-z0-9]/.test(chars[index - 1] ?? "") &&
      /[A-Za-z0-9]/.test(chars[index + 1] ?? "")
    ) {
      result += "×";
      continue;
    }
    if (char === "\u00bc") {
      const next = chars
        .slice(index + 1)
        .find((candidate) => !/\s/.test(candidate));
      if (next && /[A-Za-z0-9\u0391-\u03c9(\u2211\u222b\u221a]/.test(next)) {
        result += "=";
        continue;
      }
    }
    // Control codes; tab, newline and carriage return are ordinary spacing.
    const control =
      (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      (code >= 0x7f && code <= 0x9f);
    if (control || PDF_GLYPH_CODE.test(char)) {
      continue;
    }
    result += char;
  }
  return result;
}

/** A single character that suggests mathematics rather than prose. */
const MATH_INDICATOR =
  /[=+×÷∑∏∫√∞≤≥≠≈±→←↔⇒∈∉∂∇^_{}]|[\u0391-\u03c9\u2102\u210d\u2115\u2119-\u211d\u2124]/;

export function hasMathSymbol(text: string): boolean {
  return MATH_INDICATOR.test(text);
}

/**
 * Characters that mean "mathematics" rather than "prose": the mathematical
 * operators, the arrows, the super/subscript digits, the set and relation
 * symbols, the special brackets, the primes and the Greek alphabet.
 *
 * Deliberately *not* included: the ASCII hyphen, the en/em dashes (U+2013/
 * U+2014) and the ordinary brackets. Those read as prose punctuation far more
 * often than as notation, and masking them would take whole clauses with them.
 */
const SYMBOL_CORE =
  /[\u00b0\u00b1\u00b7\u00d7\u00f7\u0391-\u03c9\u2016\u2020\u2021\u2032\u2033\u2070-\u209f\u2102\u210d\u2113\u2115\u2119-\u211d\u2124\u2135\u2190-\u21ff\u2200-\u22ff\u2308-\u230b\u27c0-\u27ef\u2a00-\u2aff]/;

/** Placeholder delimiters; see `protectSymbolSpans`. */
const MASK_OPEN = "\u27e6";
const MASK_CLOSE = "\u27e7";

/** Longest span of mathematics that is ever replaced by one placeholder. */
const MAX_SPAN_CHARS = 30;

/**
 * Shields inline mathematics from the translator.
 *
 * Free machine-translation endpoints ignore the prompt entirely, so the only
 * way to keep a formula intact is to hide it from them: each run of mathematics
 * is swapped for a placeholder before the request and put back afterwards. This
 * is what stopped `[t - τ, t]` coming back as `½t[□□□]τ,t[□□]` - the model had
 * dropped or transliterated the symbols because it could see them.
 *
 * A whitespace-delimited token is mathematics when it carries at least one
 * symbol from `SYMBOL_CORE` and is not mostly letters ("M(t,τ)", "≥0", "ω(t)"
 * qualify; "(see", "Fig." and "al." do not). Adjacent tokens are then merged so
 * `λ = 1` and `[t - τ, t]` become a single placeholder rather than several.
 *
 * `restoreSymbolSpans` puts the original characters back.
 */
export function protectSymbolSpans(text: string): {
  text: string;
  spans: string[];
} {
  const spans: string[] = [];
  if (!text) {
    return { text, spans };
  }
  const parts: Array<{ text: string; math: boolean; space: boolean }> = [];
  for (const part of text.split(/(\s+)/)) {
    if (!part) {
      continue;
    }
    if (/^\s+$/.test(part)) {
      parts.push({ text: part, math: false, space: true });
      continue;
    }
    const punctuation = part.match(/[,.;:!?]+$/)?.[0] ?? "";
    const body = punctuation ? part.slice(0, -punctuation.length) : part;
    if (isSymbolToken(body)) {
      parts.push({ text: body, math: true, space: false });
      if (punctuation) {
        parts.push({ text: punctuation, math: false, space: false });
      }
      continue;
    }
    const attached = splitAttachedMath(body);
    if (attached) {
      if (attached.prefix) {
        parts.push({ text: attached.prefix, math: false, space: false });
      }
      parts.push({ text: attached.math, math: true, space: false });
      if (punctuation) {
        parts.push({ text: punctuation, math: false, space: false });
      }
    } else {
      parts.push({ text: part, math: false, space: false });
    }
  }
  const out: string[] = [];
  let index = 0;
  while (index < parts.length) {
    if (!parts[index].math) {
      out.push(parts[index].text);
      index += 1;
      continue;
    }
    let end = index;
    let length = parts[index].text.length;
    while (
      end + 2 < parts.length &&
      parts[end + 1].space &&
      parts[end + 1].text === " " &&
      parts[end + 2].math &&
      // Never merge across a sentence boundary: the punctuation is the
      // translator's cue that one sentence ended and the next began.
      !/[.!?]/.test(parts[end].text) &&
      length + 1 + parts[end + 2].text.length <= MAX_SPAN_CHARS
    ) {
      end += 2;
      length += 1 + parts[end].text.length;
    }
    spans.push(
      parts
        .slice(index, end + 1)
        .map((part) => part.text)
        .join(""),
    );
    out.push(`${MASK_OPEN}${spans.length - 1}${MASK_CLOSE}`);
    index = end + 1;
  }
  return { text: out.join(""), spans };
}

/**
 * Splits a formula that is glued to the preceding word by a PDF text layer,
 * while leaving the word itself available for translation.
 *
 * `tensorB∈ℝHWT` is the common shape: the formula starts at the variable's
 * capital letter. Function notation such as `rank3(B)=...` is handled as a
 * whole token by `isSymbolToken` instead.
 */
function splitAttachedMath(
  token: string,
): { prefix: string; math: string } | null {
  const firstSymbol = token.search(SYMBOL_CORE);
  if (firstSymbol < 0) {
    return null;
  }
  if (/[()[\]{}]/.test(token)) {
    return null;
  }
  const head = token.slice(0, firstSymbol);
  const variable = [
    ...head.matchAll(/[A-Z][A-Za-z0-9_]*$/g),
    ...head.matchAll(
      /[\u0391-\u03c9\u2102\u210d\u2115\u2119-\u211d\u2124][A-Za-z0-9_]*$/g,
    ),
  ].sort((a, b) => (b.index ?? 0) - (a.index ?? 0))[0];
  const start = variable?.index ?? firstSymbol;
  return {
    prefix: token.slice(0, start),
    math: token.slice(start),
  };
}

/** Puts the spans `protectSymbolSpans` removed back into the translation. */
export function restoreSymbolSpans(text: string, spans: string[]): string {
  if (!spans.length) {
    return text;
  }
  return text.replace(/\u27e6\s*(\d+)\s*\u27e7/g, (match, digits: string) => {
    const span = spans[Number(digits)];
    return span === undefined ? match : span;
  });
}

/** Numbers formula rectangles in the same order as protected source spans. */
export function assignFormulaPlaceholders(
  formulas: readonly InlineFormulaRun[],
  spans: readonly string[],
): void {
  const used = new Set<InlineFormulaRun>();
  spans.forEach((span, index) => {
    const normalized = span.replace(/\s+/g, "");
    const formula =
      formulas.find(
        (candidate) =>
          !used.has(candidate) &&
          candidate.text.replace(/\s+/g, "") === normalized,
      ) ?? formulas.find((candidate) => !used.has(candidate));
    if (!formula) {
      return;
    }
    formula.placeholder = index;
    used.add(formula);
  });
}

/** True when a placeholder is still in `text`, i.e. the backend dropped one. */
export function hasUnrestoredSpans(text: string): boolean {
  return /\u27e6\s*\d+\s*\u27e7/.test(text);
}

/**
 * The Greek letters and operators a language model writes as LaTeX commands.
 *
 * `stripLatexMarkup` uses this to turn `\tau` back into `τ`, which is what the
 * PDF text layer actually contains.
 */
const LATEX_SYMBOL_COMMANDS: Record<string, string> = {
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  varepsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  vartheta: "ϑ",
  iota: "ι",
  kappa: "κ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  pi: "π",
  rho: "ρ",
  sigma: "σ",
  tau: "τ",
  upsilon: "υ",
  phi: "φ",
  varphi: "φ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",
  varkappa: "ϰ",
  Gamma: "Γ",
  Delta: "Δ",
  Theta: "Θ",
  Lambda: "Λ",
  Xi: "Ξ",
  Pi: "Π",
  Sigma: "Σ",
  Upsilon: "Υ",
  Phi: "Φ",
  Psi: "Ψ",
  Omega: "Ω",
  times: "×",
  div: "÷",
  pm: "±",
  mp: "∓",
  cdot: "·",
  ast: "∗",
  leq: "≤",
  le: "≤",
  geq: "≥",
  ge: "≥",
  neq: "≠",
  ne: "≠",
  ll: "≪",
  gg: "≫",
  approx: "≈",
  equiv: "≡",
  sim: "∼",
  propto: "∝",
  infty: "∞",
  partial: "∂",
  nabla: "∇",
  in: "∈",
  notin: "∉",
  to: "→",
  rightarrow: "→",
  leftarrow: "←",
  forall: "∀",
  exists: "∃",
  sum: "∑",
  prod: "∏",
  int: "∫",
  sqrt: "√",
};

/** Wrapping commands whose argument is the real content. */
const LATEX_WRAPPERS =
  /\\(?:text|mathrm|mathbf|mathit|mathsf|mathtt|mbox|operatorname|textrm|textit|textbf)\s*\{([^{}]*)\}/g;

/**
 * Removes the LaTeX a language model adds on its own.
 *
 * The PDF text layer holds plain Unicode (`t`, `τLF`, `M(t,τ)`), never LaTeX -
 * so `\(t\)`, `\(\tau_{LF}\)` and even a bare `\tauLF` are introduced by the
 * translator, and the reader then sees the markup on the page. An earlier prompt
 * invited exactly that by listing "LaTeX" among the things to preserve.
 *
 * This is a deliberate undo, not a LaTeX parser: it reverses the four shapes the
 * model produces and leaves everything else alone, so an identifier such as
 * `n_agents` survives.
 *
 *   1. `\(...\)` / `\[...\]` - drop the delimiters, keep the content;
 *   2. `\text{...}` and friends - keep the argument;
 *   3. a known command name (`\tau`) - replace it with its symbol (`τ`);
 *   4. `_{...}` / `^{...}` - keep the subscript/superscript as plain text, so
 *      `\tau_{LF}` ends up as `τLF` exactly as the PDF writes it.
 */
export function stripLatexMarkup(text: string): string {
  // Fast path: nothing to undo unless a backslash or a `_{}`/`^{}` group is
  // present, which is what keeps plain prose out of the regex work.
  if (!text || (text.indexOf("\\") < 0 && !/[_^]\s*\{/.test(text))) {
    return text;
  }
  // Protect genuine `$...$` / `$$...$$` math environments so valid LaTeX such as
  // `$\sum_{i=1}^{N}$` or `$\mathbb{R}^{d \times k}$` is never mangled into fragments.
  const preservedMath: string[] = [];
  const shielded = text.replace(
    /\$\$[\s\S]+?\$\$|\$[^$\n]+?\$/g,
    (match: string) => {
      if (
        /\\(?:frac|sum|prod|int|sqrt|mathbb|mathbf|mathcal|boldsymbol|hat|tilde|bar|vec|overline|underline|left|right|begin)\b|[_^]\s*\{[^{}]{2,}\}/.test(
          match,
        )
      ) {
        const idx = preservedMath.length;
        preservedMath.push(match);
        return `\uE000MATH${idx}\uE001`;
      }
      return match;
    },
  );
  // Also skip stripping `_{...}` / `^{...}` immediately after complex LaTeX commands
  // like `\mathbb{R}^{d \times k}` outside `$...$` delimiters.
  const hasComplexBareLatex =
    /\\(?:frac|mathbb|mathcal|sqrt|begin|left|right)\b/.test(shielded);
  let cleaned = shielded
    .replace(/\\\(([\s\S]*?)\\\)/g, "$1")
    .replace(/\\\[([\s\S]*?)\\\]/g, "$1")
    .replace(LATEX_WRAPPERS, "$1");
  if (!hasComplexBareLatex) {
    cleaned = cleaned
      .replace(/\\([A-Za-z]+)/g, (match: string, name: string) => {
        return latexCommandToSymbol(name) ?? match;
      })
      // Only after the command names are gone: this turns `\tau_{LF}` -> `τLF`
      .replace(/[_^]\s*\{([^{}]*)\}/g, "$1");
  }
  return preservedMath.length
    ? cleaned.replace(
        /\uE000MATH(\d+)\uE001/g,
        (_m, idx: string) => preservedMath[Number(idx)] ?? "",
      )
    : cleaned;
}

/**
 * The symbol for a LaTeX command name, or null when it is not a known command.
 *
 * The model sometimes glues the variable onto the command without a delimiter
 * (`\tauLF` instead of `\tau_{LF}`). A longer unknown name is therefore split at
 * the longest known prefix, but only when what follows reads as a variable
 * (an upper-case letter or a digit) - so `\tauLF` becomes `τLF` while a
 * mis-prefixed English word is left untouched.
 */
function latexCommandToSymbol(name: string): string | null {
  const exact = LATEX_SYMBOL_COMMANDS[name];
  if (exact !== undefined) {
    return exact;
  }
  for (let end = name.length - 1; end >= 2; end -= 1) {
    const symbol = LATEX_SYMBOL_COMMANDS[name.slice(0, end)];
    if (symbol === undefined) {
      continue;
    }
    const rest = name.slice(end);
    return /^[A-Z0-9]/.test(rest) ? symbol + rest : null;
  }
  return null;
}

function isSymbolToken(token: string): boolean {
  if (!token) {
    return false;
  }
  if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/.test(token)) {
    return false;
  }
  const compact = token.replace(/\s+/g, "");
  if (!compact) {
    return false;
  }
  const functionCall =
    /^(?:[A-Z][A-Za-z0-9]{0,7}\([^()]{0,24}\)|[a-z][A-Za-z]{0,7}\d+\([^()]{0,24}\)|[a-z]\d*[A-Z][A-Za-z0-9]{0,7}\([^()]{0,24}\)|[a-z][A-Za-z]{0,7}\([A-Z][A-Za-z0-9]{0,5}\))$/.test(
      compact,
    );
  if (!functionCall && !SYMBOL_CORE.test(token)) {
    return false;
  }
  /**
   * A symbol from `SYMBOL_CORE` is already strong evidence of mathematics, so
   * the only job left is to reject words that merely carry one. A letter *ratio*
   * used to do that, but it also let real variables through: `τLF` is two thirds
   * letters, so it was handed to the translator, which rewrote it as `\tauLF`.
   * A plain letter count keeps `τLF` and `MSE`-style variables masked, while
   * ordinary words never reach this line (they carry no core symbol at all).
   */
  const letters = (compact.match(/[A-Za-z]/g) ?? []).length;
  const structured =
    /[()[\]{}]/.test(compact) &&
    /[=+\-\u2212\u00d7\u00f7<=>\u2190-\u21ff\u2200-\u22ff\u2a00-\u2aff]/.test(
      compact,
    );
  return letters <= 6 || functionCall || structured;
}

export function looksLikeSymbolText(text: string): boolean {
  if (SYMBOL_FONT_ARTEFACT.test(text)) {
    // A real multi-word sentence that merely contains one fraction slash (1⁄2)
    // or a single stray PDF glyph artefact must stay prose rather than turning
    // the entire paragraph into an untranslated formula block.
    if (!hasNaturalLanguageClause(text)) {
      return true;
    }
    const artefacts = (
      text.match(new RegExp(SYMBOL_FONT_ARTEFACT.source, "g")) ?? []
    ).length;
    const words = (text.match(/\b[A-Za-z]{3,}\b/g) ?? []).length;
    if (artefacts >= 3 && artefacts >= words) {
      return true;
    }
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
import type { InlineFormulaRun } from "./types";
