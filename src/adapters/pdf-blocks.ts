import { logger } from "../core/logger";
import {
  looksLikeFormula,
  looksLikeMultiAssignment,
  looksLikeNumberedEquation,
  hasNaturalLanguageClause,
  looksLikeOptimizationEquation,
  looksLikeSymbolOnlyEquation,
  looksLikeSymbolText,
  startsWithNaturalWordEquation,
  stripPdfGlyphArtefacts,
} from "../core/text-segmenter";
import { hasMathSymbol, looksLikeProseLine } from "../core/text-segmenter";
import type { InlineFormulaRun } from "../core/types";
import { getOps, getPageHandle } from "./pdf-renderer";

/**
 * Turns a PDF page into positioned blocks.
 *
 * Why: translating text into the *same layout* as the original needs to know
 * where each paragraph sits and how big its type is, and figures need to be
 * marked where they are rather than mentioned in a footer. Zotero's text
 * extraction returns one flat string per page, so pdf.js is used instead - it is
 * already bundled for rendering (docs/architecture.md, D7).
 *
 * Reading order: full-width lines (titles, abstracts) split the page into
 * horizontal bands; inside a band the left column is read before the right one.
 *
 * A page does not have to use one column layout throughout. A journal cover is
 * the clearest example: the "article info" panel and the abstract sit side by
 * side at a *narrower* gutter than the two-column body underneath them, and the
 * highlights box above them is a single wide column. Detecting one gutter for
 * the whole page merged the cover's panels into one block, so their text was
 * interleaved ("Article history: Self-organised emergent patterns ...") and the
 * translation of that block was nonsense. Gutters are therefore detected as
 * corridors: an x range that several rows agree is white space.
 */

const MODULE = "pdf-blocks";

export interface BlockRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type BlockKind = "paragraph" | "formula" | "table";

export interface PageBlock {
  kind: BlockKind;
  text: string;
  rect: BlockRect;
  /** Estimated type size in PDF points. */
  fontSize: number;
  /** True for a standalone bold subheading. */
  bold?: boolean;
  /** True when the paragraph opens with a run-in bold lead-in phrase. */
  leadInBold?: boolean;
  /** A detected full-width caption whose rectangle must not be clamped. */
  fullWidth?: boolean;
  /** First-line indent in PDF points, relative to `rect.x`. */
  indent: number;
  /** 0 = left column, 1 = right column, -1 = spans the page. */
  column: number;
  inlineFormulas?: InlineFormulaRun[];
}

export interface PageLayout {
  width: number;
  height: number;
  blocks: PageBlock[];
  /** Rects of the raster images drawn on the page. */
  images: BlockRect[];
  /**
   * The page's column gutters, each with the rows that back it.
   *
   * Exposed because it *is* the page's layout model: the block pass constrains
   * blocks to a column with it, and the development dump prints it to make a
   * wrong-looking page explainable.
   */
  gutters: Array<{ lo: number; hi: number; top: number; bottom: number }>;
  /** Rects of the tables found on the page (kept verbatim, never translated). */
  tables: BlockRect[];
}

/**
 * Fonts that only ever appear in formulas.
 *
 * The patterns follow what the formula-preserving PDF translators (BabelDOC /
 * PDFMathTranslate and friends) treat as math fonts: the TeX Computer Modern
 * series, the AMS symbol fonts, STIX/XITS, Adobe's math pi, and the MathJax
 * web fonts.
 */
const MATH_FONT =
  /(CMMI|CMSY|CMEX|CMR\d*|MSAM|MSBM|Euler|EUSM|Symbol|MathematicalPi|STIX|XITS|LatinModern|CambriaMath|Asana-?Math|TeXGyre\w*Math|LibertinusMath|MinionMath|MT-?Extra|EuclidMath|UniversalMath|AdvP4C4E|mtmi|mtsy|MathJax|MJX|Dingbats)/i;

interface Line {
  top: number;
  bottom: number;
  x0: number;
  x1: number;
  fontSize: number;
  text: string;
  mathFont: boolean;
  /**
   * The font most of the line's glyphs are set in (pdf.js' `loadedName`).
   *
   * A run-in heading - a short bold phrase introducing the paragraph under it -
   * is set in a different font resource from the body, and pdf.js reports each
   * font resource under its own name even though it exposes no weight of its
   * own. A change of font between two lines is therefore the one signal that a
   * heading has ended and the paragraph has begun; ordinary prose keeps a single
   * font per line, and the inline emphasis inside a sentence (an italic term, a
   * bold word) is always the minority of its line and so never becomes the
   * dominant font.
   */
  fontName: string;
  /**
   * True when the line mixes at least two font sizes - the signature of
   * superscripts and subscripts set inline with the base text. Ordinary prose
   * keeps one size per line, so this (combined with a math character) is a
   * reliable formula signal the text alone cannot give.
   */
  mixedSizes: boolean;
  /** Non-empty when the line opens with a run-in bold/distinct lead-in phrase ending with '.' or ':'. */
  leadInFont?: string;
  /** Right edge and bottom of a leading drop cap (if any) so wrapped lines beside it stay in the same paragraph. */
  dropCapRight?: number;
  dropCapBottom?: number;
  inlineFormulas: InlineFormulaRun[];
}

/** Character with its position in page space, used while building lines. */
interface TextChar {
  str: string;
  x: number;
  x1: number;
  baseline: number;
  top: number;
  bottom: number;
  fontSize: number;
  fontName: string;
}

/** A wide gap inside one row: the white space between two runs of text. */
interface Gap {
  /** Index of the first character after the gap. */
  index: number;
  /** Where the run before the gap ends. */
  lo: number;
  /** Where the run after the gap starts. */
  hi: number;
}

/**
 * An x range that enough rows agree is a column gutter.
 *
 * `rows` is how many rows back it, which is what makes a corridor trustworthy:
 * a single row with a wide space is not a column break.
 */
interface Corridor {
  lo: number;
  hi: number;
  rows: number;
  /** Vertical extent of the rows that back the corridor, plus a small margin. */
  top: number;
  bottom: number;
}

/**
 * A grid of rows and columns - a table - found on the page.
 *
 * It is kept as one opaque block: the original page already shows the table,
 * re-typesetting it would need its structure, and treating each cell as its own
 * segment sent a request per cell (every word, effectively) for text that is
 * mostly names and numbers.
 */
interface TableRegion {
  rect: BlockRect;
  /** Top of the rows that form the grid; used to pull them out of the prose. */
  rowTops: number[];
  text: string;
  fontSize: number;
}

/** A detected table plus the gutters that gave it away. */
export interface TableCandidate {
  region: TableRegion;
  gutters: Corridor[];
}

/**
 * A gap must leave at least this share of the page width as text on *both*
 * sides before it can be a gutter.
 *
 * Deliberately small: on a journal cover the article-info column is only ~7% of
 * the page width, and requiring 10% (the first version of this code) is exactly
 * why that page was never split.
 */
const MIN_GUTTER_SIDE = 0.05;
/**
 * Minimum text a row must have on the right of a wide gap for that gap to count.
 *
 * Kept small on purpose. On page 87 of the review paper the right column's line
 * at some baselines is nothing but a formula fragment - "∑Nk", "k=1" - a few
 * points wide. Requiring a "substantial" right side (5% of the page) threw those
 * gaps away, the row was never split, and the left column's prose was then laid
 * out across the full page width and drawn over the right column.
 */
const MIN_GUTTER_RIGHT_SIDE = 2;
/**
 * How much text must sit to the left of a gutter before a block that reaches
 * across it is treated as a merge of two columns rather than a block that
 * belongs to the right column and merely starts near the gutter.
 */
const MIN_COLUMN_TEXT = 24;
/** How many rows must agree before a corridor counts as a gutter. */
const MIN_GUTTER_ROWS = 3;
/**
 * How wide a corridor has to be to count on fewer than MIN_GUTTER_ROWS gaps.
 *
 * The band between a journal page's narrow article-info column and the abstract
 * beside it is wide - a seventh of the page - while the white spaces inside a
 * multi-line display equation are a twentieth. Only the former is a column
 * boundary; the latter would split the equation into pieces.
 */
const MIN_WIDE_GUTTER_SHARE = 0.1;
/**
 * How much of a corridor's band has to read as two columns for it to be one.
 *
 * The rows that produced the gap all agree by construction; what this measures
 * is whether the rows *around* them do. On a real gutter essentially every row
 * in the band sits wholly on one side or breaks at the corridor, so the share is
 * at or near 1. A share well below it means the gap is a coincidence of
 * scattered rows (formula-dense prose, a pseudocode box, a figure) - a corridor
 * there clamps the column's own prose to a sliver. Measured on the sample corpus
 * the two cases are far apart: real gutters sit at 0.93-1.00, the phantom ones
 * at 0.17-0.74.
 */
const MIN_GUTTER_SUPPORT_SHARE = 0.75;
/** Two rows count as sharing a gutter when their inner edges agree this closely. */
const GUTTER_EDGE_TOLERANCE = 2.5;
/**
 * How close two gutters may sit before the weaker one is treated as part of the
 * stronger one's column.
 *
 * A row can end past the gutter it belongs to, so three such rows agreeing on
 * where the *next* thing starts look like a second gutter just inside the right
 * column ("flee", "k", "start" fragments at 315-323 next to a gutter at 295-306).
 * Real second gutters - a third column, a table, the cover's two bands - are a
 * column apart, not an em.
 */
const NESTED_GUTTER_DISTANCE = 18;
/**
 * Collapses letter-spaced uppercase publisher labels (e.g. Wiley/Springer/Nature
 * `"F I G U R E 2"` -> `"FIGURE 2"`, `"TA B L E 1"` -> `"TABLE 1"`,
 * `"K E Y W O R D S"` -> `"KEYWORDS"`, `"R E V I E W"` -> `"REVIEW"`) so
 * caption protection, reference filtering, and LLM input see clean words.
 */
const LETTER_SPACED_LABEL_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/^F\s*I\s*G\s*U\s*R\s*E(?=\s*[A-Za-z]?\d)/i, "FIGURE"],
  [/^F\s*I\s*G\.?(?=\s*[A-Za-z]?\d)/i, "FIG."],
  [/^T\s*A\s*B\s*L\s*E(?=\s*[A-Za-z]?\d)/i, "TABLE"],
  [/^B\s*O\s*X(?=\s*[A-Za-z]?\d)/i, "BOX"],
  [/^S\s*C\s*H\s*E\s*M\s*E(?=\s*[A-Za-z]?\d)/i, "SCHEME"],
  [/^P\s*L\s*A\s*T\s*E(?=\s*[A-Za-z]?\d)/i, "PLATE"],
  [/^K\s*E\s*Y\s*W\s*O\s*R\s*D\s*S$/i, "KEYWORDS"],
  [/^K\s*E\s*Y\s+W\s*O\s*R\s*D\s*S$/i, "KEY WORDS"],
  [/^A\s*B\s*S\s*T\s*R\s*A\s*C\s*T$/i, "ABSTRACT"],
  [/^R\s*E\s*V\s*I\s*E\s*W$/i, "REVIEW"],
  [/^R\s*E\s*F\s*E\s*R\s*E\s*N\s*C\s*E\s*S$/i, "REFERENCES"],
];

export function normalizeSpacedLabel(text: string): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  for (const [pattern, replacement] of LETTER_SPACED_LABEL_PATTERNS) {
    if (pattern.test(trimmed)) {
      return trimmed.replace(pattern, replacement);
    }
  }
  return trimmed;
}

/**
 * How far a row may sit outside a corridor's supporting rows and still be split
 * at it. Covers a band's first/last line (including an indented right-column
 * opening line at a standard 13-15pt leading) when it lacks a matching gap edge.
 */
const GUTTER_Y_MARGIN = 15;
/** The whole run after a gap that is just an equation number, e.g. "(2)". */
const EQUATION_NUMBER_RUN = /^\((?:[A-Za-z]\.?)?\d{1,3}(?:\.\d{1,3})?[a-z]?\)$/;

/**
 * A line set this much below its column's body size is a subscript or a
 * superscript of another line, not a line of its own.
 */
const FRAGMENT_FONT_SHARE = 0.8;
/**
 * Longest wordless run that is still read as a symbol fragment - the stacked
 * "1/T" above and below a fraction bar, a sum's "k=1", a lone "(2)".
 *
 * Kept very short on purpose. A wider window also swallows the tail of a
 * citation ("2020).") or a page's closing number, which both deletes real text
 * from the block and used to break that block in two.
 */
const FRAGMENT_MAX_CHARS = 4;

/** A line that opens a list or checklist item: it starts a block of its own. */
const BULLET_START = /^[•·‣▪◦●○◆■□※*☐☑✓✔❍❑❏❐]\s*/u;
/**
 * A line that opens a *numbered* or checklist-labeled list item ("1. ", "2) ",
 * "A1. ").
 *
 * The bullet rule above only sees symbol markers, so a numbered list was read
 * as running prose: the item that started mid-paragraph was glued to the
 * sentence before it ("...pursues the following goals: 1. Define ...") and the
 * translation re-flowed all four items into one paragraph, throwing the list
 * away. The marker has to open the line and be followed by whitespace and a
 * word, which keeps it off section numbers ("3.1. Data Collection"), decimals
 * ("3.5 million"), years ("1990. The") and equation numbers.
 *
 * A leading parenthesis is deliberately *not* allowed. "(1) macroscopic ...
 * (2) microscopic", an enumeration inside a running sentence that merely
 * wrapped onto a new line, looks exactly like a list marker, and treating it
 * as one cut the sentence in two.
 */
const REFERENCE_MARKER = /^\[\d{1,4}\]\s*\p{L}/u;
const NUMBERED_ITEM_START = /^(?:[A-Z]?\d{1,2})[.)]\s+\S/u;
/**
 * A line that ends a sentence.
 *
 * The short-line test needs it: a caption or a list wraps mid-sentence all the
 * time, and breaking there would cut one thought into several requests. A
 * paragraph's last line, on the other hand, ends with punctuation.
 */
const SENTENCE_END = /[.!?。！？][")'”’\]]?$/u;
/**
 * How many gutters in one band of the page make that band a grid rather than
 * columns.
 *
 * A page of prose has one or two - a two-column body, a cover's two panels - so
 * three or more gutters side by side is a table. Page 96 of the review paper is
 * the case this exists for: seven table columns produced six "gutters", every
 * cell became its own segment (89 blocks on one page, each cell a separate
 * request), and the table's own grid then governed the rows around it.
 */
const MIN_TABLE_GUTTERS = 3;
/** Rows a grid needs before it is a table rather than an odd pair of lines. */
const MIN_TABLE_ROWS = 3;
/** Slack for a cell whose baseline sits a fraction below the row it belongs to. */
const TABLE_ROW_TOLERANCE = 2.5;
/** Slack for a real table that merely touches a figure region's edge. */
const TABLE_FIGURE_TOLERANCE = 2;

/** A group of vertically stacked, identical-width shaded row bands (zebra table). */
interface ZebraGroup {
  rect: BlockRect;
  stripes: BlockRect[];
}

export interface DocumentLayoutProfile {
  /** Repeating top-margin templates (digits normalized to '#'). */
  repeatingTopHeaders: ReadonlySet<string>;
  /** Repeating bottom-margin templates (digits normalized to '#'). */
  repeatingBottomFooters: ReadonlySet<string>;
  /** Document-wide median body font size across sampled interior pages. */
  bodyFontSize: number | null;
  /** Document-wide two-column center gutter when interior pages share one. */
  twoColumnGutter: { lo: number; hi: number } | null;
}

export function normalizeMarginTemplate(text: string): string {
  return text.trim().toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ");
}

/**
 * Samples up to 8 pages across a PDF using lightweight text-layer geometry to
 * establish document-wide invariants: repeating running headers/footers,
 * dominant body font size, and consistent two-column center gutters.
 */
export async function analyzeDocumentLayout(
  attachmentID: number,
  totalPages: number,
): Promise<DocumentLayoutProfile> {
  const empty: DocumentLayoutProfile = {
    repeatingTopHeaders: new Set(),
    repeatingBottomFooters: new Set(),
    bodyFontSize: null,
    twoColumnGutter: null,
  };
  if (totalPages < 3) {
    return empty;
  }

  const maxSamples = Math.min(8, totalPages);
  const sampleIndices = new Set<number>();
  for (let i = 0; i < maxSamples; i++) {
    const idx = Math.min(
      totalPages - 1,
      Math.round((i * (totalPages - 1)) / Math.max(1, maxSamples - 1)),
    );
    sampleIndices.add(idx);
  }
  const orderedSamples = [...sampleIndices].sort((a, b) => a - b);

  const topCounts = new Map<string, number>();
  const bottomCounts = new Map<string, number>();
  const interiorFontSizes: number[] = [];
  const centerGutters: Array<{ lo: number; hi: number }> = [];
  let interiorSampled = 0;

  for (const pageIndex of orderedSamples) {
    let handle: Awaited<ReturnType<typeof getPageHandle>>;
    let items: Array<{
      str: string;
      transform: number[];
      width: number;
      height: number;
      fontName: string;
    }>;
    try {
      handle = await getPageHandle(attachmentID, pageIndex);
      items = (await handle.page.getTextContent()).items;
    } catch {
      continue;
    }

    const chars: TextChar[] = [];
    for (const item of items) {
      if (!item.str || !item.str.trim()) {
        continue;
      }
      const m = handle.util.transform(handle.viewportTransform, item.transform);
      if (Math.abs(m[1]) > Math.abs(m[0]) * 0.5) {
        continue;
      }
      const fontSize = Math.hypot(m[2], m[3]) || item.height || 10;
      const x = m[4];
      const baseline = m[5];
      chars.push({
        str: item.str,
        x,
        x1: x + (item.width || 0),
        baseline,
        top: baseline - fontSize * 0.85,
        bottom: baseline + fontSize * 0.3,
        fontSize,
        fontName: item.fontName ?? "",
      });
    }
    if (!chars.length) {
      continue;
    }

    chars.sort((a, b) => a.top - b.top || a.x - b.x);
    const rows: TextChar[][] = [];
    for (const c of chars) {
      const row = rows[rows.length - 1];
      if (row && Math.abs(c.top - row[0].top) <= row[0].fontSize * 0.5) {
        row.push(c);
      } else {
        rows.push([c]);
      }
    }

    const pageTopSet = new Set<string>();
    const pageBottomSet = new Set<string>();
    const topBand = handle.height * 0.088;
    const bottomBand = handle.height * 0.912;
    for (const row of rows) {
      const sorted = [...row].sort((a, b) => a.x - b.x);
      const rowTop = Math.min(...sorted.map((c) => c.top));
      const rowBottom = Math.max(...sorted.map((c) => c.bottom));
      const rowFont = dominantFontSize(sorted);
      if (rowFont > 11.5) {
        continue;
      }
      if (rowBottom <= topBand) {
        const tmpl = normalizeMarginTemplate(makeLine(sorted).text);
        if (tmpl.length >= 3 && tmpl.length <= 180) {
          pageTopSet.add(tmpl);
        }
      } else if (rowTop >= bottomBand) {
        const tmpl = normalizeMarginTemplate(makeLine(sorted).text);
        if (tmpl.length >= 3 && tmpl.length <= 180) {
          pageBottomSet.add(tmpl);
        }
      }
    }
    for (const tmpl of pageTopSet) {
      topCounts.set(tmpl, (topCounts.get(tmpl) ?? 0) + 1);
    }
    for (const tmpl of pageBottomSet) {
      bottomCounts.set(tmpl, (bottomCounts.get(tmpl) ?? 0) + 1);
    }

    if (pageIndex > 0) {
      interiorSampled++;
      interiorFontSizes.push(dominantFontSize(chars));
      const gutters = detectGutters(rows, handle.width);
      const center = gutters
        .filter((g) => {
          const mid = (g.lo + g.hi) / 2;
          return (
            mid >= handle.width * 0.42 &&
            mid <= handle.width * 0.58 &&
            g.hi - g.lo >= 8 &&
            g.rows >= 5
          );
        })
        .sort((a, b) => b.rows - a.rows)[0];
      if (center) {
        centerGutters.push({ lo: center.lo, hi: center.hi });
      }
    }
  }

  const repeatThreshold = Math.max(3, Math.ceil(orderedSamples.length * 0.45));
  const repeatingTopHeaders = new Set<string>();
  for (const [tmpl, count] of topCounts) {
    if (count >= repeatThreshold) {
      repeatingTopHeaders.add(tmpl);
    }
  }
  const repeatingBottomFooters = new Set<string>();
  for (const [tmpl, count] of bottomCounts) {
    if (count >= repeatThreshold) {
      repeatingBottomFooters.add(tmpl);
    }
  }

  let bodyFontSize: number | null = null;
  if (interiorFontSizes.length >= 2) {
    const sortedFs = [...interiorFontSizes].sort((a, b) => a - b);
    bodyFontSize = sortedFs[Math.floor(sortedFs.length / 2)];
  }

  let twoColumnGutter: { lo: number; hi: number } | null = null;
  if (
    interiorSampled >= 2 &&
    centerGutters.length >= Math.max(2, Math.ceil(interiorSampled * 0.4))
  ) {
    const los = centerGutters.map((g) => g.lo).sort((a, b) => a - b);
    const his = centerGutters.map((g) => g.hi).sort((a, b) => a - b);
    const medLo = los[Math.floor(los.length / 2)];
    const medHi = his[Math.floor(his.length / 2)];
    const consistent = centerGutters.filter(
      (g) => Math.abs(g.lo - medLo) <= 12 && Math.abs(g.hi - medHi) <= 12,
    );
    if (consistent.length >= Math.max(2, Math.ceil(interiorSampled * 0.4))) {
      twoColumnGutter = { lo: medLo, hi: medHi };
    }
  }

  logger.debug(
    MODULE,
    `document layout profile (${orderedSamples.length} sampled pages): ` +
      `topHeaders=${repeatingTopHeaders.size} bottomFooters=${repeatingBottomFooters.size} ` +
      `bodyFont=${bodyFontSize?.toFixed(1) ?? "n/a"} ` +
      `twoCol=${twoColumnGutter ? `${twoColumnGutter.lo.toFixed(1)}-${twoColumnGutter.hi.toFixed(1)}` : "none"}`,
  );

  return {
    repeatingTopHeaders,
    repeatingBottomFooters,
    bodyFontSize,
    twoColumnGutter,
  };
}

// pdf.js emits all text in an embedded PDF, including discarded margins of
// cropped figures. Only constrain fonts used exclusively inside bounded forms.
// A font shared with the main page has a null entry and remains unrestricted.
type FormFonts = Map<string, BlockRect[] | null>;

export function overlapsForm(
  bounds: readonly BlockRect[],
  x: number,
  baseline: number,
  width: number,
  em: number,
): boolean {
  return bounds.some(
    (r) =>
      x + width > r.x &&
      x < r.x + r.width &&
      baseline >= r.y - em * 0.2 &&
      baseline - em * 0.85 <= r.y + r.height,
  );
}

export async function extractPageLayout(
  attachmentID: number,
  pageIndex: number,
  profile?: DocumentLayoutProfile,
): Promise<PageLayout> {
  const handle = await getPageHandle(attachmentID, pageIndex);
  let images: BlockRect[] = [];
  let figures: FigureRegionMeta[] = [];
  let zebraGroups: ZebraGroup[] = [];
  let hRules: BlockRect[] = [];
  let formFonts: FormFonts = new Map();
  try {
    const geometry = await collectFigureGeometry(handle);
    images = geometry.images;
    figures = geometry.figures;
    zebraGroups = geometry.zebraGroups;
    hRules = geometry.hRules;
    formFonts = geometry.formFonts;
  } catch (error) {
    logger.debug(
      MODULE,
      `figure geometry unavailable for page ${pageIndex + 1}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const content = await handle.page.getTextContent();
  const visibleItems = content.items.filter((item) => {
    const bounds = formFonts.get(item.fontName);
    if (!bounds) return true;
    const m = handle.util.transform(handle.viewportTransform, item.transform);
    const em = Math.hypot(m[2], m[3]) || item.height;
    return overlapsForm(bounds, m[4], m[5], item.width, em);
  });
  const {
    lines,
    corridors,
    tables,
    activeFigures,
    rowDividerBands,
    contentImages,
  } = buildLines(
    visibleItems,
    handle,
    handle.width,
    handle.height,
    figures,
    images,
    zebraGroups,
    hRules,
    profile,
  );
  const blocks = groupBlocks(
    lines,
    handle.width,
    handle.height,
    corridors,
    tables,
    activeFigures,
    rowDividerBands,
    contentImages,
  );

  logger.debug(
    MODULE,
    `page ${pageIndex + 1}: ${lines.length} line(s) -> ${blocks.length} block(s), ` +
      `${images.length} image(s), ${figures.length} figure region(s)`,
  );
  return {
    width: handle.width,
    height: handle.height,
    blocks,
    images: contentImages,
    tables: tables.map((table) => table.rect),
    gutters: corridors.map((corridor) => ({
      lo: corridor.lo,
      hi: corridor.hi,
      top: corridor.top,
      bottom: corridor.bottom,
    })),
  };
}

interface FigureRegionMeta {
  rect: BlockRect;
  paths: number;
  images: number;
}

function buildLines(
  items: Array<{
    str: string;
    transform: number[];
    width: number;
    height: number;
    fontName: string;
  }>,
  handle: {
    util: { transform: (a: number[], b: number[]) => number[] };
    viewportTransform: number[];
  },
  pageWidth: number,
  pageHeight: number,
  figures: FigureRegionMeta[],
  images: BlockRect[] = [],
  zebraGroups: ZebraGroup[] = [],
  hRules: BlockRect[] = [],
  profile?: DocumentLayoutProfile,
): {
  lines: Line[];
  corridors: Corridor[];
  tables: TableRegion[];
  activeFigures: BlockRect[];
  contentImages: BlockRect[];
  rowDividerBands: ZebraGroup[];
} {
  // Calibrate per-font visual em size for PDFs whose font matrix reports ~2×
  // the actual glyph width (e.g. Founder/CNKI 2000-em CID CJK fonts where 9pt
  // body text arrives with transform scale 17.4pt).
  const fontScaleCorrection = computeFontScaleCorrections(items, handle);

  const rawChars: TextChar[] = [];
  // O(1) spatial hash bucket for deduplicating faux-bold / shadow overprints
  // (identical or case-variant text painted twice within ~2pt).
  const overprintBuckets = new Map<string, TextChar[]>();
  for (const item of items) {
    if (!item.str || !item.str.trim()) {
      continue;
    }
    // Drop Private Use Area decorative rule runs (e.g. Founder U+E6CC rules).
    if (/^\s*([\uE000-\uF8FF])(?:\s*\1){3,}\s*$/.test(item.str)) {
      continue;
    }
    const m = handle.util.transform(handle.viewportTransform, item.transform);
    // Drop vertically rotated text (e.g. 90-degree arXiv margin stamps,
    // rotated plot y-axis titles, vertical watermarks) so it never merges into
    // horizontal body paragraphs at the same y coordinate.
    if (Math.abs(m[1]) > Math.abs(m[0]) * 0.5) {
      continue;
    }
    const rawFontSize = Math.hypot(m[2], m[3]) || item.height || 10;
    const fontScale = fontScaleCorrection.get(item.fontName ?? "") ?? 1;
    const fontSize = rawFontSize * fontScale;
    const x = m[4];
    // The viewport transform already flips pdf.js's y-up user space into y-down
    // page space, so m[5] is the baseline measured from the top. Negating it
    // here flipped the whole page and scattered every block.
    const baseline = m[5];
    const x1 = x + (item.width || 0);
    const normItem = item.str.trim().toLowerCase();
    const bx = Math.round(x / 3);
    const by = Math.round(baseline / 3);
    let isDuplicateOverprint = false;
    for (let dx = -1; dx <= 1 && !isDuplicateOverprint; dx++) {
      for (let dy = -1; dy <= 1 && !isDuplicateOverprint; dy++) {
        const bucket = overprintBuckets.get(`${bx + dx}:${by + dy}`);
        if (!bucket) {
          continue;
        }
        for (const prev of bucket) {
          if (
            Math.abs(prev.baseline - baseline) <= 1.8 &&
            Math.abs(prev.x - x) <= 2.2 &&
            prev.str.trim().toLowerCase() === normItem
          ) {
            isDuplicateOverprint = true;
            break;
          }
        }
      }
    }
    if (isDuplicateOverprint) {
      continue;
    }
    const charObj: TextChar = {
      str: item.str,
      x,
      x1,
      baseline,
      top: baseline - fontSize * 0.85,
      bottom: baseline + fontSize * 0.3,
      fontSize,
      fontName: item.fontName ?? "",
    };
    const key = `${bx}:${by}`;
    const bucket = overprintBuckets.get(key);
    if (bucket) {
      bucket.push(charObj);
    } else {
      overprintBuckets.set(key, [charObj]);
    }
    rawChars.push(charObj);
  }

  // Some scanned papers store each paragraph as a separate raster with OCR
  // over it, and some journals paint a shaded raster panel behind an abstract
  // or notice block. Those rasters are text backgrounds, not illustrations
  // that should exclude translations, displace paragraphs, or repaint English
  // over translated Chinese.
  const textTiles: BlockRect[] = [];
  const prosePanels = new Set<BlockRect>();
  const imageProse = new Map<
    BlockRect,
    ReturnType<typeof countProseInsideRect>
  >();
  for (const image of images) {
    if (image.width < 100 || image.height < 16) continue;
    const prose = countProseInsideRect(rawChars, image);
    imageProse.set(image, prose);
    if (prose.proseRows >= 3 && prose.proseChars >= 110) {
      prosePanels.add(image);
    }
    if (
      images.length >= 3 &&
      image.height >= 24 &&
      prose.proseRows >= 2 &&
      prose.proseChars >= 65 &&
      prose.proseRows * 18 >= image.height * 0.65
    ) {
      textTiles.push(image);
    }
  }
  if (textTiles.length < 3) textTiles.length = 0;
  const contentImages =
    textTiles.length || prosePanels.size
      ? images.filter(
          (image) => !textTiles.includes(image) && !prosePanels.has(image),
        )
      : images;
  // Detect caption rows on assembled horizontal lines (not individual TextItems,
  // because PDFs frequently split "FIGURE" and "2" into separate items or emit
  // letter-spaced "F I G U R E 2") and protect the entire multi-line caption
  // block from being dropped by figure padding or vector bounding boxes.
  const { chars: protectedCaptionChars, boxes: protectedCaptionBoxes } =
    findProtectedCaptionRegions(rawChars, contentImages, pageWidth, pageHeight);

  // Filter figure regions so prose-enclosing vector frames, shaded callout
  // panels, and sparse-path + image unions inflated over body text never wipe
  // out real paragraphs.
  const pageArea = Math.max(1, pageWidth * pageHeight);
  const activeFigures: BlockRect[] = [];
  for (const { rect, paths, images: clusterImages } of figures) {
    const rectArea = Math.max(1, rect.width * rect.height);
    const areaShare = rectArea / pageArea;
    // Thin full-height/full-width decorative margin or border stripes are not
    // content figures.
    if (
      (rect.width < 28 && rect.height > pageHeight * 0.7) ||
      (rect.height < 18 && rect.width > pageWidth * 0.7)
    ) {
      continue;
    }
    // Full-page background / OCR underlay / watermark images must never wipe
    // out the page's text layer when real prose sits over them.
    const isFullPageBackdrop =
      areaShare >= 0.72 ||
      (rect.width >= pageWidth * 0.88 && rect.height >= pageHeight * 0.82);
    if (isFullPageBackdrop) {
      const insideCount = rawChars.reduce(
        (sum, char) =>
          insideRect((char.x + char.x1) / 2, (char.top + char.bottom) / 2, rect)
            ? sum + char.str.trim().length
            : sum,
        0,
      );
      if (insideCount >= 80) {
        logger.debug(
          MODULE,
          `rejected full-page backdrop figure (${(areaShare * 100).toFixed(0)}% area, ${insideCount} chars inside)`,
        );
        continue;
      }
    }

    const imageCoverage = contentImages.reduce((sum, img) => {
      const hit = intersectRects(rect, img);
      return sum + (hit ? hit.width * hit.height : 0);
    }, 0);
    const hasRasterBacking =
      clusterImages > 0 || imageCoverage >= rectArea * 0.25;
    const insideProse = countProseInsideRect(rawChars, rect);
    if (
      textTiles.some(
        (tile) =>
          Math.abs(tile.x - rect.x) <= 2 &&
          Math.abs(tile.y - rect.y) <= 2 &&
          Math.abs(tile.width - rect.width) <= 4 &&
          Math.abs(tile.height - rect.height) <= 4,
      )
    )
      continue;

    if (hasRasterBacking) {
      // When a merged figure cluster encloses substantial multi-line body prose
      // (e.g. a watermark/frame path merged with a small raster figure, or a
      // shaded notice panel rendered as an image), fall back to only the
      // constituent raster images that do not themselves enclose prose.
      if (insideProse.proseRows >= 3 && insideProse.proseChars >= 100) {
        const subImages = contentImages.filter((img) => {
          const hit = intersectRects(rect, img);
          if (!hit || img.width < 30 || img.height < 30) {
            return false;
          }
          const imgShare = (img.width * img.height) / pageArea;
          if (
            imgShare >= 0.72 ||
            (img.width >= pageWidth * 0.88 && img.height >= pageHeight * 0.82)
          ) {
            return false;
          }
          const imgProse =
            imageProse.get(img) ?? countProseInsideRect(rawChars, img);
          return !(imgProse.proseRows >= 3 && imgProse.proseChars >= 110);
        });
        logger.debug(
          MODULE,
          `decomposed prose-enclosing raster figure x ${rect.x.toFixed(0)}-${(
            rect.x + rect.width
          ).toFixed(0)} y ${rect.y.toFixed(0)}-${(rect.y + rect.height).toFixed(
            0,
          )} (${insideProse.proseRows} prose rows, ${insideProse.proseChars} chars) -> ${subImages.length} sub-image(s)`,
        );
        for (const sub of subImages) {
          activeFigures.push(
            trimFigureAroundCaptions(sub, protectedCaptionBoxes),
          );
        }
        continue;
      }
      activeFigures.push(trimFigureAroundCaptions(rect, protectedCaptionBoxes));
      continue;
    }

    // Pure-vector candidate: reject sparse boxes (paths < 24) enclosing >= 2
    // prose rows, and dense vector-framed cover/abstract boxes (paths >= 24)
    // enclosing >= 4 full prose rows (>= 160 chars).
    const rejectSparse =
      paths < 24 && insideProse.proseRows >= 2 && insideProse.proseChars >= 70;
    const rejectDenseFrame =
      paths >= 24 &&
      insideProse.proseRows >= 4 &&
      insideProse.proseChars >= 160;
    if (rejectSparse || rejectDenseFrame) {
      logger.debug(
        MODULE,
        `rejected prose-containing vector figure candidate: x ${rect.x.toFixed(0)}-${(
          rect.x + rect.width
        ).toFixed(0)} y ${rect.y.toFixed(0)}-${(rect.y + rect.height).toFixed(
          0,
        )} (${insideProse.proseRows} prose rows, ${insideProse.proseChars} chars, ${paths} paths)`,
      );
      continue;
    }
    activeFigures.push(trimFigureAroundCaptions(rect, protectedCaptionBoxes));
  }

  const chars: TextChar[] = [];
  let figureChars = 0;
  for (const char of rawChars) {
    if (protectedCaptionChars.has(char)) {
      chars.push(char);
      continue;
    }
    /**
     * Text inside a figure region is part of the graphic - axis labels, diagram
     * box labels, legends. Translating it destroyed the figure, so it is dropped
     * before rows (and therefore gutters and tables) are built: the figure's own
     * text must not be able to fake the page's column structure.
     */
    if (
      activeFigures.some((rect) => {
        const cx = (char.x + char.x1) / 2;
        const cy = (char.top + char.bottom) / 2;
        if (insideRect(cx, cy, rect)) {
          return true;
        }
        // Captions survive every pad zone: they are set at 7pt and up.
        if (char.fontSize >= FIGURE_PAD_MAX_FONT) {
          return false;
        }
        // Sides and top: ticks beside the plot box, panel letters above it.
        if (
          cx >= rect.x - FIGURE_PAD_X &&
          cx <= rect.x + rect.width + FIGURE_PAD_X &&
          cy >= rect.y - FIGURE_PAD_TOP &&
          cy <= rect.y + rect.height
        ) {
          return true;
        }
        // Below: x-axis ticks and titles, centred under the plot.
        return (
          cx >= rect.x - FIGURE_PAD_BELOW_X &&
          cx <= rect.x + rect.width + FIGURE_PAD_BELOW_X &&
          cy > rect.y + rect.height &&
          cy <= rect.y + rect.height + FIGURE_PAD_BOTTOM
        );
      })
    ) {
      figureChars += char.str.length;
      continue;
    }
    chars.push(char);
  }
  if (figureChars) {
    logger.debug(
      MODULE,
      `dropped ${figureChars} char(s) inside ${activeFigures.length} figure region(s)`,
    );
  }
  if (!chars.length) {
    return {
      lines: [],
      corridors: [],
      tables: [],
      activeFigures,
      contentImages,
      rowDividerBands: [],
    };
  }
  // PDF y grows upwards; negating it makes "top" increase downwards, which
  // matches every other coordinate in this code base.
  chars.sort((a, b) => a.top - b.top || a.x - b.x);

  /**
   * 1. Group characters into visual rows, ignoring columns for now.
   *
   * Inline superscripts and subscripts run at a smaller size and often sit a
   * few points off the body baseline. Grouping them with the preceding body
   * character by vertical position alone attached the exponent in `ℝH×W×T`
   * to the neighbouring column, so the formula was split before it could be
   * recognised. Keep body characters and script characters separate, then
   * attach each script to the body row it horizontally belongs to.
   */
  const bodyFontSize = dominantFontSize(chars);
  // Standard academic/LaTeX subscripts and superscripts (\scriptstyle) sit at
  // 0.70–0.79 of body font size (e.g. 6.8pt on 9pt Nature/Springer pages).
  // Grouping them as scriptChars keeps them attached to their parent body or
  // equation baseline instead of spawning stray subscript rows that split
  // paragraphs or leak out of display equations. Footnotes and captions at
  // 7–8pt sit on their own baselines (gap > 0.75 * fontSize) and fall cleanly
  // into `unmatchedScripts` to form their own normal rows.
  const bodyChars = chars.filter(
    (char) => char.fontSize >= bodyFontSize * FRAGMENT_FONT_SHARE,
  );
  const scriptChars = chars.filter(
    (char) => char.fontSize < bodyFontSize * FRAGMENT_FONT_SHARE,
  );
  // Pull leading multi-line drop caps (single uppercase letter >= 1.6x body
  // font size) and non-ASCII extensible math delimiters (LaTeX cmex tall
  // brackets / norm bars / accents whose PDF baselines sit 7-9pt above the
  // formula line) out before baseline clustering so neither kidnaps adjacent
  // rows or spawns overlapping delimiter-only formula blocks. Ordinary ASCII
  // `()[]{}|` stay in `regularBodyChars` so inline prose parentheses never
  // jump across adjacent lines.
  const EXTENSIBLE_MATH_DELIM =
    /^[\s‖∣⌈⌉⌊⌋⟨⟩⌜⌝⌞⌟⎛⎜⎝⎞⎟⎠⎡⎢⎣⎤⎥⎦⎧⎨⎩⎪⎫⎬⎭ˇ˜¯¸˙ˆ¨]+$/;
  const isExtensibleMathDelim = (str: string): boolean => {
    if (EXTENSIBLE_MATH_DELIM.test(str)) {
      return true;
    }
    if (!str.length) {
      return false;
    }
    for (let k = 0; k < str.length; k++) {
      const code = str.charCodeAt(k);
      if (
        !(code >= 0x10 && code <= 0x15) &&
        !EXTENSIBLE_MATH_DELIM.test(str[k])
      ) {
        return false;
      }
    }
    return true;
  };
  const dropCapChars: TextChar[] = [];
  const delimiterChars: TextChar[] = [];
  const regularBodyChars: TextChar[] = [];
  for (const char of bodyChars) {
    if (
      char.fontSize >= bodyFontSize * 1.6 &&
      /^[A-Z]$/.test(char.str.trim())
    ) {
      dropCapChars.push(char);
    } else if (isExtensibleMathDelim(char.str)) {
      delimiterChars.push(char);
    } else {
      regularBodyChars.push(char);
    }
  }
  // Group regular body characters by printed baseline rather than `top` so
  // mixed-size lines (IEEE small-caps headings like "IV. RELATED WORK",
  // accented author names, and OCR word-size jitter) stay on one row without
  // swallowing offset-baseline lines from the neighbouring column.
  regularBodyChars.sort((a, b) => a.baseline - b.baseline || a.x - b.x);
  const rows: TextChar[][] = [];
  for (const char of regularBodyChars) {
    const row = rows[rows.length - 1];
    if (row) {
      const refBaseline = row[0].baseline;
      const refFont = Math.min(row[0].fontSize, char.fontSize);
      if (
        Math.abs(char.baseline - refBaseline) <= Math.max(2.5, refFont * 0.4)
      ) {
        row.push(char);
        continue;
      }
    }
    rows.push([char]);
  }
  for (const cap of dropCapChars) {
    let targetRow: TextChar[] | null = null;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      const rowTop = Math.min(...row.map((c) => c.top));
      const rowLeft = Math.min(...row.map((c) => c.x));
      const topGap = Math.abs(cap.top - rowTop);
      const horizGap = rowLeft - cap.x1;
      if (topGap <= 6 && horizGap >= -4 && horizGap <= cap.fontSize * 1.2) {
        const score = topGap * 4 + Math.max(0, horizGap);
        if (score < bestScore) {
          bestScore = score;
          targetRow = row;
        }
      }
    }
    if (targetRow) {
      targetRow.push(cap);
    } else {
      rows.push([cap]);
    }
  }
  const unmatchedScripts: TextChar[] = [];
  for (const delim of delimiterChars) {
    const center = (delim.x + delim.x1) / 2;
    let bestRow: TextChar[] | null = null;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      const rowFont = row[0].fontSize;
      const baselineGap = Math.abs(delim.baseline - row[0].baseline);
      if (baselineGap > Math.max(delim.fontSize, rowFont) * 1.15) {
        continue;
      }
      const left = Math.min(...row.map((c) => c.x));
      const right = Math.max(...row.map((c) => c.x1));
      const horizontalGap =
        center < left ? left - center : center > right ? center - right : 0;
      if (horizontalGap > 18) {
        continue;
      }
      const score = horizontalGap * 10 + baselineGap;
      if (score < bestScore) {
        bestScore = score;
        bestRow = row;
      }
    }
    if (bestRow) {
      bestRow.push(delim);
    } else {
      unmatchedScripts.push(delim);
    }
  }
  for (const script of scriptChars) {
    const center = (script.x + script.x1) / 2;
    let bestRow: TextChar[] | null = null;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      const baselineGap = Math.abs(script.baseline - row[0].baseline);
      if (baselineGap > Math.max(script.fontSize, row[0].fontSize) * 0.75) {
        continue;
      }
      const left = Math.min(...row.map((char) => char.x));
      const right = Math.max(...row.map((char) => char.x1));
      const horizontalGap =
        center < left ? left - center : center > right ? center - right : 0;
      const score = horizontalGap * 10 + baselineGap;
      if (score < bestScore) {
        bestScore = score;
        bestRow = row;
      }
    }
    if (bestRow) {
      bestRow.push(script);
    } else {
      unmatchedScripts.push(script);
    }
  }
  // Cluster unmatched small-type rows (captions, footnotes, IEEE small-caps
  // table titles) by printed baseline so mixed-size small caps ("A" at 8.0pt
  // + "VERAGE" at 6.4pt on the same baseline) stay on one row instead of
  // splitting into overlapping fragments, while keeping offset-baseline rows
  // in adjacent columns (2.9pt apart) separate.
  unmatchedScripts.sort((a, b) => a.baseline - b.baseline || a.x - b.x);
  const scriptRows: TextChar[][] = [];
  for (const char of unmatchedScripts) {
    const row = scriptRows[scriptRows.length - 1];
    if (row) {
      const refFont = Math.min(row[0].fontSize, char.fontSize);
      if (
        Math.abs(char.baseline - row[0].baseline) <=
        Math.max(1.8, refFont * 0.3)
      ) {
        row.push(char);
        continue;
      }
    }
    scriptRows.push([char]);
  }
  rows.push(...scriptRows);
  rows.sort(
    (a, b) =>
      Math.min(...a.map((char) => char.top)) -
      Math.min(...b.map((char) => char.top)),
  );
  // Attach detached floating super/subscript rows (author affiliation markers
  // like "a a,* b c d d,*" on 10.6pt author lines of an 8pt paper, chemical
  // subscripts like "2 3 2 3", pure-delimiter rows like cmex10 "( ) ( )"
  // shifted 8pt above inline math, and inline math exponents like "T T" / "ih")
  // back onto their vertically overlapping host row so they never form
  // overlapping sibling blocks.
  for (let i = rows.length - 1; i >= 0; i--) {
    const subRow = rows[i];
    if (!subRow.length) {
      continue;
    }
    const subText = [...subRow]
      .sort((a, b) => a.x - b.x)
      .map((c) => c.str)
      .join(" ")
      .replace(/\s+/gu, " ")
      .trim();
    const subCompact = subText.replace(/\s+/gu, "");
    if (!subCompact) {
      continue;
    }
    const subTokens = subText.split(/\s+/).filter(Boolean);
    const isPureDelimRow = /^[\s()[\]{}|‖∣⌈⌉⌊⌋⟨⟩]+$/.test(subCompact);
    const isNumericSub = /^[0-9+\-\u2212]+$/.test(subCompact);
    const isAffiliationSup =
      subTokens.length >= 1 &&
      subTokens.every(
        (t) =>
          t.length <= 10 &&
          /^[a-z0-9,.*†‡§¶∗#\-+]+$/i.test(t) &&
          !/^[A-Za-z]{4,}$/.test(t),
      );
    if (
      !isPureDelimRow &&
      !isNumericSub &&
      !isAffiliationSup &&
      hasNaturalLanguageClause(subText)
    ) {
      continue;
    }
    const isShortScript =
      subCompact.length <= 24 && !SENTENCE_END.test(subText);
    if (
      !isPureDelimRow &&
      !isNumericSub &&
      !isAffiliationSup &&
      !isShortScript
    ) {
      continue;
    }
    const subFont = dominantFontSize(subRow);
    const subLeft = Math.min(...subRow.map((c) => c.x));
    const subRight = Math.max(...subRow.map((c) => c.x1));
    const subTop = Math.min(...subRow.map((c) => c.top));
    const subBottom = Math.max(...subRow.map((c) => c.bottom));
    const subBaseline = subRow[0].baseline;
    let parentIdx = -1;
    let bestGap = Number.POSITIVE_INFINITY;
    for (let j = 0; j < rows.length; j++) {
      if (j === i) {
        continue;
      }
      const cand = rows[j];
      if (!cand.length) {
        continue;
      }
      const candFont = dominantFontSize(cand);
      if (!isPureDelimRow && subFont > candFont * 0.88) {
        continue;
      }
      const gap = Math.abs(subBaseline - cand[0].baseline);
      const maxGap = isPureDelimRow
        ? Math.max(candFont * 1.1, 10)
        : Math.max(candFont * 0.78, 4.8);
      if (gap > maxGap) {
        continue;
      }
      const candTop = Math.min(...cand.map((c) => c.top));
      const candBottom = Math.max(...cand.map((c) => c.bottom));
      if (
        !isPureDelimRow &&
        (subBottom < candTop - 2 || subTop > candBottom + 2)
      ) {
        continue;
      }
      const candLeft = Math.min(...cand.map((c) => c.x));
      const candRight = Math.max(...cand.map((c) => c.x1));
      if (subLeft < candLeft - 8 || subRight > candRight + 24) {
        continue;
      }
      if (!isPureDelimRow && !isNumericSub && !isAffiliationSup) {
        const candCompactLen = cand.reduce(
          (sum, c) => sum + c.str.replace(/\s+/gu, "").length,
          0,
        );
        if (subCompact.length > candCompactLen * 0.65) {
          continue;
        }
      }
      if (gap < bestGap) {
        bestGap = gap;
        parentIdx = j;
      }
    }
    if (parentIdx >= 0) {
      rows[parentIdx].push(...subRow);
      rows.splice(i, 1);
    }
  }

  /**
   * 2. Find the page's gutters, then split every row at the one it crosses.
   *
   *    Deciding row by row with a fixed threshold was not reliable: a row whose
   *    text happened to reach into the gutter was left unsplit, which produced a
   *    block spanning both columns, and its translation was then drawn across
   *    the neighbouring column.
   *
   *    Gutters are estimated from the whole page instead, but a page may have
   *    more than one: the cover's "article info"/"abstract" panels use a gutter
   *    at ~30% of the page width while the body below them uses ~50%. Each row is
   *    split at whichever detected corridor its own white space covers.
   */
  const allGutters = detectGutters(rows, pageWidth);
  /**
   * Detect multi-column tables from:
   *  1. 3+ gutter grids (classic multi-column tables);
   *  2. 2-gutter (3-column) tables backed by horizontal rules or compact cells;
   *  3. Zebra-striped shaded-row bands that contain internal column gaps
   *     (e.g. 2- or 3-column journal tables like Wiley Table 1).
   * Single-column zebra-striped lists (e.g. pros/cons Table 2) are kept as
   * `rowDividerBands` so each shaded/unshaded row translates cleanly in place
   * instead of collapsing into one solid paragraph.
   */
  const { zebraTables, rowDividerBands } = classifyZebraGroups(
    rows,
    zebraGroups,
    allGutters,
    activeFigures,
  );
  const gridTables = detectTables(
    rows,
    allGutters,
    activeFigures,
    hRules,
    pageWidth,
    profile?.twoColumnGutter ?? null,
  );
  const boundedTables = refineRuledTables(
    dedupeTableCandidates([...gridTables, ...zebraTables]),
    rows,
    hRules,
    activeFigures,
  );
  const tables = mergeTableContinuations(boundedTables, rows);
  const tableGutters = new Set(tables.flatMap((table) => table.gutters));
  // Also drop corridors whose vertical span is substantially covered by
  // detected tables (e.g. shared column edges across stacked survey tables)
  // while leaving any long two-column body gutter intact.
  const isCoveredByTables = (g: Corridor): boolean => {
    if (!tables.length) return false;
    const span = Math.max(1, g.bottom - g.top);
    let covered = 0;
    for (const t of tables) {
      const r = t.region.rect;
      if (g.hi < r.x - 4 || g.lo > r.x + r.width + 4) continue;
      const ov =
        Math.min(g.bottom, r.y + r.height + 20) - Math.max(g.top, r.y - 20);
      if (ov > 0) covered += ov;
    }
    return covered / span >= 0.65 && span - covered < 90;
  };
  // Drop phantom corridors formed solely by internal whitespace inside display
  // equations or single-sided figure labels on single-column pages (e.g.
  // AISTATS math appendices or piecewise equation numbers). Real text columns
  // and cover sidebars carry non-formula text on both sides of the gutter.
  const isProseSide = (sideChars: TextChar[]): boolean => {
    if (!sideChars.length) return false;
    const text = makeLine(sideChars).text.normalize("NFKC").trim();
    if (!text) return false;
    if (/^(?:\(|ð)?[A-Za-z]?\d+(?:[.-]\d+)?[a-z]?(?:\)|Þ)?$/.test(text)) {
      return false;
    }
    const cjkCount = (text.match(/[\u3400-\u9fff]/g) ?? []).length;
    const letterCount = (text.match(/[A-Za-z]/g) ?? []).length;
    const alphaTokens = (text.match(/[A-Za-z]{2,}/g) ?? []).length;
    // Reject tiny single-token matrix/equation symbols like "Ixz", "Iyz", "Iz".
    if (cjkCount < 2 && letterCount < 4 && alphaTokens < 2) return false;
    if (
      looksLikeSymbolOnlyEquation(text) ||
      looksLikeNumberedEquation(text) ||
      looksLikeMultiAssignment(text)
    ) {
      return false;
    }
    if (
      looksLikeFormula(text) &&
      !looksLikeProseLine(text) &&
      !hasNaturalLanguageClause(text)
    ) {
      return false;
    }
    return true;
  };
  const hasTwoSidedProseSupport = (g: Corridor): boolean => {
    const docG = profile?.twoColumnGutter;
    const matchesDocTwoCol =
      !!docG &&
      Math.abs(g.lo - docG.lo) <= 18 &&
      Math.abs(g.hi - docG.hi) <= 18;
    // Bound a nested corridor's left/right prose counts to its own adjacent
    // strips (stopping at any stronger corridor on either side) so the right
    // column of a two-column page cannot falsely vote for a phantom split
    // sitting inside the left column (e.g. beside an inset figure caption).
    let leftMinX = Number.NEGATIVE_INFINITY;
    let rightMaxX = Number.POSITIVE_INFINITY;
    for (const other of allGutters) {
      if (other === g || tableGutters.has(other) || isCoveredByTables(other)) {
        continue;
      }
      if (other.rows < Math.max(g.rows, 8)) continue;
      const ovY = Math.min(g.bottom, other.bottom) - Math.max(g.top, other.top);
      if (ovY < 40) continue;
      if (other.lo > g.hi + 20 && other.lo < rightMaxX) {
        rightMaxX = other.lo + 4;
      }
      if (other.hi < g.lo - 20 && other.hi > leftMinX) {
        leftMinX = other.hi - 4;
      }
    }
    let leftProse = 0;
    let rightProse = 0;
    let uncutFullProse = 0;
    for (const row of rows) {
      if (!row.length) continue;
      const rTop = Math.min(...row.map((c) => c.top));
      const rBot = Math.max(...row.map((c) => c.bottom));
      const rMid = (rTop + rBot) / 2;
      if (rMid < g.top || rMid > g.bottom) continue;
      // Exclude rows already inside a detected table from voting for a prose gutter.
      if (
        tables.some(
          (t) =>
            rMid >= t.region.rect.y - 2 &&
            rMid <= t.region.rect.y + t.region.rect.height + 2,
        )
      ) {
        continue;
      }
      const sorted = [...row]
        .filter((c) => c.x1 >= leftMinX && c.x <= rightMaxX)
        .sort((a, b) => a.x - b.x);
      if (!sorted.length) continue;
      const rLeft = sorted[0].x;
      const rRight = sorted[sorted.length - 1].x1;
      if (rRight <= g.hi + 6) {
        if (isProseSide(sorted)) leftProse++;
      } else if (rLeft >= g.lo - 6) {
        if (isProseSide(sorted)) rightProse++;
      } else {
        const splitIdx = splitIndexAt(sorted, g);
        if (splitIdx > 0) {
          if (isProseSide(sorted.slice(0, splitIdx))) leftProse++;
          if (isProseSide(sorted.slice(splitIdx))) rightProse++;
        } else if (
          rLeft < g.lo - MIN_COLUMN_TEXT &&
          rRight > g.hi + MIN_COLUMN_TEXT &&
          isProseSide(sorted)
        ) {
          uncutFullProse++;
        }
      }
    }
    if (
      matchesDocTwoCol &&
      uncutFullProse === 0 &&
      leftProse + rightProse >= 2
    ) {
      return true;
    }
    if (
      uncutFullProse >= 2 &&
      uncutFullProse * 2 >= Math.min(leftProse, rightProse)
    ) {
      return false;
    }
    return leftProse >= 2 && rightProse >= 2;
  };
  // Narrow gutters can be legitimate within a grid. Require persistent
  // whitespace before using them to split ordinary paragraphs.
  const proseGutters = allGutters
    .filter((g) => !tableGutters.has(g) && !isCoveredByTables(g))
    .map((g) => trimIsolatedHeaderGap(rows, g))
    .filter(
      (g) =>
        (g.bottom - g.top < 90 ||
          (g.hi - g.lo >= 12 &&
            g.hi - g.lo < pageWidth * 0.1 &&
            Math.abs((g.hi + g.lo) / 2 - pageWidth / 2) < pageWidth * 0.1) ||
          hasClearGutter(rows, g)) &&
        hasTwoSidedProseSupport(g),
    );
  let corridors = extendOffsetBaselineCorridors(
    rows,
    removeWeakNestedGutters(proseGutters, pageWidth),
    pageWidth,
    tables.map((t) => t.region.rect),
  );
  // If the document is consistently two-column and this page has a band of
  // rows cleanly split by the document-wide center gutter (without prose
  // running across it), reinforce that gutter so sparse/figure-heavy pages
  // keep clean two-column alignment.
  if (profile?.twoColumnGutter && rows.length >= 6) {
    const docG = profile.twoColumnGutter;
    const hasCenter = corridors.some(
      (c) => Math.abs(c.lo - docG.lo) <= 18 && Math.abs(c.hi - docG.hi) <= 18,
    );
    if (!hasCenter) {
      const top = Math.min(...rows.map((r) => r[0].top));
      const bottom = Math.max(...rows.map((r) => r[0].bottom));
      const agreement = corridorAgreement(rows, top, bottom, docG.lo, docG.hi);
      if (
        agreement.band >= 6 &&
        agreement.agree >= 5 &&
        agreement.agree / agreement.band >= 0.78 &&
        hasClearGutter(rows, { ...docG, top, bottom })
      ) {
        corridors = [
          ...corridors,
          {
            lo: docG.lo,
            hi: docG.hi,
            rows: agreement.agree,
            top,
            bottom,
          },
        ];
      }
    }
  }
  if (corridors.length) {
    logger.debug(
      MODULE,
      `gutters: ${corridors
        .map(
          (c) =>
            `${c.lo.toFixed(1)}-${c.hi.toFixed(1)} (y ${c.top.toFixed(0)}-${c.bottom.toFixed(
              0,
            )}, ${c.rows} rows)`,
        )
        .join(", ")}`,
    );
  }
  if (tables.length) {
    logger.debug(
      MODULE,
      `tables: ${tables
        .map(
          (table) =>
            `x ${table.region.rect.x.toFixed(0)}-${(
              table.region.rect.x + table.region.rect.width
            ).toFixed(0)} y ${table.region.rect.y.toFixed(0)}-${(
              table.region.rect.y + table.region.rect.height
            ).toFixed(0)} (${table.gutters.length} columns, ${
              table.region.rowTops.length
            } rows)`,
        )
        .join(", ")}`,
    );
  }
  const lines: Line[] = [];
  for (const row of rows) {
    const cleanedRow = stripGutterEquationLabels(row, corridors);
    cleanedRow.sort((a, b) => a.x - b.x);
    const cutSet = new Set<number>();
    for (const corridor of corridors) {
      const index = splitIndexAt(cleanedRow, corridor);
      if (index > 0) {
        cutSet.add(index);
      }
    }
    // Split left-margin journal badges ("OPEN", "OPEN ACCESS", "ARTICLE",
    // "REVIEW", "LETTER", etc.) from an adjacent larger title on the same row
    // so the badge stays independent in its margin instead of merging into the
    // title text.
    if (cleanedRow.length >= 2) {
      const MARGIN_BADGE =
        /^(?:OPEN(?:\s+ACCESS)?|ARTICLE|LETTER|REVIEW|RESEARCH|COMMUNICATION|BRIEF\s+COMMUNICATION|PERSPECTIVE|REPORT|EDITORIAL)$/i;
      let prefixText = "";
      for (let idx = 0; idx < Math.min(4, cleanedRow.length - 1); idx++) {
        prefixText =
          (prefixText ? `${prefixText} ` : "") + cleanedRow[idx].str.trim();
        const nextChar = cleanedRow[idx + 1];
        const gap = nextChar.x - cleanedRow[idx].x1;
        if (
          gap >= 10 &&
          MARGIN_BADGE.test(prefixText.trim()) &&
          (nextChar.fontSize >= cleanedRow[idx].fontSize * 1.15 ||
            nextChar.fontName !== cleanedRow[idx].fontName)
        ) {
          cutSet.add(idx + 1);
          break;
        }
      }
    }
    // Split side-by-side margin captions or prose that share a baseline with a
    // narrower table (e.g. a sidebar table caption next to a 3-column table).
    const rowTop = Math.min(...cleanedRow.map((char) => char.top));
    const rowBottom = Math.max(...cleanedRow.map((char) => char.bottom));
    for (const table of tables) {
      const rect = table.region.rect;
      if (rowBottom < rect.y - 2 || rowTop > rect.y + rect.height + 2) {
        continue;
      }
      const tableRight = rect.x + rect.width;
      for (let idx = 1; idx < cleanedRow.length; idx++) {
        const prev = cleanedRow[idx - 1];
        const curr = cleanedRow[idx];
        const gap = curr.x - prev.x1;
        const minGap = Math.max(
          8,
          Math.max(prev.fontSize, curr.fontSize) * 1.1,
        );
        if (gap < minGap) {
          continue;
        }
        const crossesRight =
          prev.x1 <= tableRight + 4 && curr.x >= tableRight - 2;
        const crossesLeft = prev.x1 <= rect.x + 2 && curr.x >= rect.x - 4;
        if (crossesRight || crossesLeft) {
          cutSet.add(idx);
        }
      }
    }
    for (let i = 1; i < cleanedRow.length; i++) {
      const left = cleanedRow[i - 1];
      const right = cleanedRow[i];
      if (right.x - left.x1 < Math.max(20, left.fontSize * 3)) continue;
      if (
        protectedCaptionChars.has(left) !== protectedCaptionChars.has(right) &&
        activeFigures.some((fig) => {
          const label = protectedCaptionChars.has(right) ? right : left;
          const aboveLabel = rowTop - (fig.y + fig.height);
          if (
            aboveLabel >= -4 &&
            aboveLabel <= 25 &&
            label.x >= fig.x - 4 &&
            label.x1 <= fig.x + fig.width + 4
          )
            return true;
          return (
            fig.x >= left.x1 - 4 &&
            fig.x + fig.width <= right.x + 8 &&
            fig.y <= rowBottom + 4 &&
            fig.y + fig.height >= rowTop - 4
          );
        })
      )
        cutSet.add(i);
    }
    // Split text lying on opposite sides of an inset content raster image on
    // the same baseline so side labels never bridge across the graphic.
    for (const img of contentImages) {
      if (rowBottom < img.y - 2 || rowTop > img.y + img.height + 2) {
        continue;
      }
      const imgRight = img.x + img.width;
      for (let idx = 1; idx < cleanedRow.length; idx++) {
        const prev = cleanedRow[idx - 1];
        const curr = cleanedRow[idx];
        const gap = curr.x - prev.x1;
        if (
          gap >= Math.max(16, Math.max(prev.fontSize, curr.fontSize) * 1.8) &&
          prev.x1 <= img.x + 8 &&
          curr.x >= imgRight - 8
        ) {
          cutSet.add(idx);
        }
      }
    }
    const cuts = [...cutSet].sort((a, b) => a - b);
    let start = 0;
    for (const cut of cuts) {
      if (cut > start) {
        lines.push(makeLine(cleanedRow.slice(start, cut)));
        start = cut;
      }
    }
    if (start < cleanedRow.length) {
      lines.push(makeLine(cleanedRow.slice(start)));
    }
  }
  const filteredLines = filterRunningHeaders(lines, pageHeight, profile);
  return {
    lines: filteredLines.sort((a, b) => a.top - b.top),
    corridors,
    tables: tables.map((table) => table.region),
    activeFigures,
    contentImages,
    rowDividerBands,
  };
}

/**
 * Finds all characters belonging to multi-line `FIGURE N` / `TABLE N` captions
 * on assembled horizontal rows so figure bounding-box filtering never drops a
 * caption whose prefix was split into separate PDF text items (e.g. "FIGURE" + "2").
 */
export function findProtectedCaptionChars(allChars: TextChar[]): Set<TextChar> {
  return findProtectedCaptionRegions(allChars).chars;
}

/**
 * Trims a vector/figure bounding box when its bottom or top extends over a
 * confirmed caption block (common when a journal wraps figure + caption in one
 * decorative frame or clip path).
 */
function trimFigureAroundCaptions(
  rect: BlockRect,
  captionBoxes: readonly BlockRect[],
): BlockRect {
  let trimmed = rect;
  for (const cap of captionBoxes) {
    const overlapX =
      Math.min(trimmed.x + trimmed.width, cap.x + cap.width) -
      Math.max(trimmed.x, cap.x);
    if (overlapX < Math.min(trimmed.width, cap.width) * 0.4) {
      continue;
    }
    const rectBottom = trimmed.y + trimmed.height;
    const capBottom = cap.y + cap.height;
    // Caption sits inside the bottom portion of the figure box: clip bottom above it.
    if (cap.y > trimmed.y + 24 && cap.y < rectBottom) {
      trimmed = {
        ...trimmed,
        height: Math.max(20, cap.y - 2 - trimmed.y),
      };
    } else if (capBottom > trimmed.y && capBottom < rectBottom - 24) {
      // Caption sits inside the top portion of the figure box: clip top below it.
      const nextTop = capBottom + 2;
      trimmed = {
        ...trimmed,
        y: nextTop,
        height: Math.max(20, rectBottom - nextTop),
      };
    }
  }
  return trimmed;
}

function findProtectedCaptionRegions(
  allChars: TextChar[],
  images: readonly BlockRect[] = [],
  pageWidth = 0,
  pageHeight = 0,
): {
  chars: Set<TextChar>;
  boxes: BlockRect[];
} {
  const protectedChars = new Set<TextChar>();
  const boxes: BlockRect[] = [];
  if (!allChars.length) {
    return { chars: protectedChars, boxes };
  }
  const pageArea = Math.max(1, pageWidth * pageHeight);
  const contentImages = images.filter((img) => {
    if (img.width <= 36 || img.height <= 36) {
      return false;
    }
    if (pageWidth > 0 && pageHeight > 0) {
      const share = (img.width * img.height) / pageArea;
      if (
        share >= 0.72 ||
        (img.width >= pageWidth * 0.88 && img.height >= pageHeight * 0.82)
      ) {
        return false;
      }
    }
    return true;
  });
  const charInContentImage = (c: TextChar): BlockRect | undefined => {
    const cx = (c.x + c.x1) / 2;
    const cy = (c.top + c.bottom) / 2;
    return contentImages.find((img) => insideRect(cx, cy, img));
  };

  const sorted = [...allChars].sort((a, b) => a.top - b.top || a.x - b.x);
  const rows: TextChar[][] = [];
  for (const char of sorted) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(char.top - row[0].top) <= row[0].fontSize * 0.55) {
      row.push(char);
    } else {
      rows.push([char]);
    }
  }
  // Split each horizontal row into contiguous segments at wide horizontal gaps
  // or raster-image boundaries so side captions (e.g. Springer book margins
  // beside a figure) never absorb labels printed inside the adjacent figure.
  const segments: Array<{
    chars: TextChar[];
    text: string;
    top: number;
    bottom: number;
    left: number;
    right: number;
    fontSize: number;
    insideImageRatio: number;
  }> = [];
  for (const row of rows) {
    const ordered = [...row].sort((a, b) => a.x - b.x);
    const parts: TextChar[][] = [[ordered[0]]];
    for (let k = 1; k < ordered.length; k++) {
      const prev = ordered[k - 1];
      const curr = ordered[k];
      const gap = curr.x - prev.x1;
      const fs = Math.max(prev.fontSize, curr.fontSize);
      const prevImg = charInContentImage(prev);
      const currImg = charInContentImage(curr);
      const crossesImageEdge = prevImg !== currImg && gap > 2.5;
      if (gap > Math.max(16, fs * 2.0) || crossesImageEdge) {
        parts.push([curr]);
      } else {
        parts[parts.length - 1].push(curr);
      }
    }
    for (const part of parts) {
      let text = "";
      let prevEnd: number | null = null;
      let inImgCount = 0;
      for (const c of part) {
        if (charInContentImage(c)) {
          inImgCount++;
        }
        if (
          prevEnd !== null &&
          c.x - prevEnd > c.fontSize * 0.2 &&
          !text.endsWith(" ")
        ) {
          text += " ";
        }
        text += c.str;
        prevEnd = c.x1;
      }
      segments.push({
        chars: part,
        text: normalizeSpacedLabel(text),
        top: Math.min(...part.map((c) => c.top)),
        bottom: Math.max(...part.map((c) => c.bottom)),
        left: part[0].x,
        right: Math.max(...part.map((c) => c.x1)),
        fontSize: dominantFontSize(part),
        insideImageRatio: inImgCount / Math.max(1, part.length),
      });
    }
  }

  for (let i = 0; i < segments.length; i++) {
    const start = segments[i];
    if (
      start.insideImageRatio >= 0.5 ||
      !FIGURE_CAPTION_START.test(start.text)
    ) {
      continue;
    }
    // Check if an image sits immediately to the right of a side caption.
    const sideImage = contentImages.find(
      (img) =>
        img.x >= start.right - 6 &&
        img.y <= start.bottom + 12 &&
        img.y + img.height >= start.top - 12,
    );
    const members = [start];
    for (const c of start.chars) {
      protectedChars.add(c);
    }
    let prevBottom = start.bottom;
    for (let j = i + 1; j < segments.length; j++) {
      const next = segments[j];
      if (next.insideImageRatio >= 0.5) {
        continue;
      }
      if (sideImage && next.right > sideImage.x + 8) {
        continue;
      }
      const gap = next.top - prevBottom;
      if (gap > Math.max(8, start.fontSize * 1.15)) {
        if (next.top - prevBottom > Math.max(24, start.fontSize * 2.5)) {
          break;
        }
        continue;
      }
      if (gap < -start.fontSize * 0.4) {
        continue;
      }
      if (
        Math.abs(next.fontSize - start.fontSize) <= 1.2 &&
        Math.abs(next.left - start.left) <= Math.max(24, start.fontSize * 3)
      ) {
        members.push(next);
        for (const c of next.chars) {
          protectedChars.add(c);
        }
        prevBottom = Math.max(prevBottom, next.bottom);
      }
    }
    // A side caption sits beside the first row of diagram labels. Cropping
    // the top of the diagram to save it would expose all those labels. Its
    // own characters are already protected individually.
    if (sideImage) continue;
    const x = Math.min(...members.map((m) => m.left));
    const y = Math.min(...members.map((m) => m.top));
    const x1 = Math.max(...members.map((m) => m.right));
    const y1 = Math.max(...members.map((m) => m.bottom));
    boxes.push({
      x,
      y,
      width: Math.max(1, x1 - x),
      height: Math.max(1, y1 - y),
    });
  }
  return { chars: protectedChars, boxes };
}

/**
 * Calibrates per-font visual em-size scale factors for PDFs whose font matrix
 * inflates `fontSize` far beyond rendered glyph widths (common in Founder/CNKI
 * 2000-em CID CJK fonts where 9pt text reports `17.4pt`).
 */
export function computeFontScaleCorrections(
  items: ReadonlyArray<{
    str: string;
    transform: number[];
    width: number;
    height: number;
    fontName: string;
  }>,
  handle: {
    util: { transform: (a: number[], b: number[]) => number[] };
    viewportTransform: number[];
  },
): Map<string, number> {
  const ratiosByFont = new Map<string, number[]>();
  for (const item of items) {
    if (!item.str || !item.fontName || !(item.width > 0)) {
      continue;
    }
    const compact = item.str.replace(/\s+/g, "");
    if (!compact) {
      continue;
    }
    const cjkCount = (compact.match(/[\u3400-\u9fff]/g) ?? []).length;
    const fwCount = (compact.match(/[\uFF01-\uFF5E\u3000-\u303F]/g) ?? [])
      .length;
    const otherCount = compact.length - cjkCount - fwCount;
    if (cjkCount + fwCount < 2 && !(fwCount === 1 && otherCount === 0)) {
      continue;
    }
    const m = handle.util.transform(handle.viewportTransform, item.transform);
    if (Math.abs(m[1]) > Math.abs(m[0]) * 0.5) {
      continue;
    }
    const rawFs = Math.hypot(m[2], m[3]) || item.height || 0;
    if (rawFs < 8) {
      continue;
    }
    const expectedEms = cjkCount + fwCount + otherCount * 0.52;
    if (expectedEms <= 0) {
      continue;
    }
    const visualEm = item.width / expectedEms;
    if (visualEm < 4.5) {
      continue;
    }
    const ratio = visualEm / rawFs;
    const bucket = ratiosByFont.get(item.fontName);
    if (bucket) {
      bucket.push(ratio);
    } else {
      ratiosByFont.set(item.fontName, [ratio]);
    }
  }
  const corrections = new Map<string, number>();
  for (const [fontName, ratios] of ratiosByFont) {
    if (ratios.length < 2) {
      continue;
    }
    const sorted = [...ratios].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    if (median >= 0.35 && median <= 0.72) {
      corrections.set(fontName, median);
    }
  }
  return corrections;
}

/**
 * Counts natural-language prose rows and characters lying inside `rect` (both
 * Latin and CJK), used to reject vector frames or inflated figure boxes that
 * enclose real body paragraphs.
 */
function countProseInsideRect(
  allChars: readonly TextChar[],
  rect: BlockRect,
): { proseRows: number; proseChars: number } {
  const inside = allChars.filter((char) =>
    insideRect((char.x + char.x1) / 2, (char.top + char.bottom) / 2, rect),
  );
  if (inside.length < 4) {
    return { proseRows: 0, proseChars: 0 };
  }
  const insideRows: TextChar[][] = [];
  for (const char of [...inside].sort((a, b) => a.top - b.top || a.x - b.x)) {
    const row = insideRows[insideRows.length - 1];
    if (row && Math.abs(char.top - row[0].top) <= row[0].fontSize * 0.5) {
      row.push(char);
    } else {
      insideRows.push([char]);
    }
  }
  let proseRows = 0;
  let proseChars = 0;
  for (const row of insideRows) {
    // Do not count the combined labels of several side-by-side plots as
    // a continuous sentence. A prose run has ordinary word spacing.
    const sorted = row.sort((a, b) => a.x - b.x);
    let longest = "";
    let run = "";
    for (let i = 0; i < sorted.length; i++) {
      const c = sorted[i];
      if (i && c.x - sorted[i - 1].x1 > c.fontSize * 1.6) run = "";
      run += (run ? " " : "") + c.str.trim();
      if (run.length > longest.length) longest = run;
    }
    const cjkCount = (longest.match(/[\u3400-\u9fff]/g) ?? []).length;
    if (
      cjkCount >= 12 ||
      (longest.length >= 28 &&
        looksLikeProseLine(longest) &&
        (hasNaturalLanguageClause(longest) || longest.length >= 50))
    ) {
      proseRows++;
      proseChars += longest.length;
    }
  }
  return { proseRows, proseChars };
}

/**
 * Drops isolated journal running headers and standalone page numbers at the
 * extreme top/bottom margin so they stay untouched on the source canvas
 * instead of being translated (or mangled by header font ligatures).
 */
export function filterRunningHeaders(
  lines: Line[],
  pageHeight: number,
  profile?: DocumentLayoutProfile,
): Line[] {
  if (pageHeight <= 0 || lines.length < 4) {
    return lines;
  }
  const sorted = [...lines].sort((a, b) => a.top - b.top);
  const topLimit = pageHeight * 0.072;
  const bottomLimit = pageHeight * 0.935;
  const profileTopLimit = pageHeight * 0.088;
  const profileBottomLimit = pageHeight * 0.912;
  const dropped = new Set<Line>();

  for (const line of sorted) {
    const text = line.text.trim();
    if (profile && line.fontSize <= 11.5) {
      const tmpl = normalizeMarginTemplate(text);
      if (
        (line.bottom <= profileTopLimit &&
          profile.repeatingTopHeaders.has(tmpl)) ||
        (line.top >= profileBottomLimit &&
          profile.repeatingBottomFooters.has(tmpl))
      ) {
        dropped.add(line);
        continue;
      }
    }
    const inTopMargin = line.bottom <= topLimit;
    const inBottomMargin = line.top >= bottomLimit;
    if (!inTopMargin && !inBottomMargin) {
      continue;
    }
    if (/^(?:page\s+)?\d{1,4}(?:\s+of\s+\d{1,4})?$/i.test(text)) {
      dropped.add(line);
      continue;
    }
    if (
      text.length <= 180 &&
      line.fontSize <= 10.5 &&
      (/(?:^\d{1,4}\s*[|·•—–-]|\s*[|·•—–-]\s*\d{1,4}$|\|\s+.*\s\d{1,4}$)/.test(
        text,
      ) ||
        (inTopMargin &&
          /(?:^\d{1,5}\s+[A-Z][A-Z0-9\s.,:&/-]{8,}$|(?:bioRxiv|medRxiv|chemRxiv|Research Square)\s+preprint\b|\bpreprint\s+doi\s*:)/i.test(
            text,
          )) ||
        (inBottomMargin &&
          /(?:©|\bcopyright\b|\bdoi\s*:|https?:\/\/doi\.org\/|\bissn\b|onlinelibrary\.com|springer|elsevier|authorized licensed use limited to|downloaded on\b.*restrictions apply|personal use is permitted|ieee\.org\/publications|^vol[.:]*\(\d+\)$|\bvol\.\s*\d+\s*\|\s*no\.\s*\d+\b)/i.test(
            text,
          )) ||
        (inTopMargin &&
          line.bottom <= pageHeight * 0.042 &&
          text.length <= 80 &&
          text.split(/\s+/).length <= 7 &&
          !/^[a-z]/.test(text) &&
          !SENTENCE_END.test(text) &&
          !/^(?:abstract|introduction|background|related\s+work|methods?|materials\s+and\s+methods|results?|discussion|conclusions?|references|acknowledg(?:e)?ments?|supplementary|supporting\s+information|funding|abbreviations|\d+(?:\.\d+)*\s+[A-Z])/i.test(
            text,
          ) &&
          sorted.every(
            (other) =>
              other === line ||
              other.top <= pageHeight * 0.042 ||
              other.top - line.bottom >= 18,
          )))
    ) {
      dropped.add(line);
    }
  }
  return dropped.size ? lines.filter((line) => !dropped.has(line)) : lines;
}

/**
 * Classifies zebra-striped shaded-row bands into:
 *  - multi-column tables (`zebraTables`, protected verbatim);
 *  - single-column list tables (`rowDividerBands`, split per row so each item
 *    translates cleanly inside its own shaded/white band).
 */
function classifyZebraGroups(
  rows: TextChar[][],
  zebraGroups: ZebraGroup[],
  allGutters: Corridor[],
  figures: BlockRect[],
): { zebraTables: TableCandidate[]; rowDividerBands: ZebraGroup[] } {
  const zebraTables: TableCandidate[] = [];
  const rowDividerBands: ZebraGroup[] = [];

  for (const group of zebraGroups) {
    const coveringFigure = figures.find((fig) =>
      intersectRects(
        {
          x: group.rect.x + TABLE_FIGURE_TOLERANCE,
          y: group.rect.y + TABLE_FIGURE_TOLERANCE,
          width: Math.max(1, group.rect.width - TABLE_FIGURE_TOLERANCE * 2),
          height: Math.max(1, group.rect.height - TABLE_FIGURE_TOLERANCE * 2),
        },
        fig,
      ),
    );
    if (coveringFigure) {
      continue;
    }

    // Collect text rows lying horizontally inside this zebra group.
    const bandRows = rows
      .map((row) =>
        row.filter((char) => {
          const cx = (char.x + char.x1) / 2;
          const cy = (char.top + char.bottom) / 2;
          return (
            cx >= group.rect.x - 4 &&
            cx <= group.rect.x + group.rect.width + 4 &&
            cy >= group.rect.y - 4 &&
            cy <= group.rect.y + group.rect.height + 28
          );
        }),
      )
      .filter((row) => row.length > 0);
    if (bandRows.length < 3) {
      continue;
    }

    // Check whether the rows inside the zebra band form multiple columns
    // (consistent internal white-space gap across >= 4 rows).
    let rowsWithInternalGap = 0;
    const internalGapCenters: number[] = [];
    for (const row of bandRows) {
      const sorted = [...row].sort((a, b) => a.x - b.x);
      const fontSize = dominantFontSize(sorted);
      const minCellGap = Math.max(8, fontSize * 1.35);
      let found = false;
      for (let i = 1; i < sorted.length; i++) {
        const gap = sorted[i].x - sorted[i - 1].x1;
        if (gap >= minCellGap) {
          found = true;
          internalGapCenters.push((sorted[i - 1].x1 + sorted[i].x) / 2);
        }
      }
      if (found) {
        rowsWithInternalGap++;
      }
    }

    const isMultiColumn =
      rowsWithInternalGap >= Math.max(4, Math.ceil(bandRows.length * 0.45)) &&
      internalGapCenters.length >= 4;

    if (isMultiColumn) {
      const rect = rectOf(bandRows.map((row) => makeLine(row)));
      const unionRect: BlockRect = {
        x: Math.min(group.rect.x, rect.x),
        y: Math.min(group.rect.y, rect.y),
        width:
          Math.max(group.rect.x + group.rect.width, rect.x + rect.width) -
          Math.min(group.rect.x, rect.x),
        height:
          Math.max(group.rect.y + group.rect.height, rect.y + rect.height) -
          Math.min(group.rect.y, rect.y),
      };
      const overlappingGutters = allGutters.filter(
        (g) =>
          g.lo >= unionRect.x - 4 &&
          g.hi <= unionRect.x + unionRect.width + 4 &&
          g.bottom >= unionRect.y &&
          g.top <= unionRect.y + unionRect.height,
      );
      zebraTables.push({
        gutters: overlappingGutters,
        region: {
          rect: unionRect,
          rowTops: bandRows.map(
            (row) =>
              Math.round(Math.min(...row.map((char) => char.top)) * 10) / 10,
          ),
          text: bandRows
            .map((row) => makeLine(row).text)
            .filter(Boolean)
            .join(" "),
          fontSize: dominantFontSize(bandRows.flat()),
        },
      });
      logger.debug(
        MODULE,
        `zebra multi-column table: x ${unionRect.x.toFixed(0)}-${(
          unionRect.x + unionRect.width
        ).toFixed(0)} y ${unionRect.y.toFixed(0)}-${(
          unionRect.y + unionRect.height
        ).toFixed(
          0,
        )} (${bandRows.length} rows, ${rowsWithInternalGap} multi-col)`,
      );
    } else {
      rowDividerBands.push(group);
      logger.debug(
        MODULE,
        `zebra single-column list band: x ${group.rect.x.toFixed(0)}-${(
          group.rect.x + group.rect.width
        ).toFixed(0)} y ${group.rect.y.toFixed(0)}-${(
          group.rect.y + group.rect.height
        ).toFixed(0)} (${group.stripes.length} stripes)`,
      );
    }
  }

  return { zebraTables, rowDividerBands };
}

function dedupeTableCandidates(candidates: TableCandidate[]): TableCandidate[] {
  const kept: TableCandidate[] = [];
  for (const candidate of candidates) {
    const duplicate = kept.find((other) => {
      const hit = intersectRects(other.region.rect, candidate.region.rect);
      if (!hit) {
        return false;
      }
      const minArea = Math.min(
        other.region.rect.width * other.region.rect.height,
        candidate.region.rect.width * candidate.region.rect.height,
      );
      return minArea > 0 && (hit.width * hit.height) / minArea > 0.5;
    });
    if (!duplicate) {
      kept.push(candidate);
    }
  }
  return kept;
}

// Wide spaces in justified or OCR text can form a convincing grid. Check
// several complete lines, since a table header may itself be a sentence.
function hasBodyParagraph(lines: Line[]): boolean {
  if (lines.length < 3) return false;
  const prose = lines.filter(
    ({ text }) =>
      (text.length >= 35 &&
        hasNaturalLanguageClause(text) &&
        looksLikeProseLine(text)) ||
      ((text.match(/[\u3400-\u9fff]/g)?.length ?? 0) >= 18 &&
        /[。，；！？]/.test(text)),
  );
  if (prose.length < 3) return false;
  if (prose.length >= lines.length * 0.5) return true;
  // A proof interleaves sentences and display equations. Its stacked symbols
  // can otherwise produce the same vertical gutters as a numerical table.
  return (
    lines.filter((line) => /[=∑∈∣∏]/.test(line.text)).length >= 2 &&
    prose.some((line) =>
      /[.!?]\s+[A-Z]|\b(?:theorem|lemma|proof|corollary)\b/i.test(line.text),
    )
  );
}

/**
 * A three-line table has a short header between two matching rules, then
 * data down to a third rule. Use that boundary for wrapped or staggered cells
 * even if only a subset of their baselines established a grid. Clip to the
 * rules before examining rows so adjacent prose stays in its own column.
 */
export function refineRuledTables(
  candidates: TableCandidate[],
  rows: TextChar[][],
  rules: BlockRect[],
  figures: BlockRect[],
): TableCandidate[] {
  if (rules.length < 3) return candidates;
  const groups: BlockRect[][] = [];
  for (const rule of [...rules].sort((a, b) => a.y - b.y)) {
    const group = groups.find(
      ([first]) =>
        Math.abs(first.x - rule.x) <= 3 &&
        Math.abs(first.x + first.width - rule.x - rule.width) <= 3,
    );
    if (!group) groups.push([rule]);
    else if (rule.y - group[group.length - 1].y > 3) group.push(rule);
  }
  const ruled: TableCandidate[] = [];
  for (const group of groups) {
    for (let i = 0; i + 2 < group.length; i++) {
      const top = group[i];
      const header = group[i + 1].y;
      // With a rule between every data row, the third rule only closes
      // the first cell. Follow the contiguous stack of short rows.
      let end = i + 2;
      while (
        end + 1 < group.length &&
        group[end].y - group[end - 1].y <= 30 &&
        group[end + 1].y - group[end].y <= 30
      )
        end++;
      const bottom = group[end].y;
      if (header - top.y > 60 || bottom - header < 15) continue;
      const box = { ...top, height: bottom - top.y };
      if (figures.some((figure) => intersectRects(box, figure))) continue;
      const cells = rows
        .map((row) =>
          row.filter(
            (c) =>
              c.baseline > top.y &&
              c.baseline <= bottom + 1 &&
              c.x >= top.x - 3 &&
              c.x1 <= top.x + top.width + 3,
          ),
        )
        .filter((row) => row.length);
      if (cells.length < MIN_TABLE_ROWS) continue;
      const lines = cells.map(makeLine);
      if (lines.some((line) => FIGURE_CAPTION_START.test(line.text))) continue;
      const splitRows = cells.filter((row) =>
        row.some(
          (c, j) =>
            j > 0 && c.x - row[j - 1].x1 >= Math.max(6, c.fontSize * 0.85),
        ),
      );
      if (
        !splitRows.some((row) => row[0].baseline <= header + 1) ||
        splitRows.filter((row) => row[0].baseline > header + 1).length < 2
      )
        continue;
      // Descriptive tables can consist entirely of prose. Require an
      // explicit nearby table title before overriding that evidence.
      if (
        hasBodyParagraph(lines) &&
        !rows.some((row) => {
          if (
            !row.length ||
            row[0].baseline < top.y - 42 ||
            row[0].baseline > top.y
          )
            return false;
          const title = row
            .filter((c) => c.x >= top.x - 3 && c.x1 <= top.x + top.width + 3)
            .sort((a, b) => a.x - b.x)
            .map((c) => c.str)
            .join("");
          return /^(?:table|表)\s*[A-Za-z]?\d+/i.test(
            title.normalize("NFKC").trim(),
          );
        })
      )
        continue;
      const rect = rectOf(lines);
      if (rect.width < top.width * 0.6) continue;
      const contained = candidates.filter(
        ({ region: { rect: r } }) =>
          r.x >= top.x - 4 &&
          r.x + r.width <= top.x + top.width + 4 &&
          r.y >= top.y - 4 &&
          r.y + r.height <= bottom + 4,
      );
      ruled.push({
        gutters: contained.flatMap((t) => t.gutters),
        region: {
          rect,
          text: lines.map((line) => line.text).join(" "),
          rowTops: lines.map((line) => Math.round(line.top * 10) / 10),
          fontSize: dominantFontSize(cells.flat()),
        },
      });
      i = end;
    }
  }
  return dedupeTableCandidates([...ruled, ...candidates]);
}

/**
 * Extends or recovers two-column corridors across vertical bands whose left and
 * right columns have offset baselines (e.g. a boxed sidebar/callout like BOX 1
 * sitting beside normal body prose).
 *
 * When baselines do not align on the same horizontal row, `significantGaps()`
 * sees single-sided rows and misses the corridor, causing left and right lines
 * to alternate in `column = -1` and shatter into 1-line blocks. Scanning the
 * vertical white-space river above/below existing corridors (or across the page
 * centre) recovers the true column boundary cleanly.
 */
export function extendOffsetBaselineCorridors(
  rows: TextChar[][],
  corridors: Corridor[],
  pageWidth: number,
  tableRects: BlockRect[],
): Corridor[] {
  if (rows.length < 8) {
    return corridors;
  }
  const rowBounds = rows
    .map((row) => {
      const sorted = [...row].sort((a, b) => a.x - b.x);
      return {
        row: sorted,
        top: Math.min(...sorted.map((c) => c.top)),
        bottom: Math.max(...sorted.map((c) => c.bottom)),
        left: sorted[0].x,
        right: sorted[sorted.length - 1].x1,
        fontSize: sorted[0].fontSize,
      };
    })
    .filter(
      (b) =>
        !tableRects.some((t) => {
          const cy = (b.top + b.bottom) / 2;
          return (
            cy >= t.y - 2 &&
            cy <= t.y + t.height + 2 &&
            b.right >= t.x - 2 &&
            b.left <= t.x + t.width + 2
          );
        }),
    )
    .sort((a, b) => a.top - b.top);

  const result = corridors.map((c) => ({ ...c }));

  // 1. Expand existing corridors upward/downward through offset-baseline
  //    two-column bands where both left and right sides have substantial rows
  //    and almost no row runs uncut across the corridor.
  for (const corridor of result) {
    const checkSide = (
      slice: typeof rowBounds,
    ): { top: number; bottom: number; count: number } | null => {
      let leftCount = 0;
      let rightCount = 0;
      let crossingUncut = 0;
      let minTop = Number.POSITIVE_INFINITY;
      let maxBottom = Number.NEGATIVE_INFINITY;
      for (const b of slice) {
        if (b.right <= corridor.hi + 6) {
          leftCount++;
          minTop = Math.min(minTop, b.top);
          maxBottom = Math.max(maxBottom, b.bottom);
        } else if (b.left >= corridor.lo - 6) {
          rightCount++;
          minTop = Math.min(minTop, b.top);
          maxBottom = Math.max(maxBottom, b.bottom);
        } else {
          // Does this row have a wide internal gap across the corridor?
          const hasGap = b.row.some(
            (char, idx) =>
              idx > 0 &&
              b.row[idx - 1].x1 <=
                corridor.hi + Math.max(12, b.fontSize * 1.5) &&
              char.x >= corridor.lo - 4 &&
              char.x - b.row[idx - 1].x1 >=
                Math.max(4, (corridor.hi - corridor.lo) * 0.45),
          );
          if (hasGap) {
            leftCount++;
            rightCount++;
            minTop = Math.min(minTop, b.top);
            maxBottom = Math.max(maxBottom, b.bottom);
          } else {
            crossingUncut++;
          }
        }
      }
      const total = leftCount + rightCount + crossingUncut;
      if (
        leftCount >= 4 &&
        rightCount >= 4 &&
        total > 0 &&
        crossingUncut / total <= 0.12
      ) {
        return {
          top: minTop,
          bottom: maxBottom,
          count: Math.min(leftCount, rightCount),
        };
      }
      return null;
    };

    // Walk contiguous rows above `corridor.top` until a full-width uncut barrier.
    const above: typeof rowBounds = [];
    for (let i = rowBounds.length - 1; i >= 0; i--) {
      const b = rowBounds[i];
      if (b.top >= corridor.top) {
        continue;
      }
      const spansUncut =
        b.left < corridor.lo - MIN_COLUMN_TEXT &&
        b.right > corridor.hi + MIN_COLUMN_TEXT &&
        !b.row.some(
          (char, idx) =>
            idx > 0 &&
            b.row[idx - 1].x1 <= corridor.hi + Math.max(12, b.fontSize * 1.5) &&
            char.x >= corridor.lo - 4 &&
            char.x - b.row[idx - 1].x1 >=
              Math.max(4, (corridor.hi - corridor.lo) * 0.45),
        );
      if (spansUncut) {
        break;
      }
      above.push(b);
    }
    const expandedAbove = checkSide(above);
    if (expandedAbove) {
      corridor.top = Math.min(
        corridor.top,
        expandedAbove.top - GUTTER_Y_MARGIN,
      );
      corridor.rows = Math.max(corridor.rows, expandedAbove.count);
    }

    // Walk contiguous rows below `corridor.bottom` until a full-width uncut barrier.
    const below: typeof rowBounds = [];
    for (const b of rowBounds) {
      if (b.bottom <= corridor.bottom) {
        continue;
      }
      const spansUncut =
        b.left < corridor.lo - MIN_COLUMN_TEXT &&
        b.right > corridor.hi + MIN_COLUMN_TEXT &&
        !b.row.some(
          (char, idx) =>
            idx > 0 &&
            b.row[idx - 1].x1 <= corridor.hi + Math.max(12, b.fontSize * 1.5) &&
            char.x >= corridor.lo - 4 &&
            char.x - b.row[idx - 1].x1 >=
              Math.max(4, (corridor.hi - corridor.lo) * 0.45),
        );
      if (spansUncut) {
        break;
      }
      below.push(b);
    }
    const expandedBelow = checkSide(below);
    if (expandedBelow) {
      corridor.bottom = Math.max(
        corridor.bottom,
        expandedBelow.bottom + GUTTER_Y_MARGIN,
      );
      corridor.rows = Math.max(corridor.rows, expandedBelow.count);
    }
  }

  // 2. If NO corridor was found at all on the page, check whether a clean
  //    central river exists purely from offset-baseline left/right rows.
  if (!result.length && pageWidth > 200) {
    const midLo = pageWidth * 0.44;
    const midHi = pageWidth * 0.56;
    let bestRiver: Corridor | null = null;
    for (let x = midLo; x <= midHi; x += 4) {
      const leftRows = rowBounds.filter((b) => b.right <= x);
      const rightRows = rowBounds.filter((b) => b.left >= x + 8);
      if (leftRows.length < 5 || rightRows.length < 5) {
        continue;
      }
      const leftTop = Math.min(...leftRows.map((b) => b.top));
      const leftBottom = Math.max(...leftRows.map((b) => b.bottom));
      const rightTop = Math.min(...rightRows.map((b) => b.top));
      const rightBottom = Math.max(...rightRows.map((b) => b.bottom));
      const bandTop = Math.max(leftTop, rightTop);
      const bandBottom = Math.min(leftBottom, rightBottom);
      if (bandBottom - bandTop < 60) {
        continue;
      }
      const inBand = rowBounds.filter(
        (b) => b.bottom >= bandTop && b.top <= bandBottom,
      );
      const cleanInBand = inBand.filter(
        (b) => b.right <= x + 4 || b.left >= x + 4,
      );
      if (inBand.length >= 10 && cleanInBand.length / inBand.length >= 0.88) {
        const lo = Math.max(
          ...inBand.filter((b) => b.right <= x + 4).map((b) => b.right),
        );
        const hi = Math.min(
          ...inBand.filter((b) => b.left >= x + 4).map((b) => b.left),
        );
        if (hi - lo >= 6) {
          const candidate: Corridor = {
            lo,
            hi,
            rows: Math.min(leftRows.length, rightRows.length),
            top: bandTop - GUTTER_Y_MARGIN,
            bottom: bandBottom + GUTTER_Y_MARGIN,
          };
          if (!bestRiver || hi - lo > bestRiver.hi - bestRiver.lo) {
            bestRiver = candidate;
          }
        }
      }
    }
    if (bestRiver) {
      result.push(bestRiver);
    }
  }

  // 3. Absorb immediately adjacent edge rows above `corridor.top` or below
  //    `corridor.bottom` that carry a clean gap across the corridor (e.g. the
  //    very first line of a two-column page, a heading beside body prose, or a
  //    left column running beside a right-column figure) until an uncut
  //    full-width row or wide vertical break is reached.
  for (const corridor of result) {
    const rowHasCorridorGap = (b: (typeof rowBounds)[number]): boolean =>
      b.row.some(
        (char, idx) =>
          idx > 0 &&
          b.row[idx - 1].x1 <= corridor.hi + Math.max(12, b.fontSize * 1.5) &&
          char.x >= corridor.lo - 4 &&
          char.x - b.row[idx - 1].x1 >=
            Math.max(4, (corridor.hi - corridor.lo) * 0.45),
      );
    const bandRows = rowBounds.filter(
      (b) => b.bottom >= corridor.top && b.top <= corridor.bottom,
    );
    const corridorFont = bandRows.length
      ? dominantFontSize(bandRows.flatMap((b) => b.row))
      : 10;
    const isInteriorColumnGutter =
      pageWidth <= 0 ||
      (corridor.lo > pageWidth * 0.22 && corridor.hi < pageWidth * 0.78);

    const overlapsOtherCorridor = (b: (typeof rowBounds)[number]): boolean =>
      result.some(
        (other) =>
          other !== corridor &&
          (other.lo > corridor.hi + NESTED_GUTTER_DISTANCE ||
            other.hi < corridor.lo - NESTED_GUTTER_DISTANCE) &&
          b.bottom >= other.top &&
          b.top <= other.bottom,
      );

    let edgeTop = corridor.top;
    for (let i = rowBounds.length - 1; i >= 0; i--) {
      const b = rowBounds[i];
      if (b.top >= edgeTop) continue;
      if (edgeTop - b.bottom > Math.max(36, b.fontSize * 3.8)) break;
      if (overlapsOtherCorridor(b)) break;
      const hasGap = rowHasCorridorGap(b);
      const oneSided = b.right <= corridor.hi + 6 || b.left >= corridor.lo - 6;
      if (hasGap) {
        edgeTop = Math.min(edgeTop, b.top - 2);
      } else if (
        isInteriorColumnGutter &&
        oneSided &&
        b.fontSize <= corridorFont + 1.5 &&
        !rowBounds.some(
          (prev) =>
            prev.bottom <= b.top + 1 &&
            b.top - prev.bottom <= Math.max(12, b.fontSize * 1.3) &&
            prev.left < corridor.lo - MIN_COLUMN_TEXT &&
            prev.right > corridor.hi + MIN_COLUMN_TEXT &&
            !rowHasCorridorGap(prev),
        )
      ) {
        edgeTop = Math.min(edgeTop, b.top - 2);
      } else {
        break;
      }
    }
    corridor.top = Math.min(corridor.top, edgeTop);

    let edgeBottom = corridor.bottom;
    for (const b of rowBounds) {
      if (b.bottom <= edgeBottom) continue;
      if (b.top - edgeBottom > Math.max(36, b.fontSize * 3.8)) break;
      if (overlapsOtherCorridor(b)) break;
      if (rowHasCorridorGap(b)) {
        edgeBottom = Math.max(edgeBottom, b.bottom + 2);
      } else if (
        !(
          b.left < corridor.lo - MIN_COLUMN_TEXT &&
          b.right > corridor.hi + MIN_COLUMN_TEXT
        )
      ) {
        continue;
      } else {
        break;
      }
    }
    corridor.bottom = Math.max(corridor.bottom, edgeBottom);
  }

  return result;
}

/**
 * Drops a short, narrow gap inside one side of a stronger page gutter.
 *
 * Formula rows can align several internal spaces at the same x and produce a
 * four-row "gutter" inside a body column. A real second column has comparable
 * support and width; this weaker nested corridor only slices equations.
 */
function removeWeakNestedGutters(
  corridors: Corridor[],
  pageWidth = 0,
): Corridor[] {
  return corridors.filter(
    (candidate) =>
      !corridors.some((host) => {
        if (host === candidate) return false;
        const onOneSide = candidate.lo >= host.hi || candidate.hi <= host.lo;
        if (!onOneSide) return false;
        const insideVertically =
          candidate.top >= host.top - 20 &&
          candidate.bottom <= host.bottom + 20;
        if (!insideVertically) return false;
        if (
          candidate.rows * 2 < host.rows &&
          candidate.hi - candidate.lo < (host.hi - host.lo) * 0.75 &&
          candidate.top > host.top &&
          candidate.bottom < host.bottom
        ) {
          return true;
        }
        // A tiny 3-4 row gap sitting strictly inside one column of a strong
        // two-column page (e.g. beside an inset figure or small table) is not
        // an independent prose column.
        const hostIsCenterTwoCol =
          pageWidth > 0 &&
          host.rows >= 12 &&
          Math.abs((host.lo + host.hi) / 2 - pageWidth / 2) <= pageWidth * 0.1;
        return (
          hostIsCenterTwoCol &&
          candidate.rows <= 4 &&
          candidate.rows * 4 <= host.rows
        );
      }),
  );
}

/**
 * Removes a page's equation number when it falls in the inner gutter.
 *
 * In the text layer an equation label can arrive as separate glyphs ("ð", "8",
 * "Þ") sitting between the columns. If retained, the label joins the following
 * right-column prose and becomes a stray leading digit.
 */
function stripGutterEquationLabels(
  row: TextChar[],
  corridors: Corridor[],
): TextChar[] {
  const removed = new Set<TextChar>();
  for (const corridor of corridors) {
    const window = row.filter((char) => {
      const center = (char.x + char.x1) / 2;
      const radius = Math.max(12, char.fontSize * 1.5);
      return center >= corridor.lo - 2 && center <= corridor.hi + radius;
    });
    const label = window
      .map((char) => char.str)
      .join("")
      .replace(/\s+/g, "")
      .replaceAll("ð", "(")
      .replaceAll("Þ", ")");
    if (/^\(\d{1,3}[a-z]?\)$/.test(label)) {
      for (const char of window) {
        removed.add(char);
      }
    }
  }
  return removed.size ? row.filter((char) => !removed.has(char)) : row;
}

/**
 * Finds the tables on a page.
 *
 * Why the gutter count: every other signal needs either the page's drawing
 * operators (the ruled lines a table is drawn with) or a trained model. The
 * number of gutters that share the same rows does not: prose is laid out in one
 * or two columns, so a band with three or more gutters is a grid of cells. On the
 * review paper's table page that is exactly what happens - seven columns produce
 * six gutters across the same ten rows.
 *
 * The rows that cross one of those gutters become the table's extent, so the
 * caption above it and the prose below it stay prose.
 */
function detectTables(
  rows: TextChar[][],
  corridors: Corridor[],
  figures: BlockRect[],
  hRules: BlockRect[] = [],
  pageWidth = 0,
  docTwoColumnGutter: { lo: number; hi: number } | null = null,
): TableCandidate[] {
  if (corridors.length < 2) {
    return [];
  }
  const byTop = [...corridors].sort((a, b) => a.top - b.top);
  const bands: Corridor[][] = [];
  for (const corridor of byTop) {
    const band = bands[bands.length - 1];
    const bandBottom = band ? Math.max(...band.map((item) => item.bottom)) : 0;
    if (band && corridor.top < bandBottom) {
      band.push(corridor);
    } else {
      bands.push([corridor]);
    }
  }

  const tables: TableCandidate[] = [];
  for (const rawBand of bands) {
    if (rawBand.length < 2) {
      continue;
    }
    // If a single-column table shares a vertical band with the page's center
    // two-column gutter, all of the table's own internal gutters sit strictly
    // on one side of that center gutter while the center gutter extends beyond
    // the table. Peel the page gutter out and clip rows to the table's column
    // so the table never swallows the opposite column's prose.
    let band = rawBand;
    let columnClip: { minX: number; maxX: number } | null = null;
    if (pageWidth > 0 && rawBand.length >= 3) {
      const centerCandidates = rawBand.filter((g) => {
        const mid = (g.lo + g.hi) / 2;
        return mid >= pageWidth * 0.42 && mid <= pageWidth * 0.58;
      });
      for (const centerGutter of centerCandidates) {
        const others = rawBand.filter((g) => g !== centerGutter);
        const allLeft = others.every((g) => g.hi <= centerGutter.lo + 2);
        const allRight = others.every((g) => g.lo >= centerGutter.hi - 2);
        if (!allLeft && !allRight) {
          continue;
        }
        const othersTop = Math.min(...others.map((g) => g.top));
        const othersBottom = Math.max(...others.map((g) => g.bottom));
        const centerSpan = centerGutter.bottom - centerGutter.top;
        const othersSpan = othersBottom - othersTop;
        const matchesDocGutter =
          docTwoColumnGutter !== null &&
          Math.abs(centerGutter.lo - docTwoColumnGutter.lo) <= 14 &&
          Math.abs(centerGutter.hi - docTwoColumnGutter.hi) <= 14;
        if (
          matchesDocGutter ||
          centerSpan > othersSpan + 40 ||
          centerGutter.top < othersTop - 25 ||
          centerGutter.bottom > othersBottom + 25
        ) {
          band = others;
          columnClip = allLeft
            ? { minX: 0, maxX: centerGutter.hi }
            : { minX: centerGutter.lo, maxX: pageWidth };
          break;
        }
      }
    }
    const candidateRows = columnClip
      ? rows
          .map((row) =>
            row.filter(
              (char) =>
                char.x1 >= columnClip!.minX && char.x <= columnClip!.maxX,
            ),
          )
          .filter((row) => row.length > 0)
      : rows;
    // Inside the margin a corridor keeps for its own band sits the rows that
    // actually carried the gutters - the table, without its caption.
    const topLimit =
      Math.min(...band.map((item) => item.top)) + GUTTER_Y_MARGIN;
    const bottomLimit =
      Math.max(...band.map((item) => item.bottom)) - GUTTER_Y_MARGIN;
    // A 3-column table has 2 gutters (< MIN_TABLE_GUTTERS=3). Admit it when
    // supported by horizontal table rules, or when isolated to a single column
    // of a two-column page (peeled away from the page center gutter).
    if (band.length < MIN_TABLE_GUTTERS && !columnClip) {
      const bandRules = hRules.filter(
        (rule) =>
          rule.y >= topLimit - 24 &&
          rule.y <= bottomLimit + 24 &&
          rule.width >= 120,
      );
      if (bandRules.length < 2) {
        continue;
      }
    }
    const gridRows: TextChar[][] = [];
    for (const row of candidateRows) {
      const rowTop = Math.min(...row.map((char) => char.top));
      if (rowTop < topLimit || rowTop > bottomLimit) {
        continue;
      }
      const sorted = [...row].sort((a, b) => a.x - b.x);
      const crossingCount = band.filter(
        (corridor) => splitIndexAt(sorted, corridor) > 0,
      ).length;
      /**
       * Ordinary prose can pass through one accidental gutter; a table row
       * crosses several cell boundaries. Requiring at least two crossings
       * keeps the paragraph below a table from extending the table's band.
       */
      if (crossingCount >= Math.max(2, Math.ceil(band.length * 0.25))) {
        gridRows.push(sorted);
      }
    }
    if (gridRows.length < MIN_TABLE_ROWS) {
      continue;
    }
    const tableFontSize = dominantFontSize(
      gridRows.flatMap((row) => row.map((char) => char)),
    );
    const fontTol = Math.max(0.7, tableFontSize * 0.16);
    const typedGridRows = gridRows.filter(
      (row) => Math.abs(dominantFontSize(row) - tableFontSize) <= fontTol,
    );
    if (typedGridRows.length < MIN_TABLE_ROWS) {
      continue;
    }
    typedGridRows.sort(
      (a, b) =>
        Math.min(...a.map((char) => char.top)) -
        Math.min(...b.map((char) => char.top)),
    );
    const rowTops = typedGridRows.map((row) =>
      Math.min(...row.map((char) => char.top)),
    );
    const pitches = rowTops
      .slice(1)
      .map((top, index) => top - rowTops[index])
      .filter((pitch) => pitch > 0)
      .sort((a, b) => a - b);
    const medianPitch = pitches[Math.floor(pitches.length / 2)] ?? 12;
    /**
     * Two tables can share the same column edges, so their corridors overlap
     * vertically and arrive here as one band. Split the strong grid rows where
     * the vertical gap is clearly larger than ordinary row spacing, then check
     * crossing density per cluster against only that cluster's active gutters.
     */
    const splitGap = Math.max(18, medianPitch * 2);
    const clusters: TextChar[][][] = [];
    for (const row of typedGridRows) {
      const top = Math.min(...row.map((char) => char.top));
      const current = clusters[clusters.length - 1];
      const previousTop = current?.length
        ? Math.min(...current[current.length - 1].map((char) => char.top))
        : null;
      if (current && previousTop !== null && top - previousTop <= splitGap) {
        current.push(row);
      } else {
        clusters.push([row]);
      }
    }
    logger.debug(
      MODULE,
      `table band: ${band.length} gutters, ${typedGridRows.length} strong rows, ` +
        `${clusters.length} vertical cluster(s)`,
    );
    for (const cluster of clusters) {
      if (cluster.length < MIN_TABLE_ROWS) {
        continue;
      }
      const clusterTop = Math.min(
        ...cluster.map((row) => Math.min(...row.map((char) => char.top))),
      );
      const clusterBottom = Math.max(
        ...cluster.map((row) => Math.max(...row.map((char) => char.bottom))),
      );
      const clusterGutters = band.filter(
        (g) => g.bottom >= clusterTop - 15 && g.top <= clusterBottom + 15,
      );
      if (clusterGutters.length < 2) {
        continue;
      }
      const clusterCrossings = cluster.reduce(
        (sum, row) =>
          sum +
          clusterGutters.filter((corridor) => splitIndexAt(row, corridor) > 0)
            .length,
        0,
      );
      const meanClusterCrossings = clusterCrossings / cluster.length;
      if (
        clusterCrossings < cluster.length * clusterGutters.length * 0.5 &&
        !(clusterGutters.length >= 4 && meanClusterCrossings >= 3.0)
      ) {
        logger.debug(
          MODULE,
          `rejected table cluster: ${clusterGutters.length} gutters, ${cluster.length} ` +
            `crossing row(s), mean crossings ${meanClusterCrossings.toFixed(1)}`,
        );
        continue;
      }
      /**
       * Every row between the first and last strong row belongs to this table.
       * A cell may wrap onto a line with no internal gutter, so filtering on
       * strong rows alone would leave those cell lines behind as prose.
       */
      const gridLeft = Math.min(
        ...cluster.map((row) => Math.min(...row.map((char) => char.x))),
      );
      const gridRight = Math.max(
        ...cluster.map((row) => Math.max(...row.map((char) => char.x1))),
      );
      const clusterTopLimit =
        clusterTop - Math.max(TABLE_ROW_TOLERANCE, tableFontSize * 4);
      const clusterBottomLimit = clusterBottom + TABLE_ROW_TOLERANCE;
      const tableRows = candidateRows.filter((row) => {
        const top = Math.min(...row.map((char) => char.top));
        if (top < clusterTopLimit || top > clusterBottomLimit) {
          return false;
        }
        if (Math.abs(dominantFontSize(row) - tableFontSize) > fontTol) {
          return false;
        }
        const left = Math.min(...row.map((char) => char.x));
        const right = Math.max(...row.map((char) => char.x1));
        return left >= gridLeft - 1 && right <= gridRight + 1;
      });
      const tableLines = tableRows.map(makeLine);
      const wideClusterGutters = clusterGutters.filter(
        (g) => g.hi - g.lo >= 10,
      ).length;
      const strongMultiColGrid =
        wideClusterGutters >= 4 && meanClusterCrossings >= 3.5;
      if (
        !tableLines.length ||
        (!strongMultiColGrid && hasBodyParagraph(tableLines)) ||
        tableLines.filter(
          (line) => (line.text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 3,
        ).length < 2
      )
        continue;
      const rect = rectOf(tableLines);
      /**
       * A table is text; a figure is graphics, and the two cannot share area.
       * A candidate covering a figure is a false grid, not a table.
       */
      const covering = figures.find((figure) =>
        intersectRects(
          {
            x: rect.x + TABLE_FIGURE_TOLERANCE,
            y: rect.y + TABLE_FIGURE_TOLERANCE,
            width: rect.width - TABLE_FIGURE_TOLERANCE * 2,
            height: rect.height - TABLE_FIGURE_TOLERANCE * 2,
          },
          figure,
        ),
      );
      if (covering) {
        logger.debug(
          MODULE,
          `rejected table candidate: region x ${rect.x.toFixed(0)}-${(
            rect.x + rect.width
          ).toFixed(0)} y ${rect.y.toFixed(0)}-${(rect.y + rect.height).toFixed(
            0,
          )} covers a figure`,
        );
        continue;
      }
      const text = tableLines
        .map((line) => line.text)
        .filter(Boolean)
        .join(" ");
      // Only claim gutters that stay scoped to this table rather than a full-
      // page two-column body gutter passing through it.
      const ownedGutters = clusterGutters.filter(
        (g) => g.bottom - g.top <= rect.height + 120,
      );
      tables.push({
        gutters: ownedGutters.length ? ownedGutters : clusterGutters,
        region: {
          rect,
          rowTops: tableRows.map(
            (row) =>
              Math.round(Math.min(...row.map((char) => char.top)) * 10) / 10,
          ),
          text,
          fontSize: Math.max(...tableRows.map((row) => row[0].fontSize)),
        },
      });
    }
  }
  return tables;
}

/**
 * Joins vertically adjacent table clusters with the same horizontal extent.
 *
 * A table containing tall multi-line formula cells can look like two clusters
 * because its internal row spacing exceeds the normal grid pitch. Leaving the
 * gap between them as prose produced a huge formula block that covered the
 * caption. Tables separated by real text are farther apart or have different
 * x extents, so they remain independent.
 */
export function mergeTableContinuations(
  candidates: TableCandidate[],
  rows: TextChar[][] = [],
): TableCandidate[] {
  const merged = [...candidates].sort(
    (a, b) => a.region.rect.y - b.region.rect.y,
  );
  for (let index = 0; index < merged.length - 1; index++) {
    const current = merged[index];
    const next = merged[index + 1];
    const currentRight = current.region.rect.x + current.region.rect.width;
    const nextRight = next.region.rect.x + next.region.rect.width;
    const overlap =
      Math.min(currentRight, nextRight) -
      Math.max(current.region.rect.x, next.region.rect.x);
    const narrower = Math.min(
      current.region.rect.width,
      next.region.rect.width,
    );
    const gap =
      next.region.rect.y - (current.region.rect.y + current.region.rect.height);
    const hasNewCaption = rows.some((row) => {
      const top = Math.min(...row.map((char) => char.top));
      const text = makeLine(row).text.trim();
      return (
        top > current.region.rect.y + current.region.rect.height &&
        top < next.region.rect.y &&
        /^(?:table\b|表)\s*[A-Za-z]?\d+/i.test(text)
      );
    });
    if (overlap < narrower * 0.6 || gap > 115) {
      continue;
    }
    if (hasNewCaption) {
      continue;
    }
    // When bridging a wider gap (> 80pt), require tight horizontal alignment
    // and verify no multi-sentence body paragraph sits between the two halves.
    if (gap > 80) {
      if (overlap < narrower * 0.78) {
        continue;
      }
      const hasBodyProseBetween = rows.some((row) => {
        const top = Math.min(...row.map((char) => char.top));
        if (
          top <= current.region.rect.y + current.region.rect.height ||
          top >= next.region.rect.y
        ) {
          return false;
        }
        const lineText = makeLine(row).text.trim();
        return (
          lineText.length >= 60 &&
          /[.!?]\s+[A-Z]/.test(lineText) &&
          hasNaturalLanguageClause(lineText)
        );
      });
      if (hasBodyProseBetween) {
        continue;
      }
    }
    const intermediateRowTops = rows
      .filter((row) => {
        const top = Math.min(...row.map((char) => char.top));
        return (
          top > current.region.rect.y + current.region.rect.height &&
          top < next.region.rect.y
        );
      })
      .map(
        (row) => Math.round(Math.min(...row.map((char) => char.top)) * 10) / 10,
      );

    const left = Math.min(current.region.rect.x, next.region.rect.x);
    const top = Math.min(current.region.rect.y, next.region.rect.y);
    const right = Math.max(currentRight, nextRight);
    const bottom = Math.max(
      current.region.rect.y + current.region.rect.height,
      next.region.rect.y + next.region.rect.height,
    );
    current.region = {
      rect: {
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
      },
      rowTops: [
        ...current.region.rowTops,
        ...intermediateRowTops,
        ...next.region.rowTops,
      ],
      text: `${current.region.text} ${next.region.text}`
        .replace(/\s+/g, " ")
        .trim(),
      fontSize: Math.max(current.region.fontSize, next.region.fontSize),
    };
    current.gutters = [...current.gutters, ...next.gutters];
    merged.splice(index + 1, 1);
    index--;
  }
  return merged;
}

/**
 * Every wide gap in a row that could be a column gutter.
 *
 * Used twice, on purpose: to find the page's gutters, and to decide where to cut
 * a row. Sharing one definition keeps the two decisions consistent - a row is
 * only ever cut at white space that this function calls wide enough.
 */
function significantGaps(row: TextChar[], pageWidth: number): Gap[] {
  if (row.length < 2) {
    return [];
  }
  const fontSize = row[0].fontSize;
  const minimumGap = Math.max(6, fontSize * 0.9);
  const minimumLeftSide = pageWidth * MIN_GUTTER_SIDE;
  const gaps: Gap[] = [];
  for (let i = 1; i < row.length; i++) {
    const lo = row[i - 1].x1;
    const hi = row[i].x;
    if (hi - lo < minimumGap) {
      continue;
    }
    // The left side has to be a column of text, otherwise this is a stray wide
    // space (a centred title, a line that ends early). The right side only has
    // to exist - see MIN_GUTTER_RIGHT_SIDE.
    if (row[row.length - 1].x1 - hi < MIN_GUTTER_RIGHT_SIDE) {
      continue;
    }
    if (lo - row[0].x < minimumLeftSide) {
      continue;
    }
    gaps.push({ index: i, lo, hi });
  }
  return gaps.filter((gap, order) => {
    /**
     * A gap whose right run is just an equation number is the white space a
     * centred formula leaves before its "(2)", not a column gutter.
     *
     * Templates that centre formulas and flush their numbers to the column edge
     * (IEEE) turn every equation row into a ~46pt phantom corridor between body
     * and number - on a formula-dense page those rows outnumber everything else.
     * The real column gutter then sits a few points to the right of the phantom,
     * the nested-gutter merge reads it as that column's own indentation and
     * absorbs it, and the phantom's width becomes the minimum boundary space -
     * no prose row can split there any more, so the two columns interleave into
     * one block. A number-only run distinguishes the phantom exactly: the run
     * after a real gutter starts with words, and where an equation number rides
     * on prose, the run continues past it.
     */
    const next = gaps[order + 1]?.index ?? row.length;
    const run = row
      .slice(gap.index, next)
      .map((char) => char.str)
      .join("")
      .replace(/\s+/gu, "")
      .replaceAll("ð", "(")
      .replaceAll("Þ", ")")
      .replaceAll("（", "(")
      .replaceAll("）", ")");
    return !EQUATION_NUMBER_RUN.test(run);
  });
}

/**
 * Finds the page's column gutters.
 *
 * Rows are grouped by the *inner* edge of their wide gap - where the right
 * column starts. That edge is fixed by the page grid, so it repeats exactly,
 * while the left column's right edge wanders (its last line of a paragraph is
 * short, a heading ends early). Grouping on the wandering edge instead produced
 * a phantom gutter on a journal cover: "a r t i c l e | i n f o" (inner edge
 * 107), "Article history: | Self-organised..." (205) and "1. Introduction |
 * collaborative search..." (311) each contributed a gap whose left edge
 * happened to fall near 105, which looked like three rows agreeing.
 *
 * The corridor is then the white space all of the group's rows have in common.
 */
function detectGutters(rows: TextChar[][], pageWidth: number): Corridor[] {
  const intervals: Array<{ lo: number; hi: number; row: number }> = [];
  rows.forEach((row, index) => {
    const sorted = [...row].sort((a, b) => a.x - b.x);
    // Table-of-contents / list-of-figures rows carry dot leaders and a short
    // label gap ("图2.17   单龙骨翼伞....... 23"); they are not two columns.
    const rowStr = sorted.map((c) => c.str).join("");
    if (/(?:\.{5,}|…{3,}|·{5,})/.test(rowStr)) {
      return;
    }
    for (const gap of significantGaps(sorted, pageWidth)) {
      intervals.push({ lo: gap.lo, hi: gap.hi, row: index });
    }
  });
  if (!intervals.length) {
    return [];
  }

  /** Clusters the gaps by right edge into corridors, as detectGutters describes. */
  const cluster = (): Corridor[] => {
    const sorted = [...intervals].sort((a, b) => a.hi - b.hi);
    const clustered: Corridor[] = [];
    let group: typeof intervals = [];
    let reference = 0;
    /**
     * The corridor this run of gaps describes, or null when it is not one.
     *
     * MIN_GUTTER_ROWS agreeing gaps are always enough. Fewer are enough only
     * when the corridor is wide and the rest of its own band agrees with it: a
     * journal's first page sets the article metadata in a narrow left column
     * beside the abstract, and only the two rows that carry text on *both* sides
     * (the author line, and the abstract's opening line beside the "Check for
     * updates" badge) put a gap there. Every row between them holds either the
     * left column ("Accepted: ...", "Published online: ...") or the right one
     * (the abstract) alone, so it votes for no gap at all. Requiring three *gap*
     * rows threw the gutter away, the badge row was never split, and "Check for
     * updates" was translated as the head of the abstract's first sentence.
     *
     * The support count is what keeps that relaxation from inventing gutters: a
     * corridor is admitted only when at least MIN_GUTTER_ROWS rows in its own
     * band sit wholly on one side of it or carry a gap across it. A row running
     * straight through the corridor contradicts it, so two coincidentally
     * aligned gaps cannot manufacture support on their own.
     *
     * Two rows must still have put the gap there, and the corridor must be as
     * wide as a panel boundary rather than a space inside a line; both keep a
     * single stretched line (an inline formula, a justified gap) from becoming
     * a gutter that cuts its neighbours in half.
     */
    const buildCorridor = (sub: typeof intervals): Corridor | null => {
      if (!sub.length) {
        return null;
      }
      const lo = Math.max(...sub.map((gap) => gap.lo));
      const hi = Math.min(...sub.map((gap) => gap.hi));
      if (hi <= lo) {
        return null;
      }
      // A tiny 3-4 row cluster whose intersected gap is narrower than 8.5pt is
      // almost always an accidental justified-text space river, not a gutter.
      if (sub.length <= 4 && hi - lo < 8.5) {
        return null;
      }
      const top = Math.min(...sub.map((gap) => rows[gap.row][0].top));
      const bottom = Math.max(
        ...sub.map((gap) => {
          const row = rows[gap.row];
          return row[0].top + row[0].fontSize * 1.15;
        }),
      );
      const enoughGaps = sub.length >= MIN_GUTTER_ROWS;
      const relaxed =
        sub.length >= 2 &&
        hi - lo >= pageWidth * MIN_WIDE_GUTTER_SHARE &&
        corridorAgreement(rows, top, bottom, lo, hi).agree >= MIN_GUTTER_ROWS;
      if (!enoughGaps && !relaxed) {
        return null;
      }
      if (hi - lo < pageWidth * MIN_WIDE_GUTTER_SHARE) {
        const agreement = corridorAgreement(rows, top, bottom, lo, hi);
        if (
          agreement.band > 0 &&
          agreement.agree / agreement.band < MIN_GUTTER_SUPPORT_SHARE
        ) {
          return null;
        }
      }
      return { lo, hi, rows: sub.length, top, bottom };
    };
    const flush = () => {
      if (!group.length) {
        return;
      }
      const direct = buildCorridor(group);
      if (direct) {
        clustered.push(direct);
      } else if (group.length >= MIN_GUTTER_ROWS) {
        // A single stray gap in a title/author/header band at the same `hi`
        // can stretch `top..bottom` across a full-width abstract and tank
        // `corridorAgreement`. Split into vertically contiguous sub-runs
        // separated by >55pt vertical breaks and retry each sub-run.
        const byY = [...group].sort(
          (a, b) => rows[a.row][0].top - rows[b.row][0].top,
        );
        const subGroups: Array<typeof intervals> = [[byY[0]]];
        for (let k = 1; k < byY.length; k++) {
          const prevY = rows[byY[k - 1].row][0].top;
          const currY = rows[byY[k].row][0].top;
          if (currY - prevY > 55) {
            subGroups.push([byY[k]]);
          } else {
            subGroups[subGroups.length - 1].push(byY[k]);
          }
        }
        if (subGroups.length > 1) {
          for (const sub of subGroups) {
            const c = buildCorridor(sub);
            if (c) clustered.push(c);
          }
        }
      }
      group = [];
    };
    for (const gap of sorted) {
      if (
        group.length &&
        Math.abs(gap.hi - reference) > GUTTER_EDGE_TOLERANCE
      ) {
        flush();
      }
      if (!group.length) {
        reference = gap.hi;
      }
      group.push(gap);
    }
    flush();
    return clustered;
  };

  /**
   * A display formula centred inside a column fuses the column gutter and the
   * formula's own left indentation into one white space: the row's gap runs
   * from the left column's edge to the formula's first glyph ("governed |
   * f″, e″ = LSTM(f″)" - a 94pt gap where the page's 14pt gutter sits). Rows
   * like that vote for where the *formula* starts, and enough of them build a
   * corridor deep inside the column whose width then clamps the column's own
   * prose ("Sampling.", "Decoder.") to a sliver.
   *
   * A gap that swallows an already-agreed corridor and keeps going well past
   * it is that case: its gutter portion is the corridor it covers, so the gap
   * votes there, and the phantom at the formula's edge loses its rows.
   *
   * The y gate keeps this inside the corridor's own band. A cover's upper
   * panels are separate columns whose rows happen to straddle the body
   * gutter's x range further down; capping those rows would drag them into the
   * body corridor, stretch it across the whole cover, and split every panel
   * row at the body gutter. Between a formula row just outside the band (a
   * phantom needs three agreeing rows to matter) and a cover row dragged in
   * (every one of them breaks), erring toward not capping is the safe side.
   */
  for (const corridor of cluster()) {
    for (const interval of intervals) {
      const top = rows[interval.row][0].top;
      if (
        top >= corridor.top &&
        top <= corridor.bottom &&
        interval.lo <= corridor.hi &&
        interval.hi - corridor.hi >= NESTED_GUTTER_DISTANCE
      ) {
        interval.hi = Math.min(interval.hi, corridor.hi);
      }
    }
  }

  /**
   * Keep the corridor whose right-hand edge is furthest left, and treat the rest
   * as that column's own indentation.
   *
   * `hi` is where the right column's text starts, and a column's text starts in
   * more than one place: a bibliography entry begins with its label at 310.8 and
   * wraps at 331.1, which grouped into two gutters - and the wrap indent had
   * *more* rows behind it than the labels did. Choosing by row count therefore
   * picked the indent, whose corridor was 37pt wide, and every entry row (a 17pt
   * gap) failed the "as wide as the gutter" test and stayed merged.
   *
   * The leftmost edge is the column edge; anything starting just inside it is
   * spacing within that column.
   */
  const ordered = cluster()
    .map((corridor) => {
      // Pad vertically by GUTTER_Y_MARGIN, but clamp against any uncut
      // full-width row sitting right above/below the corridor so margin
      // padding never invades a full-width paragraph (e.g. prose directly
      // above an aligned matrix or narrow equation).
      let paddedTop = corridor.top - GUTTER_Y_MARGIN;
      let paddedBottom = corridor.bottom + GUTTER_Y_MARGIN;
      for (const row of rows) {
        if (!row.length) continue;
        const sorted = [...row].sort((a, b) => a.x - b.x);
        const rLeft = sorted[0].x;
        const rRight = sorted[sorted.length - 1].x1;
        if (
          rLeft >= corridor.lo - MIN_COLUMN_TEXT ||
          rRight <= corridor.hi + MIN_COLUMN_TEXT
        ) {
          continue;
        }
        const hasGap = sorted.some(
          (char, idx) =>
            idx > 0 &&
            sorted[idx - 1].x1 <= corridor.hi + 6 &&
            char.x >= corridor.lo - 4 &&
            char.x - sorted[idx - 1].x1 >=
              Math.max(4, (corridor.hi - corridor.lo) * 0.45),
        );
        if (hasGap) continue;
        const rTop = Math.min(...sorted.map((c) => c.top));
        const rBot = Math.max(...sorted.map((c) => c.bottom));
        if (rBot <= corridor.top + 2 && rBot > paddedTop) {
          paddedTop = Math.min(corridor.top, rBot + 1);
        }
        if (rTop >= corridor.bottom - 2 && rTop < paddedBottom) {
          paddedBottom = Math.max(corridor.bottom, rTop - 1);
        }
      }
      return {
        ...corridor,
        top: paddedTop,
        bottom: paddedBottom,
      };
    })
    .sort((a, b) => a.hi - b.hi);
  const kept: Corridor[] = [];
  for (const corridor of ordered) {
    /**
     * A corridor starting just inside another one's right edge is that column's
     * own indentation - but only if the two cover the same rows. Then they are
     * one gutter: keep the tighter x range, because that is the column's edge,
     * and cover both y ranges, because the column runs through both.
     *
     * The reference list is the case: the body's text starts at 301.7, a
     * reference's label at 308.7 and its continuation at 321.3. Dropping the
     * deeper groups instead of merging them left the reference rows outside every
     * corridor's y range, so those rows were never split and came out as
     * full-width blocks.
     */
    const host = kept.find((other) => {
      if (corridor.lo - other.hi >= NESTED_GUTTER_DISTANCE) {
        return false;
      }
      const overlapY =
        Math.min(other.bottom, corridor.bottom) -
        Math.max(other.top, corridor.top);
      const minSpan = Math.min(
        other.bottom - other.top,
        corridor.bottom - corridor.top,
      );
      // Require substantial vertical overlap (not just touching +/-15pt
      // margins between a table at the top and a two-column body below).
      if (overlapY < Math.min(40, Math.max(16, minSpan * 0.35))) {
        return false;
      }
      // Never let a weaker off-center gap (e.g. a table column) swallow the
      // page's stronger center two-column gutter.
      const corridorCenter = (corridor.lo + corridor.hi) / 2;
      const otherCenter = (other.lo + other.hi) / 2;
      if (
        Math.abs(corridorCenter - pageWidth / 2) <= pageWidth * 0.08 &&
        Math.abs(otherCenter - pageWidth / 2) > pageWidth * 0.08 &&
        corridor.rows >= other.rows
      ) {
        return false;
      }
      return true;
    });
    if (host) {
      host.top = Math.min(host.top, corridor.top);
      host.bottom = Math.max(host.bottom, corridor.bottom);
      host.rows = Math.max(host.rows, corridor.rows);
      continue;
    }
    kept.push(corridor);
  }

  return kept.sort((a, b) => a.lo - b.lo);
}

// A journal masthead can share one gap with a small grid much farther
// down the page. Do not extend that grid through a title and abstract.
function trimIsolatedHeaderGap(rows: TextChar[][], gap: Corridor): Corridor {
  if (gap.top > 75 || gap.bottom - gap.top < 180 || gap.rows < 5) return gap;
  const support: number[] = [];
  for (const row of rows) {
    if (row.length < 2 || row[0].top < gap.top || row[0].top > gap.bottom)
      continue;
    const sorted = [...row].sort((a, b) => a.x - b.x);
    if (
      sorted.some(
        (c, i) => i > 0 && sorted[i - 1].x1 <= gap.lo + 2 && c.x >= gap.hi - 2,
      )
    ) {
      support.push(row[0].top);
      if (support.length === 3) break;
    }
  }
  for (let i = 1; i < support.length; i++) {
    if (
      support[i] - support[i - 1] > 120 &&
      rows.some(
        (row) =>
          row.length &&
          row[0].top > support[i - 1] &&
          row[0].top < support[i] &&
          row.some((c) => c.x < gap.lo - 12) &&
          row.some((c) => c.x1 > gap.hi + 12),
      )
    ) {
      return { ...gap, top: support[i] - GUTTER_Y_MARGIN };
    }
  }
  return gap;
}

/**
 * A word boundary is not necessarily white space. With individually encoded
 * glyphs virtually every line could otherwise support a document-wide gutter,
 * including a full-width abstract on the first page of a two-column paper.
 */
function hasClearGutter(
  rows: TextChar[][],
  g: Omit<Corridor, "rows">,
): boolean {
  const mid = (g.hi + g.lo) / 2;
  let spans = 0;
  let clear = 0;
  for (const row of rows) {
    if (!row.length || row[0].top < g.top || row[0].top > g.bottom) continue;
    let left = -Infinity;
    let right = Infinity;
    for (const char of row) {
      if ((char.x + char.x1) / 2 < mid) left = Math.max(left, char.x1);
      else right = Math.min(right, char.x);
    }
    if (!Number.isFinite(left) || !Number.isFinite(right)) continue;
    spans++;
    if (
      left <= mid + 1 &&
      right >= mid - 1 &&
      right - left >= Math.max(4, (g.hi - g.lo) * 0.6)
    )
      clear++;
  }
  return spans < 6 || clear >= spans * (g.hi - g.lo >= 24 ? 0.45 : 0.68);
}

/**
 * How the rows inside a corridor's band read against it.
 *
 * A row *agrees* when it sits wholly on one side of the corridor, or when it has
 * a gap that spans it. A row whose text runs straight through the corridor with
 * no break does not: that row is one the corridor would wrongly cut. Used to
 * admit a corridor that fewer than MIN_GUTTER_ROWS rows produced a gap for but
 * whose surrounding band still reads as two columns, and to reject one the rest
 * of its band contradicts (see corridorOfGroup).
 */
function corridorAgreement(
  rows: TextChar[][],
  top: number,
  bottom: number,
  lo: number,
  hi: number,
): { agree: number; band: number } {
  let agree = 0;
  let band = 0;
  for (const row of rows) {
    if (!row.length) {
      continue;
    }
    const rowTop = row[0].top;
    if (rowTop < top || rowTop > bottom) {
      continue;
    }
    band++;
    const sorted = [...row].sort((a, b) => a.x - b.x);
    const left = sorted[0].x;
    const right = sorted[sorted.length - 1].x1;
    if (
      right <= lo + GUTTER_EDGE_TOLERANCE ||
      left >= hi - GUTTER_EDGE_TOLERANCE
    ) {
      agree++;
      continue;
    }
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i - 1].x1 <= hi + 0.5 && sorted[i].x >= lo - 0.5) {
        agree++;
        break;
      }
    }
  }
  return { agree, band };
}

/**
 * Index at which a row is split at a corridor, or -1 when the row does not cross
 * it, or sits in a different band of the page.
 *
 * The cut is placed at a *boundary between two runs of text* - the same
 * boundaries `makeLine` would join with a space - rather than at the corridor's
 * edge. A row's text does not have to stop neatly at the gutter: the left
 * column's line may end inside it, and the right column's line may start with a
 * formula fragment well past it ("∑Nk" at 351 against a gutter at 294-311). What
 * matters is that the two runs are on opposite sides of the gutter and that the
 * space between them is wider than this row's own word spacing, which is what
 * distinguishes a row that merges two columns from a justified full-width line.
 *
 * The vertical gate matters too: a cover's highlights box is one wide column, so
 * a row of it can span the x range where the article-info/abstract gutter sits
 * further down the page. Splitting it there would have cut "Pattern formation
 * inspired from macroscopic ..." into two unrelated halves.
 */
function splitIndexAt(row: TextChar[], corridor: Corridor): number {
  const top = Math.min(...row.map((char) => char.top));
  if (top < corridor.top || top > corridor.bottom) {
    return -1;
  }
  const fontSize = row[0].fontSize;
  /**
   * A boundary only counts if the space there is at least as wide as the gutter
   * the rows agreed on.
   *
   * That bound is what keeps justified text out of the split, and it is enough:
   * the corridor is the white space every supporting row has in common, so for
   * those rows the space at the corridor is at least as wide as the corridor
   * itself. Word spaces in a full-width line are a fraction of an em - far below
   * it - even when the PDF reports the line as several items.
   */
  const minimumGap = Math.max(
    1.5,
    fontSize * 0.25,
    (corridor.hi - corridor.lo) * 0.6,
  );
  let best = -1;
  let bestGap = 0;
  for (let index = 1; index < row.length; index++) {
    const gap = row[index].x - row[index - 1].x1;
    if (gap <= minimumGap || gap <= bestGap) {
      continue;
    }
    // The run before the cut belongs to the left column, the run after it to the
    // right one; half a point of slack covers pdf.js' rounding.
    /**
     * PDF text runs can overrun a gutter by the width of the final glyph or
     * hyphen. Allow a small overshoot, but still require a gap wider than normal
     * word spacing, so justified full-width prose is not split at the gutter.
     */
    if (row[index - 1].x1 > corridor.hi + Math.max(12, fontSize * 1.5)) {
      continue;
    }
    if (row[index].x < corridor.lo - 0.5) {
      continue;
    }
    best = index;
    bestGap = gap;
  }
  return best;
}

function makeLine(
  chars: Array<{
    str: string;
    x: number;
    x1: number;
    baseline: number;
    top: number;
    bottom: number;
    fontSize: number;
    fontName: string;
  }>,
): Line {
  chars.sort((a, b) => a.x - b.x);
  const dominantSize = dominantFontSize(chars);
  const bodyBaselines = chars
    .filter((c) => c.fontSize >= dominantSize * 0.85)
    .map((c) => c.baseline)
    .sort((a, b) => a - b);
  const dominantBaseline =
    bodyBaselines.length > 0
      ? bodyBaselines[Math.floor(bodyBaselines.length / 2)]
      : (chars[0]?.baseline ?? 0);
  const isSupCiteChar = (c: TextChar): boolean =>
    c.fontSize < dominantSize * 0.84 &&
    c.baseline < dominantBaseline - dominantSize * 0.16 &&
    /^[\d,\-\u2013\u2014\s]+$/.test(c.str.trim()) &&
    /\d/.test(c.str);

  let text = "";
  let previousEnd: number | null = null;
  let mathFont = false;
  let minSize = Number.POSITIVE_INFINITY;
  let maxSize = 0;
  for (let ci = 0; ci < chars.length; ci++) {
    const char = chars[ci];
    if (previousEnd !== null) {
      const gap = char.x - previousEnd;
      // pdf.js usually keeps spaces in `str`; this only repairs the gaps it
      // drops, which is what produced "atScienceDirect" from the flat text.
      if (gap > char.fontSize * 0.25 && !text.endsWith(" ")) {
        text += " ";
      }
    }
    // Preserve superscript numeric citations (e.g. "Ising model42" -> "Ising model[^42]")
    // when immediately following a multi-letter word or closing punctuation.
    if (
      isSupCiteChar(char) &&
      /(?:[A-Za-z]{2,}|[)"'”’\].,;:])$/.test(text.trimEnd())
    ) {
      let cite = char.str.trim();
      let endIdx = ci;
      while (
        endIdx + 1 < chars.length &&
        chars[endIdx + 1].fontSize < dominantSize * 0.84 &&
        chars[endIdx + 1].baseline < dominantBaseline - dominantSize * 0.16 &&
        /^[\d,\-\u2013\u2014\s]+$/.test(chars[endIdx + 1].str.trim()) &&
        chars[endIdx + 1].x - chars[endIdx].x1 <= dominantSize * 0.5
      ) {
        endIdx++;
        cite += chars[endIdx].str.trim();
      }
      text = text.trimEnd() + `[^${cite}]`;
      previousEnd = chars[endIdx].x1;
      for (let k = ci; k <= endIdx; k++) {
        minSize = Math.min(minSize, chars[k].fontSize);
        maxSize = Math.max(maxSize, chars[k].fontSize);
      }
      ci = endIdx;
      continue;
    }
    text += char.str;
    previousEnd = char.x1;
    if (MATH_FONT.test(char.fontName)) {
      mathFont = true;
    }
    minSize = Math.min(minSize, char.fontSize);
    maxSize = Math.max(maxSize, char.fontSize);
  }
  /**
   * The font the line is *mostly* set in, weighted by the text each glyph
   * contributes.
   *
   * Weighed by characters rather than taken from the first glyph so that a
   * sentence carrying an italic term or a bold word still reports the body font:
   * only a line whose bulk is the other face - a run-in heading - changes it.
   */
  const fontWeights = new Map<string, number>();
  for (const char of chars) {
    fontWeights.set(
      char.fontName,
      (fontWeights.get(char.fontName) ?? 0) + char.str.length,
    );
  }
  let dominantFont = chars[0]?.fontName ?? "";
  let dominantFontWeight = -1;
  for (const [name, weight] of fontWeights) {
    if (weight > dominantFontWeight) {
      dominantFontWeight = weight;
      dominantFont = name;
    }
  }
  // Detect run-in bold lead-in headings at the start of a paragraph line, e.g.
  // "Active Ornstein–Uhlenbeck particle. Differing from..." where the opening
  // phrase uses a distinct font from the rest of the line and ends with '.' or ':'.
  let leadInFont: string | undefined;
  if (
    chars.length >= 2 &&
    chars[0].fontName &&
    chars[0].fontName !== dominantFont
  ) {
    const startFont = chars[0].fontName;
    let leadText = "";
    let endsLead = false;
    for (let i = 0; i < chars.length; i++) {
      const c = chars[i];
      if (c.fontName === startFont) {
        leadText += c.str;
        if (/[.:]\s*$/.test(leadText)) {
          const restText = chars
            .slice(i + 1)
            .map((x) => x.str)
            .join("")
            .trim();
          if (
            restText.length >= 6 &&
            leadText.trim().length >= 3 &&
            leadText.trim().length <= 64
          ) {
            endsLead = true;
          }
          break;
        }
      } else {
        break;
      }
    }
    if (endsLead) {
      leadInFont = startFont;
    }
  }
  // Detect a leading drop cap (single uppercase letter >= 1.6x dominant font
  // size followed by regular body text on the same row) so it does not inflate
  // the opening line's bottom coordinate across lines 2 and 3.
  const bodyCharsOnLine = chars.filter((c) => c.fontSize < dominantSize * 1.6);
  const firstChar = chars[0];
  const hasDropCap =
    !!firstChar &&
    firstChar.fontSize >= dominantSize * 1.6 &&
    /^[A-Z]$/.test(firstChar.str.trim()) &&
    bodyCharsOnLine.reduce((n, c) => n + c.str.trim().length, 0) >= 6;
  const boxChars = hasDropCap ? bodyCharsOnLine : chars;
  // Collapse long decorative TOC dot leaders ("..........." -> " … ") so
  // dot-filled contents entries stay compact single lines during translation.
  const normalizedText = normalizeSpacedLabel(text)
    .replace(/\.{4,}/g, " … ")
    .replace(/·{4,}/g, " … ")
    .replace(/…{3,}/g, " … ")
    .replace(/\s+/g, " ")
    .trim();
  return {
    top: Math.min(...boxChars.map((c) => c.top)),
    bottom: Math.max(...boxChars.map((c) => c.bottom)),
    x0: Math.min(...chars.map((c) => c.x)),
    x1: Math.max(...chars.map((c) => c.x1)),
    fontSize: dominantSize,
    text: normalizedText,
    mathFont,
    fontName: dominantFont,
    // Sub- and superscripts sit at roughly 70% of the base size; ordinary
    // mixed prose (e.g. a footnote marker) does not cluster enough small
    // glyphs to trip this.
    mixedSizes: maxSize > 0 && minSize < maxSize * 0.72,
    leadInFont,
    dropCapRight: hasDropCap ? firstChar.x1 : undefined,
    dropCapBottom: hasDropCap ? firstChar.bottom : undefined,
    inlineFormulas: findInlineFormulaRuns(chars),
  };
}

/**
 * Locates inline formula glyph runs inside a prose line.
 *
 * A formula is not "any Latin character": variables use the same alphabet as
 * prose. The reliable signals here are symbol glyphs/operators, math-font runs,
 * and script-sized glyphs attached to them. A function word immediately before
 * such a script (`rank` + subscript `3`) is included as part of the formula.
 */
export function findInlineFormulaRuns(chars: TextChar[]): InlineFormulaRun[] {
  if (chars.length < 2) {
    return [];
  }
  const sorted = splitMixedFormulaItems(chars).sort((a, b) => a.x - b.x);
  const bodySize = dominantFontSize(sorted);
  const hasArtifact = (text: string): boolean => {
    for (const char of text) {
      const code = char.codePointAt(0) ?? 0;
      if (
        code <= 0x1f ||
        (code >= 0x7f && code <= 0x9f) ||
        (code >= 0xbc && code <= 0xbe) ||
        [0xd0, 0xde, 0xf0, 0xfe, 0xff, 0x2044].includes(code)
      ) {
        return true;
      }
    }
    return false;
  };
  const fontWeights = new Map<string, number>();
  for (const char of sorted) {
    fontWeights.set(
      char.fontName,
      (fontWeights.get(char.fontName) ?? 0) + char.str.length,
    );
  }
  const dominantFont = [...fontWeights].sort((a, b) => b[1] - a[1])[0]?.[0];
  const mathFonts = new Set(
    sorted
      .filter(
        (char) =>
          MATH_FONT.test(char.fontName) ||
          hasArtifact(char.str) ||
          (hasMathSymbol(char.str) && char.fontName !== dominantFont),
      )
      .map((char) => char.fontName),
  );
  const bodyBaselines = sorted
    .filter((char) => char.fontSize >= bodySize * 0.85)
    .map((char) => char.baseline)
    .sort((a, b) => a - b);
  const dominantBaseline =
    bodyBaselines.length > 0
      ? bodyBaselines[Math.floor(bodyBaselines.length / 2)]
      : sorted[0].baseline;
  const isSuperscriptCitation = (char: TextChar): boolean =>
    char.fontSize < bodySize * 0.84 &&
    char.baseline < dominantBaseline - bodySize * 0.16 &&
    /^[\d,\-\u2013\u2014\s]{1,12}$/.test(char.str.trim());
  const isSmall = (char: TextChar) =>
    !isSuperscriptCitation(char) &&
    (char.fontSize < bodySize * 0.72 ||
      (char.fontSize < bodySize * 0.84 &&
        Math.abs(char.baseline - dominantBaseline) >= bodySize * 0.14));
  const isMath = (char: TextChar) =>
    !isSuperscriptCitation(char) &&
    (mathFonts.has(char.fontName) ||
      hasMathSymbol(char.str) ||
      hasArtifact(char.str));
  const isKnownFunction = (char: TextChar): boolean =>
    /^(?:rank|det|trace|argmin|argmax)$/i.test(char.str.trim());
  const isFormulaAtom = (from: TextChar, char: TextChar): boolean => {
    const compact = char.str.replace(/\s+/g, "");
    return (
      isMath(char) ||
      isSmall(char) ||
      /^[0-9,.]+$/.test(compact) ||
      (compact.length === 1 &&
        (/[()[\]{}|,.;:+\-\u2212=<>]/.test(compact) ||
          /[A-Z0-9]/.test(compact) ||
          (char.fontName === from.fontName && /[A-Za-z0-9]/u.test(compact))))
    );
  };
  const canBridge = (
    from: TextChar,
    to: TextChar,
    direction: "left" | "right",
  ): boolean => {
    const gap = direction === "left" ? from.x - to.x1 : to.x - from.x1;
    if (gap > Math.max(from.fontSize, to.fontSize) * 0.8) {
      return false;
    }
    if (isFormulaAtom(from, to)) {
      return true;
    }
    if (
      direction === "left" &&
      (isSmall(from) ||
        (isKnownFunction(to) && /[()[\]{}]/.test(from.str.trim()))) &&
      /^[A-Za-z]{2,10}$/.test(to.str.trim())
    ) {
      return true;
    }
    if (
      direction === "left" &&
      isMath(from) &&
      /^(?:rank|det|trace|argmin|argmax)\s+[A-Z]$/i.test(to.str.trim())
    ) {
      return true;
    }
    if (from.fontName !== to.fontName && !isMath(to) && !isSmall(to)) {
      return false;
    }
    return false;
  };

  const runs: InlineFormulaRun[] = [];
  const used = new Set<TextChar>();
  for (let seed = 0; seed < sorted.length; seed++) {
    const startChar = sorted[seed];
    const next = sorted[seed + 1];
    const nextAfterScript = sorted[seed + 2];
    const functionSeed =
      isKnownFunction(startChar) &&
      ((next?.str.trim() === "(" &&
        next.x - startChar.x1 <= startChar.fontSize * 0.8) ||
        (next &&
          isSmall(next) &&
          nextAfterScript?.str.trim() === "(" &&
          nextAfterScript.x - next.x1 <= startChar.fontSize * 0.8));
    if (used.has(startChar) || (!isMath(startChar) && !functionSeed)) {
      continue;
    }
    let start = seed;
    let end = seed;
    while (
      start > 0 &&
      !used.has(sorted[start - 1]) &&
      canBridge(sorted[start], sorted[start - 1], "left")
    ) {
      start--;
    }
    while (
      end + 1 < sorted.length &&
      !used.has(sorted[end + 1]) &&
      canBridge(sorted[end], sorted[end + 1], "right")
    ) {
      end++;
    }
    while (start < end && /^[,.;:]$/.test(sorted[start].str.trim())) {
      start++;
    }
    while (end > start && /^[,.;:]$/.test(sorted[end].str.trim())) {
      end--;
    }
    const runChars = sorted.slice(start, end + 1);
    if (runChars.length < 2) {
      continue;
    }
    let text = "";
    let previousEnd: number | null = null;
    for (let index = 0; index < runChars.length; index++) {
      const char = runChars[index];
      const previous = runChars[index - 1];
      if (
        previousEnd !== null &&
        char.x - previousEnd > char.fontSize * 0.25 &&
        !text.endsWith(" ") &&
        !isMath(char) &&
        !isSmall(char) &&
        !(previous && (isMath(previous) || isSmall(previous)))
      ) {
        text += " ";
      }
      text += char.str;
      previousEnd = char.x1;
    }
    text = stripPdfGlyphArtefacts(text).replace(/\s+/g, " ").trim();
    if (!text) {
      continue;
    }
    // Never extract plain English acronyms/words (e.g. "AOUP", "AOUPs",
    // "LSTM", "GAT", "MLP") as raster formula patches.
    if (/^[A-Za-z]{2,12}$/.test(text) && !runChars.some((c) => isSmall(c))) {
      continue;
    }
    const left = Math.min(...runChars.map((char) => char.x));
    const top = Math.min(...runChars.map((char) => char.top));
    const right = Math.max(...runChars.map((char) => char.x1));
    const bottom = Math.max(...runChars.map((char) => char.bottom));
    const base = runChars.reduce((best, char) =>
      char.fontSize > best.fontSize ? char : best,
    );
    runs.push({
      text,
      baseline: base.baseline,
      glyphs: runChars.map((char) => ({
        text: char.str,
        font: char.fontName,
        size: Math.round(char.fontSize * 100) / 100,
        x: Math.round((char.x - left) * 100) / 100,
        y: Math.round((char.baseline - top) * 100) / 100,
        width: Math.round((char.x1 - char.x) * 100) / 100,
      })),
      rect: {
        x: Math.max(0, left - 0.4),
        y: Math.max(0, top - 0.6),
        width: right - left + 0.8,
        height: bottom - top + 1.2,
      },
    });
    for (const char of runChars) {
      used.add(char);
    }
  }
  return mergeAdjacentFormulaRuns(runs);
}

/**
 * Splits mixed text items at word boundaries before formula seeding.
 *
 * pdf.js sometimes returns `= 0, it means that neighbor-` as one item in the
 * body font. The seed then treated every word after the formula as part of the
 * math run and the raster patch covered prose. Proportional sub-item boxes are
 * sufficient here: they are only used to decide formula adjacency.
 */
function splitMixedFormulaItems(chars: TextChar[]): TextChar[] {
  const split: TextChar[] = [];
  for (const char of chars) {
    const parts = char.str.match(/\s+|\S+/g);
    if (!parts || parts.length < 2) {
      split.push(char);
      continue;
    }
    const total = Math.max(1, char.str.length);
    let consumed = 0;
    for (const part of parts) {
      const left = char.x + ((char.x1 - char.x) * consumed) / total;
      consumed += part.length;
      const right = char.x + ((char.x1 - char.x) * consumed) / total;
      split.push({ ...char, str: part, x: left, x1: right });
    }
  }
  return split;
}

/** Joins adjacent formula seeds on one baseline into one raster-safe patch. */
function mergeAdjacentFormulaRuns(
  runs: InlineFormulaRun[],
): InlineFormulaRun[] {
  const merged: InlineFormulaRun[] = [];
  for (const run of [...runs].sort((a, b) => {
    const topDiff = a.rect.y - b.rect.y;
    return Math.abs(topDiff) <= 1.5 ? a.rect.x - b.rect.x : topDiff;
  })) {
    const previous = merged[merged.length - 1];
    const gap = previous
      ? run.rect.x - (previous.rect.x + previous.rect.width)
      : Number.POSITIVE_INFINITY;
    if (
      previous &&
      Math.abs(previous.baseline - run.baseline) <= 1.2 &&
      gap >= -1 &&
      gap <= 2.5
    ) {
      const left = Math.min(previous.rect.x, run.rect.x);
      const top = Math.min(previous.rect.y, run.rect.y);
      const right = Math.max(
        previous.rect.x + previous.rect.width,
        run.rect.x + run.rect.width,
      );
      const bottom = Math.max(
        previous.rect.y + previous.rect.height,
        run.rect.y + run.rect.height,
      );
      previous.text = `${previous.text}${gap > 0.4 ? " " : ""}${run.text}`;
      previous.rect = {
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
      };
      previous.glyphs = [...(previous.glyphs ?? []), ...(run.glyphs ?? [])];
      continue;
    }
    const copy = { ...run, rect: { ...run.rect } };
    const caret = copy.glyphs?.find((glyph) => glyph.text === "^");
    if (caret && /^\^/.test(copy.text)) {
      // The base variable immediately before a hat is often reported as a
      // separate font run. Include it so the raster patch cannot show a hat
      // floating without its x/v.
      const extension = Math.min(6, caret.size * 0.9);
      copy.rect.x = Math.max(0, copy.rect.x - extension);
      copy.rect.width += extension;
    }
    merged.push(copy);
  }
  for (const run of merged) {
    run.text = stripPdfGlyphArtefacts(run.text).replace(/\s+/g, " ").trim();
  }
  return merged;
}

interface ColumnZone {
  lo: number;
  hi: number;
  zoneTop: number;
  zoneBottom: number;
}

/**
 * True when a line spans substantially across a corridor (e.g. a full-width
 * title, abstract, figure caption, or footer), as opposed to a column line
 * that merely overruns its gutter by a glyph or hyphen.
 */
function crossesCorridor(
  line: Line,
  corridor: { lo: number; hi: number },
): boolean {
  return (
    line.x0 < corridor.lo - MIN_COLUMN_TEXT &&
    line.x1 > corridor.hi + MIN_COLUMN_TEXT
  );
}

/**
 * Projects each detected gutter corridor upward and downward until a spanning
 * barrier line or a different corridor band is reached.
 *
 * Why: asymmetric journal layouts (Wiley, Elsevier, Nature, PLOS) often pair a
 * short left metadata sidebar with a tall right abstract or body column. Once
 * the sidebar ends halfway down the page, rows below it have no left-column
 * text and therefore stop generating gutter gaps, yet the right column keeps
 * running at the exact same x offset. Extending the corridor down to the next
 * full-width barrier (such as a footer) keeps every line of that column —
 * including short paragraph tails and headings like KEYWORDS — in the same
 * column instead of splitting them across `pageWidth / 2`.
 */
export function buildColumnZones(
  lines: Line[],
  corridors: Corridor[],
): ColumnZone[] {
  if (!corridors.length) {
    return [];
  }
  const sortedLines = [...lines].sort((a, b) => a.top - b.top);
  return corridors.map((corridor) => {
    const conflictingBands = corridors.filter(
      (other) =>
        other !== corridor &&
        (other.lo > corridor.hi + NESTED_GUTTER_DISTANCE ||
          other.hi < corridor.lo - NESTED_GUTTER_DISTANCE),
    );
    let zoneTop = corridor.top;
    let zoneBottom = corridor.bottom;

    // Extend downward through single-sided continuation lines until a crossing
    // line, another corridor band, or a large empty break stops us.
    for (const line of sortedLines) {
      if (line.bottom <= zoneBottom) {
        continue;
      }
      if (crossesCorridor(line, corridor)) {
        break;
      }
      if (
        conflictingBands.some(
          (other) => line.bottom >= other.top && line.top <= other.bottom,
        )
      ) {
        break;
      }
      const gap = line.top - zoneBottom;
      if (gap > Math.max(48, line.fontSize * 5)) {
        break;
      }
      zoneBottom = Math.max(zoneBottom, line.bottom);
    }

    // Extend upward conservatively so column headings right above the first
    // dual-side row stay in the same column without swallowing full titles.
    const bandLines = sortedLines.filter(
      (line) => line.bottom >= corridor.top && line.top <= corridor.bottom,
    );
    const bandFontSize = bandLines.length ? dominantFontSize(bandLines) : 10;
    for (let i = sortedLines.length - 1; i >= 0; i--) {
      const line = sortedLines[i];
      if (line.top >= zoneTop) {
        continue;
      }
      if (crossesCorridor(line, corridor)) {
        break;
      }
      if (line.fontSize > bandFontSize + 1.5) {
        break;
      }
      if (
        conflictingBands.some(
          (other) => line.bottom >= other.top && line.top <= other.bottom,
        )
      ) {
        break;
      }
      const gap = zoneTop - line.bottom;
      if (gap > Math.max(24, line.fontSize * 2.5)) {
        break;
      }
      zoneTop = Math.min(zoneTop, line.top);
    }

    return {
      lo: corridor.lo,
      hi: corridor.hi,
      zoneTop,
      zoneBottom,
    };
  });
}

/**
 * Assigns a line to its column slot using the actual gutter corridors active
 * at that line's vertical band (0 = leftmost column, 1 = second column, ...,
 * -1 = full-width / single-column).
 *
 * Never assumes a symmetric 50% split: asymmetric journal layouts (e.g. 25%
 * sidebar + 75% abstract) have their gutter around 25-30%, where a `pageWidth
 * / 2` midpoint previously split every paragraph's short final line into a
 * different column from its body.
 */
export function assignColumn(
  line: Line,
  zones: ColumnZone[],
  pageWidth: number,
): number {
  if (!zones.length) {
    return -1;
  }
  const active = zones
    .filter(
      (zone) => line.bottom >= zone.zoneTop && line.top <= zone.zoneBottom,
    )
    .sort((a, b) => a.lo - b.lo);
  if (!active.length) {
    return -1;
  }
  if (
    active.some((zone) => crossesCorridor(line, zone)) ||
    (line.x0 < pageWidth * 0.12 && line.x1 > pageWidth * 0.88)
  ) {
    return -1;
  }
  const center = (line.x0 + line.x1) / 2;
  let slot = 0;
  for (const zone of active) {
    const mid = (zone.lo + zone.hi) / 2;
    if (line.x0 >= zone.lo - 4 || center >= mid) {
      slot++;
    }
  }
  return slot;
}

/**
 * The type size most of a column's lines are set in - its body size.
 *
 * A mode rather than a maximum or a median: headings are larger and captions
 * smaller, and comparing a line against either would call half the column a
 * fragment.
 *
 * Also used per line (over its glyphs) so that one oversized glyph cannot set
 * the line's size. A journal's drop cap - a paragraph's first letter set two or
 * three times the body size - otherwise made the line it opens three times the
 * size of the sentence it starts, which split the paragraph and drew its
 * translation at the wrong scale.
 */
function dominantFontSize(
  items: Array<{ fontSize: number; str?: string; text?: string }>,
): number {
  const counts = new Map<number, number>();
  for (const item of items) {
    const size = Math.round(item.fontSize * 10) / 10;
    // Weight by character length when available so a 1-character drop cap
    // ("I" at 29pt) never ties with a 55-character body run (10pt) on the same
    // row and inflates the entire paragraph's font size.
    const raw = item.str ?? item.text;
    const weight =
      typeof raw === "string" ? Math.max(1, raw.replace(/\s+/g, "").length) : 1;
    counts.set(size, (counts.get(size) ?? 0) + weight);
  }
  let best = items[0]?.fontSize ?? 10;
  let bestCount = -1;
  for (const [size, count] of counts) {
    if (count > bestCount || (count === bestCount && size > best)) {
      best = size;
      bestCount = count;
    }
  }
  return best;
}

/**
 * A line that carries no prose of its own.
 *
 * Two shapes produce one: a line set well below the body size is a sub- or
 * superscript pulled onto its own baseline ("k" under a variable, "k=1" under
 * a sum), and a short wordless run is a symbol fragment (the "1" and "T" of a
 * stacked fraction, a bare equation number). Neither is a block: the first is
 * a fragment of a sentence, the second of an equation.
 */
function isFragmentLine(
  line: Line,
  bodyFontSize: number,
  pageBodyFontSize = bodyFontSize,
): boolean {
  const compact = line.text.replace(/\s+/gu, "");
  if (!compact) {
    return true;
  }
  // Standalone ORCID vector badge glyphs ("ID", "ID ID") next to author names.
  if (/^(?:iD|ID)(?:\s+(?:iD|ID))*$/.test(line.text.trim())) {
    return true;
  }
  // pdf.js sometimes exposes a square-root radical extender glyph's internal
  // ligature sequence as text (pffiffi, qffiffi, rffiffi, sffiffi, vffiffi,
  // 2sffiffi, 3pffiffi).
  if (
    /^[a-z]?[fi]{6,}$/i.test(compact) ||
    /^(?:[\d.,+-]*[a-z])?(?:f{1,2}i){2,}[fi]*$/i.test(compact) ||
    (/ffiffi/i.test(compact) && !hasNaturalLanguageClause(line.text))
  ) {
    return true;
  }
  // Pure delimiters / stretchy parentheses / brackets (e.g. "( ( ( )) ( ( )) )"
  // above tall display equations) or short pure-numeric/punctuation fragments
  // (e.g. "(0)1 0") are never prose paragraphs.
  if (
    !/[\p{L}\p{N}]/u.test(compact) ||
    (!/\p{L}/u.test(compact) && compact.length <= 8)
  ) {
    return true;
  }
  // Detached Unicode math-decoration scraps (e.g. norm bars "⃦⃦⃦ ⃦⃦⃦ 2 ⃦⃦⃦ ⃦⃦⃦"
  // or tall presentation delimiters with a lone exponent digit).
  if (!/\p{L}/u.test(compact) && (compact.match(/\p{N}/gu) ?? []).length <= 2) {
    let mathDecorCount = 0;
    for (const ch of compact) {
      const cp = ch.codePointAt(0) ?? 0;
      if (
        cp === 0x20e6 ||
        cp === 0x2016 ||
        cp === 0x2211 ||
        cp === 0x222b ||
        cp === 0x221a ||
        cp === 0x27e8 ||
        cp === 0x27e9 ||
        (cp >= 0xfe00 && cp <= 0xfe19)
      ) {
        mathDecorCount++;
      }
    }
    if (mathDecorCount >= 2) {
      return true;
    }
  }
  const refFontSize = Math.max(bodyFontSize, pageBodyFontSize);
  if (
    line.fontSize < bodyFontSize * FRAGMENT_FONT_SHARE ||
    (line.fontSize < refFontSize * 0.65 && compact.length <= 8)
  ) {
    // Only discard short sub/superscript or symbol scraps — never drop real
    // small-type headings/labels such as "KEYWORDS", footnotes, or metadata lines.
    if (compact.length <= 10 && !/^[A-Za-z]{5,}$/.test(compact)) {
      return true;
    }
    // Detached multi-term math subscript rows (e.g. "i self i pair i j (4)",
    // "1 2 n i i,1 i,2 i,k", "ij ij ij"): every token is short (<= 4 chars),
    // no sentence punctuation, and at least one 1–2 char math index token.
    const tokens = line.text.trim().split(/\s+/).filter(Boolean);
    if (
      tokens.length >= 2 &&
      !SENTENCE_END.test(line.text.trim()) &&
      tokens.every((t) => t.length <= 4) &&
      tokens.some((t) => /^[A-Za-z0-9,]{1,2}$/.test(t))
    ) {
      return true;
    }
    return false;
  }
  // Keep wrapped unit/closing-paren tails such as "8 GB)", "5 m.", "20%)."
  if (/^\d+(?:\.\d+)?\s*[A-Za-z]{1,2}[).,;:!?]+$/.test(line.text.trim())) {
    return false;
  }
  return compact.length <= FRAGMENT_MAX_CHARS && !/[A-Za-z]{3,}/.test(compact);
}

/**
 * True when a line should be kept verbatim and never translated.
 *
 * The gate in front of the glyph tests is what a math-dense paper needs: an
 * inline symbol, a math font on one variable, or a sub/superscript used to be
 * enough on its own, so sentences like "where T is the total number of time
 * steps" were never sent for translation. A line that reads as a sentence is
 * prose however much mathematics rides on it; a display equation does not read
 * as one, so it stays verbatim.
 */
function isFormulaLine(
  line: Line,
  range: { left: number; right: number } | undefined,
): boolean {
  // Pure delimiter / stretched bracket / norm-bar rows with zero letters or
  // digits (e.g. "( ) ∥ ∥") belong to `isFragmentLine` so they merge into an
  // adjacent display equation or drop cleanly when sitting inside prose.
  if (!/[\p{L}\p{N}]/u.test(line.text)) {
    return false;
  }
  if (
    looksLikeMultiAssignment(line.text) ||
    looksLikeOptimizationEquation(line.text) ||
    looksLikeNumberedEquation(line.text)
  ) {
    return true;
  }
  const proseLead = startsWithNaturalWordEquation(line.text);
  if (looksLikeSymbolOnlyEquation(line.text) && !proseLead) {
    return true;
  }
  if (proseLead && hasMathSymbol(line.text)) {
    return false;
  }
  if (looksLikeProseLine(line.text) || hasNaturalLanguageClause(line.text)) {
    return false;
  }
  // This inline formula is followed by a real prose word and starts at the
  // column edge, so it continues the implementation paragraph.
  if (/respectively/i.test(line.text) && range && line.x0 <= range.left + 3) {
    return false;
  }
  return (
    line.mathFont ||
    looksLikeFormula(line.text) ||
    looksLikeSymbolText(line.text) ||
    // Inline sub/superscripts plus a math character: the size jump is what the
    // text heuristics cannot see on glyph-coded PDFs.
    (line.mixedSizes && hasMathSymbol(line.text)) ||
    (isStandaloneCentered(line, range) && hasMathSymbol(line.text))
  );
}

function groupBlocks(
  lines: Line[],
  pageWidth: number,
  _pageHeight: number,
  corridors: Corridor[],
  tables: TableRegion[],
  figures: BlockRect[],
  rowDividerBands: ZebraGroup[] = [],
  images: BlockRect[] = [],
): PageBlock[] {
  /**
   * A table's rows are not prose. They are pulled out here and replaced by one
   * block, so the original table stays as printed and no cell is ever sent to
   * the model on its own.
   */
  const prose = lines.filter(
    (line) =>
      !tables.some((table) => {
        const horizontallyInTable =
          line.x1 >= table.rect.x - 4 &&
          line.x0 <= table.rect.x + table.rect.width + 4;
        if (!horizontallyInTable) {
          return false;
        }
        if (table.rowTops.includes(Math.round(line.top * 10) / 10)) {
          return true;
        }
        const centerY = (line.top + line.bottom) / 2;
        return (
          centerY >= table.rect.y - 2 &&
          centerY <= table.rect.y + table.rect.height + 2
        );
      }),
  );
  const initialZones = buildColumnZones(prose, corridors);
  const tableRects = tables.map((t) => t.rect);
  const captionResult = collectCaptionBlocks(
    prose,
    figures,
    initialZones,
    corridors,
    pageWidth,
    tableRects,
  );
  const nonCaptionProse = prose.filter(
    (line) => !captionResult.lines.has(line),
  );
  const allPageLinesSorted = [...prose].sort((a, b) => a.top - b.top);
  const columnZones = buildColumnZones(nonCaptionProse, corridors);
  /**
   * Dominant body font across the page's prose, weighted by character count.
   * Used so a short regular-font paragraph right above a bold heading is never
   * mislabelled as bold itself.
   */
  const pageFontWeights = new Map<string, number>();
  for (const line of nonCaptionProse) {
    if (!line.fontName) {
      continue;
    }
    pageFontWeights.set(
      line.fontName,
      (pageFontWeights.get(line.fontName) ?? 0) + line.text.length,
    );
  }
  let pageBodyFont = "";
  let pageBodyFontWeight = -1;
  for (const [name, weight] of pageFontWeights) {
    if (weight > pageBodyFontWeight) {
      pageBodyFontWeight = weight;
      pageBodyFont = name;
    }
  }
  /**
   * Lines are grouped *per column*.
   *
   * Walking them in page order instead looks equivalent but is not: rows of a
   * two-column page alternate left, right, left, right, so every line appears to
   * switch column and each one becomes its own block - which is how a page ended
   * up with 122 blocks instead of a dozen paragraphs.
   */
  const byColumn = new Map<number, Line[]>();
  for (const line of nonCaptionProse) {
    const column = assignColumn(line, columnZones, pageWidth);
    const bucket = byColumn.get(column);
    if (bucket) {
      bucket.push(line);
    } else {
      byColumn.set(column, [line]);
    }
  }

  /**
   * Horizontal extent of each column, used to recognise equations by their
   * shape as well as by their characters.
   *
   * An equation is typically set on its own line and centred, which is visible
   * as generous margins on both sides; prose starts at the column's left edge.
   * Combined with a mathematical symbol, that identifies equations whose text
   * would otherwise look like an ordinary (if odd) sentence.
   */
  const columnRanges = new Map<number, { left: number; right: number }>();
  for (const [column, columnLines] of byColumn) {
    columnRanges.set(column, {
      left: Math.min(...columnLines.map((line) => line.x0)),
      right: Math.max(...columnLines.map((line) => line.x1)),
    });
  }

  const pageBodyFontSize = nonCaptionProse.length
    ? dominantFontSize(nonCaptionProse)
    : 10;
  const blocks: PageBlock[] = [...captionResult.blocks];
  for (const [column, columnLines] of byColumn) {
    columnLines.sort((a, b) => a.top - b.top);
    /** Horizontal extent of this column, used to clamp and to detect breaks. */
    const columnRange = columnRanges.get(column);
    const bodyFontSize = dominantFontSize(columnLines);
    /**
     * Classify every line, then take the mathematics out as *regions*.
     *
     * A run of adjacent formula / fragment lines that holds at least one
     * formula is one formula block: the stacked fraction ("1" over "T"), a
     * sum's "k=1" and a bare "(2)" are parts of the equation they sit in, and
     * reading them as prose sent them to the model on their own and drew the
     * result over the equation. Fragments that sit inside prose instead join
     * that prose, so a subscript no longer cuts a sentence into pieces.
     */
    const isFormula = columnLines.map((line) =>
      isFormulaLine(line, columnRange),
    );
    const isFragment = columnLines.map(
      (line, index) =>
        !isFormula[index] &&
        isFragmentLine(line, bodyFontSize, pageBodyFontSize),
    );
    const inMathRegion = columnLines.map(() => false);
    for (let index = 0; index < columnLines.length; ) {
      if (!isFormula[index] && !isFragment[index]) {
        index++;
        continue;
      }
      let end = index;
      let hasFormula = false;
      while (end < columnLines.length && (isFormula[end] || isFragment[end])) {
        if (end > index) {
          const gap = columnLines[end].top - columnLines[end - 1].bottom;
          const maxGap =
            Math.max(columnLines[end].fontSize, columnLines[end - 1].fontSize) *
            2;
          if (gap > maxGap) {
            break;
          }
          // Never bridge two separate equations across an intervening prose
          // line from another column track (e.g. a full-width "Hence, summing:"
          // sitting between aligned display equations).
          if (gap > 4) {
            const bridgeLeft = Math.min(
              columnLines[end - 1].x0,
              columnLines[end].x0,
            );
            const bridgeRight = Math.max(
              columnLines[end - 1].x1,
              columnLines[end].x1,
            );
            const blockedByProse = allPageLinesSorted.some(
              (other) =>
                other !== columnLines[end - 1] &&
                other !== columnLines[end] &&
                other.top >= columnLines[end - 1].bottom - 1 &&
                other.bottom <= columnLines[end].top + 1 &&
                Math.min(bridgeRight, other.x1) -
                  Math.max(bridgeLeft, other.x0) >=
                  16 &&
                (looksLikeProseLine(other.text) ||
                  hasNaturalLanguageClause(other.text)),
            );
            if (blockedByProse) {
              break;
            }
          }
          // Do not swallow a trailing accent/diacritic fragment (e.g. overdot
          // `˙` on `ḣ`) that actually belongs to the prose line right below it.
          if (
            hasFormula &&
            isFragment[end] &&
            end + 1 < columnLines.length &&
            !isFormula[end + 1] &&
            !isFragment[end + 1]
          ) {
            const gapToNextProse =
              columnLines[end + 1].top - columnLines[end].bottom;
            if (gapToNextProse <= 4 && gapToNextProse < gap) {
              break;
            }
          }
        }
        hasFormula = hasFormula || isFormula[end];
        end++;
      }
      if (hasFormula) {
        const region = columnLines.slice(index, end);
        for (let i = index; i < end; i++) {
          inMathRegion[i] = true;
        }
        blocks.push({
          kind: "formula",
          text: joinLines(region),
          rect: rectOf(region),
          fontSize: Math.max(...region.map((line) => line.fontSize)),
          indent: 0,
          column,
          inlineFormulas: [],
        });
      }
      index = end;
    }
    let pending: Line[] = [];
    let inTableListSection = false;
    /**
     * Bottom of the last fragment line that was dropped.
     *
     * Dropping a fragment removes a baseline from the column, so the line below
     * it sits roughly *two* line heights under the paragraph's previous line and
     * `regularLeading` would read that as a paragraph break. A citation entry
     * then fell apart into one block per surviving line, which is how the
     * reference list grew. Measuring the leading from the dropped fragment keeps
     * the paragraph whole.
     */
    let droppedBottom: number | null = null;
    const flush = (bold = false) => {
      if (!pending.length) {
        return;
      }
      const rawText = joinLines(pending);
      const verbatim =
        looksLikeNumberedEquation(rawText) ||
        looksLikeMultiAssignment(rawText) ||
        looksLikeSymbolOnlyEquation(rawText) ||
        (!hasNaturalLanguageClause(rawText) &&
          !looksLikeProseLine(rawText) &&
          (looksLikeFormula(rawText) || looksLikeSymbolText(rawText)));
      const rect = rectOf(pending);
      /**
       * Clamp the block to its own column.
       *
       * A line that ends very close to the gutter gives the block a rectangle
       * that reaches into the neighbouring column; translated at that width the
       * text would be drawn over the other column.
       */
      if (columnRange && column !== -1) {
        const right = Math.min(rect.x + rect.width, columnRange.right);
        rect.x = Math.max(rect.x, columnRange.left);
        rect.width = Math.max(8, right - rect.x);
      }
      blocks.push({
        kind: verbatim ? "formula" : "paragraph",
        /**
         * Cleaned after the verbatim decision above, which has to see the
         * mis-mapped codes to recognise a whole block as a symbol font. What is
         * kept for translation carries only the characters that mean something.
         */
        text: stripPdfGlyphArtefacts(rawText).replace(/\s+/g, " ").trim(),
        rect,
        fontSize: Math.max(...pending.map((line) => line.fontSize)),
        bold,
        leadInBold:
          !bold &&
          !!pending[0]?.leadInFont &&
          pending[0].leadInFont !== pageBodyFont,
        /**
         * Measured against the final rectangle, so a block clamped to its column
         * cannot also gain an indent it never had.
         */
        indent: Math.max(0, pending[0].x0 - rect.x),
        column,
        inlineFormulas: pending.flatMap((line) => line.inlineFormulas),
      });
      pending = [];
    };

    for (let index = 0; index < columnLines.length; index++) {
      if (inMathRegion[index]) {
        /**
         * Prose never runs through an equation, and a paragraph that merged
         * across one would have its translation drawn over the equation. The
         * region therefore ends the paragraph, exactly as the formula line did
         * when it was handled inline.
         */
        droppedBottom = null;
        flush();
        continue;
      }
      const line = columnLines[index];
      if (isFragment[index]) {
        /**
         * A fragment inside prose is a sub/superscript glyph or a symbol run
         * the sentence is annotated with, not a thought of its own - the "k"
         * under a variable, the "1"/"2" under β1 and β2. It is left out of the
         * block rather than becoming one: as its own block it was sent to the
         * model as a request ("k", "1 2") and cut the sentence it belongs to
         * into pieces, while inside the paragraph's text it is noise. Nothing
         * is lost on the page - a block with no translation leaves the
         * original pixels in place.
         */
        droppedBottom = line.bottom;
        continue;
      }
      const previous = pending[pending.length - 1];
      if (!previous) {
        droppedBottom = null;
        pending = [line];
        if (/^table\s*[A-Za-z]?\d+\b/i.test(line.text.trim())) {
          inTableListSection = true;
        }
        continue;
      }
      if (/^table\s*[A-Za-z]?\d+\b/i.test(line.text.trim())) {
        inTableListSection = true;
      } else if (
        inTableListSection &&
        line.top - previous.bottom > Math.max(16, previous.fontSize * 2)
      ) {
        // A large vertical gap ends the table list section and returns to body prose.
        inTableListSection = false;
      }
      /**
       * Inside a single-column zebra-striped list table (e.g. pros/cons rows
       * alternating white and gray bands), crossing from one stripe into the
       * next (or between a shaded stripe and an unshaded row) starts a new
       * block so each table item stays distinct and aligns with its own row.
       *
       * Fallback for single-column list tables whose stripes were not emitted
       * as discrete paths: when inside a `TABLE N` list section, a short
       * ragged-right line without a trailing comma followed by a capitalised
       * new item (with slightly wider cell padding) also starts a new row.
       */
      const tableListRowBreak =
        inTableListSection &&
        columnRange !== undefined &&
        Math.abs(line.fontSize - previous.fontSize) <= 0.8 &&
        /^[A-Z]/.test(line.text.trim()) &&
        !/[,;:(/-]$/.test(previous.text.trim()) &&
        (columnRange.right - previous.x1 >
          Math.max(18, previous.fontSize * 2.2) ||
          line.top - previous.bottom > previous.fontSize * 0.42);
      if (
        (rowDividerBands.length &&
          crossesZebraRowBoundary(previous, line, rowDividerBands)) ||
        tableListRowBreak
      ) {
        flush();
        pending = [line];
        droppedBottom = null;
        continue;
      }
      /**
       * A list item starts a block of its own.
       *
       * Highlight boxes on journal covers are one line per bullet; merging them
       * into a single paragraph threw the bullet structure away and the
       * translation was re-flowed as prose ("• A ... • B ..."), which also made
       * the lines collide because four English lines became two Chinese ones.
       */
      if (BULLET_START.test(line.text)) {
        flush();
        pending = [line];
        droppedBottom = null;
        continue;
      }
      // Table-of-contents / list-of-figures lines with collapsed dot leaders
      // (`…`) and a trailing page number are independent single-line entries.
      const isTocEntryLine = (text: string): boolean =>
        /…\s*(?:\d+|[IVXLCDM]+)\s*$/i.test(text.trim());
      if (isTocEntryLine(line.text) || isTocEntryLine(previous.text)) {
        flush();
        pending = [line];
        droppedBottom = null;
        continue;
      }
      // A new Figure/Table caption or an intervening figure/image always breaks
      // the current paragraph so text above and below a figure never merges
      // across the graphic.
      const normalizedLineStart = line.text
        .trim()
        .replace(/[\uFF01-\uFF5E]/g, (ch) =>
          String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
        );
      const crossesInterveningFigure = figures.some((fig) => {
        const figMidY = fig.y + fig.height / 2;
        if (figMidY <= previous.bottom || figMidY >= line.top) {
          return false;
        }
        const ox =
          Math.min(Math.max(previous.x1, line.x1), fig.x + fig.width) -
          Math.max(Math.min(previous.x0, line.x0), fig.x);
        return ox > 12 && fig.height >= 24;
      });
      if (
        crossesInterveningFigure ||
        FIGURE_CAPTION_START.test(normalizedLineStart)
      ) {
        flush();
        pending = [line];
        droppedBottom = null;
        continue;
      }
      /**
       * A numbered item does too. Its marker is the only signal that the prose
       * before it and the prose after it are different points: without it the
       * item's opening line merged into the paragraph above (the intro
       * sentence), so the whole list came out as one run-on paragraph.
       */
      if (
        REFERENCE_MARKER.test(line.text) ||
        (NUMBERED_ITEM_START.test(line.text) &&
          (SENTENCE_END.test(previous.text.trim()) ||
            /[:：]$/.test(previous.text.trim())))
      ) {
        flush();
        pending = [line];
        continue;
      }
      /**
       * A paragraph continues while the leading stays regular. Sentence-ending
       * punctuation is *not* a paragraph break; what breaks a paragraph is extra
       * space between lines or a change of type size (a heading before body text).
       */
      // A larger bold/distinct-font heading (e.g. "3.3. Gaussian Parameter
      // Prediction and Rendering" at 11pt bold above 10pt roman prose) must
      // never merge into the body paragraph even when the heading happens to
      // fill the column width.
      const headingFontDrop =
        previous.fontSize - line.fontSize >= 0.7 &&
        previous.fontName !== line.fontName &&
        previous.fontName !== pageBodyFont;
      // Centered ALL-CAPS section headings (e.g. "TOPOLOGICAL IMPERATIVE",
      // "THE EUKARYOTIC CELL AS A UNIT OF SELECTION...") set in the body font
      // size should stay separate from the mixed-case paragraph below them.
      const allCapsHeadingBreak =
        pending.length <= 4 &&
        pending.every(
          (item) => !/[a-z]/.test(item.text) && /[A-Z]{3}/.test(item.text),
        ) &&
        /[a-z]{3}/.test(line.text) &&
        (line.top - previous.bottom > previous.fontSize * 0.35 ||
          previous.x0 - line.x0 > previous.fontSize * 1.5);
      // Never bridge a paragraph across a vertical gap occupied by another
      // column's line at the same horizontal span (prevents a block from
      // wrapping around an intervening middle line).
      const hasInterveningLine =
        line.top - previous.bottom > previous.fontSize * 0.8 &&
        allPageLinesSorted.some(
          (other) =>
            other !== previous &&
            other !== line &&
            !columnLines.includes(other) &&
            other.top >= previous.bottom - 1 &&
            other.bottom <= line.top + 1 &&
            Math.min(Math.max(previous.x1, line.x1), other.x1) -
              Math.max(Math.min(previous.x0, line.x0), other.x0) >=
              16,
        );
      // Never merge a narrow wrapped line beside a side caption with a wider
      // full-column line below the caption if the merged bounding box would
      // swallow the caption (e.g. a narrow Chinese paragraph wrapping around
      // an inset figure + caption before continuing at full column width).
      const pendingX0 = Math.min(...pending.map((item) => item.x0));
      const pendingX1 = Math.max(...pending.map((item) => item.x1));
      const mergedX0 = Math.min(pendingX0, line.x0);
      const mergedX1 = Math.max(pendingX1, line.x1);
      const mergedY0 = pending[0].top;
      const mergedY1 = Math.max(previous.bottom, line.bottom);
      const mergedWouldCoverCaption =
        captionResult.blocks.length > 0 &&
        captionResult.blocks.some((cap) => {
          const ox =
            Math.min(mergedX1, cap.rect.x + cap.rect.width) -
            Math.max(mergedX0, cap.rect.x);
          const oy =
            Math.min(mergedY1, cap.rect.y + cap.rect.height) -
            Math.max(mergedY0, cap.rect.y);
          const capArea = Math.max(1, cap.rect.width * cap.rect.height);
          return ox > 8 && oy > 4 && (ox * oy) / capArea >= 0.35;
        });
      if (
        headingFontDrop ||
        allCapsHeadingBreak ||
        hasInterveningLine ||
        mergedWouldCoverCaption
      ) {
        flush(headingFontDrop);
        pending = [line];
        droppedBottom = null;
        continue;
      }
      const sameTypeSize = Math.abs(line.fontSize - previous.fontSize) <= 1;
      /**
       * A change of font ends the paragraph just as a change of size does.
       *
       * A run-in heading is the case this exists for: it is set bold, at the
       * body's own size and leading, and usually carries no full stop at the end
       * of its last line, so none of the tests below see a boundary and the
       * heading was read as the paragraph's opening words - the heading and the
       * prose under it came out as one run-on block, and the translation drew
       * them as a single paragraph. pdf.js exposes no weight, but it does report
       * the bold face as its own font resource, so `fontName` is what separates
       * the two. It is compared against the previous line rather than the first
       * line of the pending run, so a heading of several lines (all in the bold
       * face) still groups as one block.
       */
      const sameFont =
        line.fontName === previous.fontName ||
        /**
         * A font change only ends the run where a run can end - at a line that
         * stops short of the right margin.
         *
         * A reference entry sets its authors in roman and its title and journal
         * in italic, and the two alternate as the text flows across full lines;
         * breaking on every change shredded each entry into one block per line.
         * The heading this rule is for is the opposite shape: its last line is
         * short, because that is what makes it a heading rather than a line of
         * prose.
         */
        columnRange === undefined ||
        columnRange.right - previous.x1 <= Math.max(6, previous.fontSize * 1.2);
      // Measure from the last line that was actually drawn, dropped fragments
      // included, so removing one does not look like a paragraph break.
      const leadBase =
        droppedBottom === null
          ? previous.bottom
          : Math.max(previous.bottom, droppedBottom);
      const regularLeading =
        line.top - leadBase <=
        Math.max(previous.fontSize, line.fontSize) * 0.75;
      /**
       * Lines that start at very different x are different text even when the
       * leading looks regular: the copyright notice sharing its baseline with
       * the last keyword, an equation number, a marginal note. Only an indented
       * first line (up to ~2.5em) is allowed to differ.
       */
      const startTolerance = Math.max(
        10,
        Math.max(previous.fontSize, line.fontSize) * 2.5,
      );
      const previousCenter = (previous.x0 + previous.x1) / 2;
      const lineCenter = (line.x0 + line.x1) / 2;
      const centerTolerance = /[A-Za-z]-$/.test(previous.text.trim())
        ? Math.max(24, line.fontSize * 2)
        : Math.max(14, line.fontSize * 1.3);
      const centeredContinuation =
        sameTypeSize &&
        sameFont &&
        regularLeading &&
        Math.abs(lineCenter - previousCenter) <= centerTolerance &&
        !SENTENCE_END.test(previous.text.trim()) &&
        (line.x0 > previous.x0 + 4 || previous.x0 > line.x0 + 4);
      const besideDropCap =
        pending[0].dropCapBottom !== undefined &&
        pending[0].dropCapRight !== undefined &&
        line.top <= pending[0].dropCapBottom + 4 &&
        Math.abs(line.x0 - pending[0].dropCapRight) <=
          Math.max(12, line.fontSize * 1.8);
      const sameStart =
        besideDropCap ||
        centeredContinuation ||
        Math.abs(line.x0 - previous.x0) <= startTolerance ||
        Math.abs(line.x0 - pending[0].x0) <= startTolerance;
      /**
       * A short run in one PDF font followed by a different font at the start
       * of a new capitalised sentence is a standalone bold subheading such as
       * "Perception of motion salience measures...". It is not a continuation
       * of the paragraph that follows it.
       */
      const pendingTextLength = pending.reduce(
        (total, item) => total + item.text.length,
        0,
      );
      const isShortSectionLabel =
        !sameFont &&
        pending.length === 1 &&
        pendingTextLength <= 32 &&
        Math.abs(line.fontSize - pending[0].fontSize) >= 0.5 &&
        /^[A-Z][A-Za-z\s-]{2,}$/.test(pending[0].text.trim());
      const standaloneFontRun =
        isShortSectionLabel ||
        (!sameFont &&
          pending.length <= 3 &&
          pending.every((item) => item.fontName === pending[0].fontName) &&
          pendingTextLength <= 240 &&
          /^[A-Z0-9(]/.test(line.text.trim()));
      /**
       * A paragraph also ends in the two ways a printed page marks one.
       *
       *  1. The previous line stops short of the right margin. Academic prose is
       *     set justified, so every line of a paragraph but the last one reaches
       *     the column's right edge exactly. `isJustified` keeps ragged-right
       *     text (captions, reference lists, centred lines) out of this test,
       *     where a short line means nothing.
       *  2. This line starts further right than the block's own left edge. The
       *     rest of a paragraph always returns to the column edge, so an indent
       *     is a paragraph start - the same signal the eye uses.
       *
       * Without these the whole column merged into one block (only the paragraphs
       * after a heading broke, because the leading changed there) and the Chinese
       * came out as one unbroken wall.
       */
      const isListBlock =
        REFERENCE_MARKER.test(pending[0].text) ||
        BULLET_START.test(pending[0].text) ||
        NUMBERED_ITEM_START.test(pending[0].text);
      const columnLeft = Math.min(...pending.map((item) => item.x0));
      const listBodyLeft =
        isListBlock && pending.length >= 2 ? pending[1].x0 : columnLeft;
      const alignsWithListBody =
        isListBlock &&
        pending.length >= 2 &&
        Math.abs(line.x0 - listBodyLeft) <= Math.max(3, line.fontSize * 0.4);
      const indented =
        !besideDropCap &&
        !centeredContinuation &&
        !alignsWithListBody &&
        line.x0 - columnLeft > Math.max(3, line.fontSize * 0.8);
      /**
       * A list item is set with a hanging indent: the marker sits on the column
       * edge and every wrapped line under it is indented. The indent test would
       * read each of those wrapped lines as a new paragraph, cutting the item
       * into one block per line. Lines aligned with the list item's wrapped body
       * margin (even after a mid-item period) belong to the same list item.
       */
      const hangingIndent =
        isListBlock &&
        (alignsWithListBody || !SENTENCE_END.test(previous.text));
      /**
       * A font change can also be inline emphasis on a continuation line. Keep
       * that line with the paragraph when it returns to the column edge, but
       * never override an indent: the body line below a run-in heading is the
       * exact shape this rule must leave separate.
       */
      const fontContinuation =
        !sameFont &&
        !indented &&
        !SENTENCE_END.test(previous.text.trim()) &&
        sameStart &&
        regularLeading;
      if (standaloneFontRun && !REFERENCE_MARKER.test(pending[0].text)) {
        // Only mark bold when this short run actually uses a non-body font;
        // otherwise a short regular paragraph followed by a bold heading would
        // be wrongly rendered bold.
        const isDistinctHeadingFont =
          !!pending[0].fontName && pending[0].fontName !== pageBodyFont;
        flush(isDistinctHeadingFont);
        pending = [line];
        droppedBottom = null;
        continue;
      }
      // Bracketed reference numbers often have a hanging indent wider
      // than a normal paragraph indent. Keep continuations with their entry.
      if (
        REFERENCE_MARKER.test(pending[0].text) &&
        sameTypeSize &&
        regularLeading &&
        line.x0 >= pending[0].x0 + previous.fontSize &&
        line.x0 <= pending[0].x0 + previous.fontSize * 4.5
      ) {
        pending.push(line);
        droppedBottom = null;
        continue;
      }
      const endsParagraph =
        ((indented &&
          !hangingIndent &&
          (SENTENCE_END.test(previous.text) ||
            isJustified(pending, columnRange))) ||
          (isJustified(pending, columnRange) &&
            columnRange !== undefined &&
            SENTENCE_END.test(previous.text) &&
            columnRange.right - previous.x1 >
              Math.max(6, previous.fontSize * 1.2))) &&
        previous.fontSize === line.fontSize;
      if (
        sameTypeSize &&
        (sameFont || fontContinuation) &&
        regularLeading &&
        sameStart &&
        !endsParagraph
      ) {
        pending.push(line);
      } else {
        flush();
        pending = [line];
      }
      droppedBottom = null;
    }
    flush();
  }

  const tableBlocks: PageBlock[] = tables.map((table) => ({
    kind: "table" as const,
    text: table.text,
    rect: table.rect,
    fontSize: table.fontSize,
    indent: 0,
    column: -1,
  }));
  const retainedBlocks = blocks.filter((block) => {
    if (block.kind !== "formula") {
      return true;
    }
    return !tables.some((table) => {
      const rect = table.rect;
      const bottom = rect.y + rect.height;
      const blockBottom = block.rect.y + block.rect.height;
      const horizontalTolerance = Math.max(8, block.fontSize * 2);
      return (
        block.rect.x >= rect.x - horizontalTolerance &&
        block.rect.x + block.rect.width <=
          rect.x + rect.width + horizontalTolerance &&
        block.rect.y >= rect.y - 2 &&
        block.rect.y <= bottom + 4 &&
        blockBottom <= bottom + Math.max(20, block.fontSize * 6)
      );
    });
  });
  const constrained = applyColumnConstraints(
    [...retainedBlocks, ...tableBlocks],
    corridors,
  );
  const cleaned = cleanupOverlappingAndSliverBlocks(
    mergeInlineFormulaInterruptions(
      orderBlocks(
        suppressEquationFragments(
          mergeDetachedParagraphTails(constrained, pageWidth),
          pageWidth,
        ),
      ),
      pageWidth,
    ),
    pageWidth,
    _pageHeight,
    images,
  );
  return cleaned;
}

/**
 * True when two consecutive lines inside a single-column zebra-striped table
 * belong to different shaded/unshaded row bands.
 */
export function crossesZebraRowBoundary(
  previous: Line,
  current: Line,
  bands: readonly ZebraGroup[],
): boolean {
  const prevCy = (previous.top + previous.bottom) / 2;
  const currCy = (current.top + current.bottom) / 2;
  const prevCx = (previous.x0 + previous.x1) / 2;
  const currCx = (current.x0 + current.x1) / 2;
  for (const band of bands) {
    const insideBand =
      prevCx >= band.rect.x - 4 &&
      prevCx <= band.rect.x + band.rect.width + 4 &&
      currCx >= band.rect.x - 4 &&
      currCx <= band.rect.x + band.rect.width + 4 &&
      prevCy >= band.rect.y - 16 &&
      currCy <= band.rect.y + band.rect.height + 24;
    if (!insideBand) {
      continue;
    }
    const prevStripe = band.stripes.findIndex(
      (s) => prevCy >= s.y - 1 && prevCy <= s.y + s.height + 1,
    );
    const currStripe = band.stripes.findIndex(
      (s) => currCy >= s.y - 1 && currCy <= s.y + s.height + 1,
    );
    if (prevStripe !== currStripe) {
      return true;
    }
    // Two white rows separated by a thin rule or extra gap inside a zebra band:
    // if neither is in a stripe, check whether a stripe sits between them.
    if (
      prevStripe === -1 &&
      band.stripes.some((s) => s.y > prevCy && s.y < currCy)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Collects entire figure-caption bands, including both column halves.
 *
 * A full-width caption is split at the page gutter before block grouping. The
 * right half can appear before the left half in the extracted line order, so a
 * single per-line "caption active" flag cut one caption into several blocks.
 * Build the caption band from its `Fig.` start, then merge every same-size row
 * in that contiguous band.
 */
function isCaptionHeadingLine(text: string): boolean {
  const trimmed = text.trim();
  if (!FIGURE_CAPTION_START.test(trimmed)) {
    return false;
  }
  // Reject in-text prose references that happen to wrap at the start of a line
  // ("FIGURE 4 shows the change...", "FIG. S12 for example data)...").
  return !/^(?:fig(?:ure)?\.?|table)\s*[A-Za-z]?\d+(?:[a-z])?\s+(?:shows?|for|is|are|was|were|in|and|or|of|to|with|as|can|may|that|which|illustrates?|presents?|depicts?|compares?|displays?|demonstrates?|provides?|summarizes?|lists?|gives?|contains?|reports?|indicates?|plots?|represents?|reveals?|confirms?|highlights?|also|further|clearly)\b/i.test(
    trimmed,
  );
}

function collectCaptionBlocks(
  lines: Line[],
  figures: BlockRect[],
  columnZones: ColumnZone[],
  corridors: Corridor[],
  pageWidth: number,
  tableRects: BlockRect[] = [],
): { blocks: PageBlock[]; lines: Set<Line> } {
  const captionAnchors = [...figures, ...tableRects];
  const ordered = [...lines].sort((a, b) => {
    const topDiff = a.top - b.top;
    return Math.abs(topDiff) <= 0.75 ? a.x0 - b.x0 : topDiff;
  });
  const primaryCorridor =
    corridors.length > 0
      ? [...corridors].sort((a, b) => b.rows - a.rows)[0]
      : null;
  const sideOfPrimary = (line: Line): number => {
    if (!primaryCorridor) {
      return -1;
    }
    if (line.x1 <= primaryCorridor.hi + 4) {
      return 0;
    }
    if (line.x0 >= primaryCorridor.lo - 4) {
      return 1;
    }
    return -1;
  };
  const claimed = new Set<Line>();
  const blocks: PageBlock[] = [];
  for (const start of ordered) {
    const startWidth = start.x1 - start.x0;
    const wideExplicitCaption =
      pageWidth > 0 &&
      startWidth >= pageWidth * 0.55 &&
      /^(?:fig(?:ure)?\.?|table)\s*[A-Za-z]?\d+[.:：]/i.test(start.text.trim());
    if (
      claimed.has(start) ||
      !isCaptionHeadingLine(start.text) ||
      (!isNearFigure(start, captionAnchors) && !wideExplicitCaption)
    ) {
      continue;
    }

    const zoneColumn = assignColumn(start, columnZones, pageWidth);
    const inferredColumn =
      zoneColumn !== -1 ? zoneColumn : sideOfPrimary(start);
    const activeZones = columnZones.filter(
      (zone) => start.bottom >= zone.zoneTop && start.top <= zone.zoneBottom,
    );
    const nearWideFigure = captionAnchors.some((figure) => {
      const below = start.top - (figure.y + figure.height);
      const above = figure.y - start.bottom;
      const verticallyNear =
        (below >= -12 && below <= 55) || (above >= -12 && above <= 45);
      const horizontallyNear =
        start.x0 <= figure.x + figure.width + 8 && start.x1 >= figure.x - 8;
      if (!verticallyNear || !horizontallyNear) {
        return false;
      }
      return (
        activeZones.length === 0 ||
        activeZones.some(
          (zone) =>
            figure.x < zone.lo - MIN_COLUMN_TEXT &&
            figure.x + figure.width > zone.hi + MIN_COLUMN_TEXT,
        )
      );
    });
    // Two side-by-side single-column figures (e.g. Fig. 5 left, Fig. 6 right)
    // often merge into one wide figure bbox. Keep each caption confined to its
    // own column when `start` sits cleanly inside one column unless `start`
    // actually reaches near the gutter and the opposite side at the same
    // baseline continues with genuine prose words (not a chart tick like "0").
    const reachesGutter =
      !primaryCorridor ||
      (inferredColumn === 0 &&
        primaryCorridor.lo - start.x1 <= start.fontSize * 3.5);
    const sameRowOppositeContinuation =
      inferredColumn !== -1 &&
      reachesGutter &&
      ordered.some(
        (other) =>
          other !== start &&
          !claimed.has(other) &&
          Math.abs(other.top - start.top) <= start.fontSize * 0.5 &&
          Math.abs(other.fontSize - start.fontSize) <= 0.8 &&
          !isCaptionHeadingLine(other.text) &&
          other.text.trim().length >= 10 &&
          (/[A-Za-z]{2,}/.test(other.text) ||
            /[\u4e00-\u9fff]{2,}/.test(other.text)) &&
          sideOfPrimary(other) !== inferredColumn,
      );
    const isFullWidthCaption =
      inferredColumn === -1 ||
      (nearWideFigure &&
        (startWidth >= pageWidth * 0.55 || sameRowOppositeContinuation));

    const beside = figures.find(
      (fig) =>
        fig.x >= start.x1 - 5 &&
        fig.x - start.x1 <= pageWidth * 0.25 &&
        fig.y <= start.bottom + 5 &&
        fig.y + fig.height >= start.top + 5,
    );
    const members: Line[] = [];
    let bottom = start.bottom;
    for (const line of ordered) {
      if (claimed.has(line) || line.top < start.top - 0.5) {
        continue;
      }
      if (line.top - bottom > start.fontSize * 1.1) {
        break;
      }
      const lineColumn =
        assignColumn(line, columnZones, pageWidth) !== -1
          ? assignColumn(line, columnZones, pageWidth)
          : sideOfPrimary(line);
      if (!isFullWidthCaption && lineColumn !== inferredColumn) {
        continue;
      }
      // Stop when a second distinct caption begins below in the same track.
      if (line !== start && isCaptionHeadingLine(line.text)) {
        if (isFullWidthCaption || lineColumn === inferredColumn) {
          break;
        }
        continue;
      }
      // Stop when font size jumps up to body text size below the caption.
      if (line !== start && line.fontSize - start.fontSize > 0.65) {
        break;
      }
      // Never walk a table title ("表 3-4 ...") into the table body below it.
      if (
        line !== start &&
        tableRects.some(
          (t) =>
            line.x1 >= t.x - 4 &&
            line.x0 <= t.x + t.width + 4 &&
            ((start.bottom <= t.y + 4 && line.bottom >= t.y - 2) ||
              (line.top >= t.y - 2 && line.bottom <= t.y + t.height + 2)),
        )
      ) {
        break;
      }
      // Stop when a Chinese/English table title hits a table header/data row.
      if (
        line !== start &&
        /^(?:table|表)\s*[A-Za-z0-9]/i.test(start.text.trim()) &&
        (((line.text.match(/\b\d+(?:\.\d+)?%?/g)?.length ?? 0) >= 3 &&
          !hasNaturalLanguageClause(line.text)) ||
          (/^表\s*[A-Za-z0-9]/.test(start.text.trim()) &&
            (Math.abs(line.x0 - start.x0) > 24 ||
              /\[[\d.,\s-]+\]/.test(line.text))))
      ) {
        break;
      }
      if (Math.abs(line.fontSize - start.fontSize) > 1.2) {
        continue;
      }
      if (beside && line.x1 > beside.x + 5) continue;
      members.push(line);
      bottom = Math.max(bottom, line.bottom);
    }
    if (!members.length) {
      continue;
    }
    blocks.push({
      kind: "paragraph",
      text: joinLines(members),
      rect: rectOf(members),
      fontSize: dominantFontSize(members),
      indent: 0,
      column: isFullWidthCaption ? -1 : inferredColumn,
      fullWidth: isFullWidthCaption,
    });
    for (const line of members) {
      claimed.add(line);
    }
  }
  return { blocks, lines: claimed };
}

/**
 * Rejoins prose that was interrupted by one tiny inline-formula fragment.
 *
 * A stacked fraction can put its denominator on a separate visual row. The
 * parser then produced `paragraph -> small formula -> paragraph` even though
 * the sentence continues through all three. Keeping the formula as a separate
 * fixed block left a large vertical hole and detached the fraction from its
 * sentence; this pass restores one paragraph and retains the formula rectangle
 * as an inline run.
 */
export function mergeInlineFormulaInterruptions(
  blocks: PageBlock[],
  pageWidth: number,
): PageBlock[] {
  const merged: PageBlock[] = [];
  for (let index = 0; index < blocks.length; index++) {
    const before = blocks[index];
    const formula = blocks[index + 1];
    const after = blocks[index + 2];
    if (
      !before ||
      !formula ||
      !after ||
      before.kind !== "paragraph" ||
      formula.kind !== "formula" ||
      after.kind !== "paragraph" ||
      before.column !== formula.column ||
      formula.column !== after.column
    ) {
      merged.push(before);
      continue;
    }

    const beforeBottom = before.rect.y + before.rect.height;
    const formulaBottom = formula.rect.y + formula.rect.height;
    const overlapsBefore =
      intersectRects(before.rect, formula.rect) ||
      formula.rect.y - beforeBottom <= Math.max(3, before.fontSize * 0.8);
    const smallInline =
      formula.fontSize <= before.fontSize * 0.72 &&
      formula.rect.width <= Math.max(40, before.rect.width * 0.5) &&
      formula.rect.height <= before.fontSize * 2.2;
    const continues =
      !SENTENCE_END.test(before.text.trim()) &&
      /^[a-z(]/.test(after.text.trim()) &&
      after.rect.y - formulaBottom <=
        Math.max(12, Math.max(before.fontSize, after.fontSize) * 1.5);

    if (!overlapsBefore || !smallInline || !continues) {
      merged.push(before);
      continue;
    }

    const inlineText = stripPdfGlyphArtefacts(formula.text).trim();
    const inlineFormula: InlineFormulaRun = {
      text: inlineText,
      rect: formula.rect,
      baseline: formula.rect.y + formula.fontSize * 0.85,
    };
    const left = Math.min(before.rect.x, formula.rect.x, after.rect.x);
    const right = Math.max(
      before.rect.x + before.rect.width,
      formula.rect.x + formula.rect.width,
      after.rect.x + after.rect.width,
    );
    const bottom = Math.max(
      beforeBottom,
      formulaBottom,
      after.rect.y + after.rect.height,
    );
    merged.push({
      ...before,
      text: `${before.text} ${inlineText} ${after.text}`
        .replace(/\s+/g, " ")
        .trim(),
      rect: {
        x: left,
        y: Math.min(before.rect.y, formula.rect.y, after.rect.y),
        width: Math.min(pageWidth - left, right - left),
        height: bottom - Math.min(before.rect.y, formula.rect.y, after.rect.y),
      },
      inlineFormulas: [
        ...(before.inlineFormulas ?? []),
        inlineFormula,
        ...(after.inlineFormulas ?? []),
      ],
    });
    index += 2;
  }
  return merged;
}

/** A caption is only a caption when it sits next to a real figure region. */
function isNearFigure(line: Line, figures: BlockRect[]): boolean {
  return figures.some((figure) => {
    const horizontallyAligned =
      line.x0 <= figure.x + figure.width + 8 && line.x1 >= figure.x - 8;
    const below = line.top - (figure.y + figure.height);
    const above = figure.y - line.bottom;
    return (
      horizontallyAligned &&
      ((below >= -12 && below <= 55) || (above >= -12 && above <= 45))
    );
  });
}

/**
 * Reattaches the short last line of a full-width paragraph.
 *
 * A full-width abstract often ends with a line that no longer crosses the page
 * centre. Column assignment moves that tail into a normal body column, so it is
 * grouped separately even though it starts at the abstract's x and continues
 * with lowercase text on the next baseline.
 */
export function mergeDetachedParagraphTails(
  blocks: PageBlock[],
  pageWidth: number,
): PageBlock[] {
  const ordered = [...blocks].sort(
    (a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x,
  );
  const merged: PageBlock[] = [];
  for (const block of ordered) {
    const tail = merged[merged.length - 1];
    const sameColumn = [...merged]
      .reverse()
      .find((candidate) => candidate.column === block.column);
    const columnGap = sameColumn
      ? block.rect.y - (sameColumn.rect.y + sameColumn.rect.height)
      : Number.POSITIVE_INFINITY;
    const sameLeftForBlock = (candidate: PageBlock): boolean => {
      const dx = block.rect.x - candidate.rect.x;
      if (Math.abs(dx) <= 2) {
        return true;
      }
      // Hanging-indent list item: body lines start slightly right of the item marker.
      const listStart =
        BULLET_START.test(candidate.text) ||
        NUMBERED_ITEM_START.test(candidate.text);
      return listStart && dx > 0 && dx <= Math.max(12, block.fontSize * 2.5);
    };
    const hyphenContinuation =
      sameColumn?.kind === "paragraph" &&
      block.kind === "paragraph" &&
      sameLeftForBlock(sameColumn) &&
      columnGap >= -1 &&
      columnGap <= Math.max(3, block.fontSize * 1.2) &&
      /[A-Za-z]-$/.test(sameColumn.text.trim()) &&
      /^[a-z]/.test(block.text.trim());
    const formulaTail =
      block.kind === "formula" &&
      /respectively/i.test(block.text) &&
      sameColumn?.kind === "paragraph" &&
      Math.abs(block.rect.x - sameColumn.rect.x) <= 2 &&
      columnGap >= -1 &&
      columnGap <= Math.max(3, block.fontSize * 1.2);
    const detachedCandidate =
      block.kind === "paragraph"
        ? [...merged]
            .reverse()
            .find(
              (candidate) =>
                candidate.kind === "paragraph" &&
                candidate.column !== block.column &&
                sameLeftForBlock(candidate) &&
                block.rect.y - (candidate.rect.y + candidate.rect.height) >=
                  -1 &&
                block.rect.y - (candidate.rect.y + candidate.rect.height) <=
                  Math.max(3, block.fontSize * 1.2) &&
                candidate.rect.width >=
                  Math.max(pageWidth * 0.35, block.rect.width * 1.3) &&
                !SENTENCE_END.test(candidate.text.trim()) &&
                /^[a-z(,;]/.test(block.text.trim()),
            )
        : undefined;
    if (!tail) {
      merged.push(block);
      continue;
    }
    const previous =
      hyphenContinuation || formulaTail
        ? sameColumn
        : (detachedCandidate ?? tail);
    const previousBottom = previous.rect.y + previous.rect.height;
    const gap = block.rect.y - previousBottom;
    const sameSize = Math.abs(block.fontSize - previous.fontSize) <= 1;
    const sameLeft = sameLeftForBlock(previous);
    const widePrevious =
      previous.rect.width >= Math.max(pageWidth * 0.35, block.rect.width * 1.3);
    const continuesText =
      !SENTENCE_END.test(previous.text.trim()) &&
      /^[a-z(,;]/.test(block.text.trim());
    const detachedTail =
      previous.column !== block.column && widePrevious && continuesText;
    if (
      previous.kind === "paragraph" &&
      (block.kind === "paragraph" || formulaTail) &&
      sameLeft &&
      gap >= -1 &&
      gap <= Math.max(3, block.fontSize * 1.2) &&
      ((sameSize && detachedTail) || hyphenContinuation || formulaTail)
    ) {
      previous.text = `${
        hyphenContinuation ? previous.text.trim().slice(0, -1) : previous.text
      }${hyphenContinuation ? "" : " "}${block.text}`
        .replace(/\s+/g, " ")
        .trim();
      previous.rect.height = block.rect.y + block.rect.height - previous.rect.y;
      previous.rect.width = Math.max(previous.rect.width, block.rect.width);
      if (formulaTail) {
        previous.kind = "paragraph";
      }
      continue;
    }
    merged.push(block);
  }
  return merged;
}

/**
 * A display equation can arrive as several blocks when one line looks prose-like
 * to the text heuristic. If a short mathematical block overlaps a formula block,
 * keep it as formula so the translation cannot be drawn over the equation.
 */
function suppressEquationFragments(
  blocks: PageBlock[],
  pageWidth: number,
): PageBlock[] {
  const formulas = blocks.filter((block) => block.kind === "formula");
  for (const block of blocks) {
    const text = block.text.trim();
    if (
      block.kind !== "paragraph" ||
      !text ||
      text.length > 140 ||
      block.rect.width > pageWidth * 0.55
    ) {
      continue;
    }
    const overlapsFormula = formulas.some((formula) => {
      const xOverlap =
        Math.min(
          block.rect.x + block.rect.width,
          formula.rect.x + formula.rect.width,
        ) - Math.max(block.rect.x, formula.rect.x);
      const yOverlap =
        Math.min(
          block.rect.y + block.rect.height,
          formula.rect.y + formula.rect.height,
        ) - Math.max(block.rect.y, formula.rect.y);
      return xOverlap > 0 && yOverlap > -3;
    });
    const equationStart = /^(?:min|max|arg\s+min|arg\s+max|s\.t\.)/i.test(text);
    const casesBranch = /^(?:[01]\s*,\s*)?(?:if|otherwise)\b/i.test(text);
    const wordCount = (text.match(/[A-Za-z]{2,}/g) ?? []).length;
    const shortSymbolRun = text.length <= 24;
    if (overlapsFormula && casesBranch && wordCount <= 12) {
      block.kind = "formula";
      continue;
    }
    if (
      (equationStart || (overlapsFormula && wordCount <= 8)) &&
      (hasMathSymbol(text) || shortSymbolRun || !hasNaturalLanguageClause(text))
    ) {
      block.kind = "formula";
    }
  }
  return blocks;
}

/**
 * Final geometric hygiene pass over extracted blocks:
 *  1. Clamps coordinates cleanly into `[0, pageWidth] × [0, pageHeight]` so
 *     negative top offsets (e.g. tight CropBox pages) never go out of bounds.
 *  2. Absorbs math/fraction numerators & denominators that overlap a display
 *     `formula` or `table` block into that fixed block (preventing overlapping
 *     translation patches over equations/tables).
 *  3. Absorbs tiny inline-fraction / symbol slivers (`⟨v⃗ j(t)⟩`, `v⃗ j(t)`)
 *     that sit inside a wider `paragraph` rect into the enclosing paragraph.
 *  4. Reclassifies isolated micro diagram/chart slivers (`fontSize < 4.8`,
 *     tiny single-token symbol/identifier/equation-number fragments) as
 *     `formula` so chart labels do not leak into translation.
 */
function cleanupOverlappingAndSliverBlocks(
  blocks: PageBlock[],
  pageWidth: number,
  pageHeight: number,
  images: BlockRect[] = [],
): PageBlock[] {
  // 1. Clamp every block rectangle into page bounds.
  const valid: PageBlock[] = [];
  for (const block of blocks) {
    const x0 = Math.max(0, Math.min(pageWidth, block.rect.x));
    const y0 = Math.max(0, Math.min(pageHeight, block.rect.y));
    const x1 = Math.max(
      x0,
      Math.min(pageWidth, block.rect.x + block.rect.width),
    );
    const y1 = Math.max(
      y0,
      Math.min(pageHeight, block.rect.y + block.rect.height),
    );
    if (x1 - x0 <= 0.5 || y1 - y0 <= 0.5) {
      continue;
    }
    block.rect = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    // Catch numbered display equations assembled after `isFormulaLine`
    // (e.g. when a trailing "(5)" merged during detached-tail repair).
    if (
      block.kind === "paragraph" &&
      (looksLikeNumberedEquation(block.text) ||
        looksLikeMultiAssignment(block.text))
    ) {
      block.kind = "formula";
    }
    valid.push(block);
  }

  const pageArea = Math.max(1, pageWidth * pageHeight);
  const contentImages = images.filter((img) => {
    const share = (img.width * img.height) / pageArea;
    return share > 0.01 && share < 0.72 && img.width > 40 && img.height > 40;
  });

  const removed = new Set<PageBlock>();
  const overlapArea = (a: BlockRect, b: BlockRect): number => {
    const ox = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const oy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return ox > 0 && oy > 0 ? ox * oy : 0;
  };
  const unionInto = (target: BlockRect, other: BlockRect): void => {
    const x0 = Math.min(target.x, other.x);
    const y0 = Math.min(target.y, other.y);
    const x1 = Math.max(target.x + target.width, other.x + other.width);
    const y1 = Math.max(target.y + target.height, other.y + other.height);
    target.x = x0;
    target.y = y0;
    target.width = x1 - x0;
    target.height = y1 - y0;
  };

  // 2. Absorb non-prose fragments overlapping a formula or table block.
  for (const block of valid) {
    if (block.kind !== "paragraph") {
      continue;
    }
    const text = block.text.trim();
    const bArea = Math.max(1, block.rect.width * block.rect.height);
    const isCaption = /^(?:fig(?:ure)?|table|box)\b/i.test(text);
    for (const fx of valid) {
      if (fx === block || (fx.kind !== "formula" && fx.kind !== "table")) {
        continue;
      }
      const ov = overlapArea(block.rect, fx.rect);
      if (ov <= 0) {
        continue;
      }
      const ratio = ov / bArea;
      if (
        fx.kind === "formula" &&
        ratio >= 0.25 &&
        !isCaption &&
        text.length <= 120 &&
        !hasNaturalLanguageClause(text)
      ) {
        unionInto(fx.rect, block.rect);
        removed.add(block);
        break;
      }
      if (fx.kind === "table" && ratio >= 0.45 && !isCaption) {
        unionInto(fx.rect, block.rect);
        removed.add(block);
        break;
      }
    }
  }

  // 3. Absorb tiny inline-fraction / symbol slivers inside a wider paragraph.
  for (const block of valid) {
    if (removed.has(block) || block.kind !== "paragraph") {
      continue;
    }
    const text = block.text.trim();
    if (
      block.rect.width >= 90 ||
      block.rect.height >= 20 ||
      text.length > 28 ||
      hasNaturalLanguageClause(text)
    ) {
      continue;
    }
    const bArea = Math.max(1, block.rect.width * block.rect.height);
    for (const host of valid) {
      if (
        host === block ||
        removed.has(host) ||
        host.kind !== "paragraph" ||
        host.rect.width <= block.rect.width * 1.8
      ) {
        continue;
      }
      const ov = overlapArea(block.rect, host.rect);
      if (ov / bArea >= 0.4) {
        unionInto(host.rect, block.rect);
        removed.add(block);
        break;
      }
    }
  }

  // 3b. Deduplicate heavily overlapping near-identical paragraphs (e.g. PDFs
  // with an OCR text layer painted over an existing digital text layer).
  const normOverlapText = (s: string): string =>
    s
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "");
  for (let i = 0; i < valid.length; i++) {
    const a = valid[i];
    if (removed.has(a) || a.kind !== "paragraph") continue;
    const aNorm = normOverlapText(a.text);
    if (aNorm.length < 12) continue;
    const aArea = Math.max(1, a.rect.width * a.rect.height);
    for (let j = i + 1; j < valid.length; j++) {
      const b = valid[j];
      if (removed.has(b) || b.kind !== "paragraph") continue;
      const ov = overlapArea(a.rect, b.rect);
      if (ov <= 0) continue;
      const bArea = Math.max(1, b.rect.width * b.rect.height);
      if (ov / Math.min(aArea, bArea) < 0.5) continue;
      const bNorm = normOverlapText(b.text);
      if (bNorm.length < 12) continue;
      const contained = aNorm.includes(bNorm) || bNorm.includes(aNorm);
      if (contained) {
        removed.add(aNorm.length >= bNorm.length ? b : a);
        if (removed.has(a)) break;
      }
    }
  }

  // 4. Reclassify micro diagram/chart slivers, image-embedded labels, and isolated symbol fragments.
  for (const block of valid) {
    if (removed.has(block) || block.kind !== "paragraph") {
      continue;
    }
    const text = block.text.trim();
    const asciiText = text.normalize("NFKC");
    const isCaption = /^(?:fig(?:ure)?|table|box)\b/i.test(asciiText);
    const bArea = Math.max(1, block.rect.width * block.rect.height);
    if (
      !isCaption &&
      block.rect.width < 110 &&
      block.rect.height < 26 &&
      !hasNaturalLanguageClause(asciiText) &&
      contentImages.some((img) => overlapArea(block.rect, img) / bArea >= 0.8)
    ) {
      block.kind = "formula";
      continue;
    }
    if (
      block.fontSize < 4.8 &&
      asciiText.length <= 20 &&
      !SENTENCE_END.test(asciiText) &&
      !hasNaturalLanguageClause(asciiText)
    ) {
      block.kind = "formula";
      continue;
    }
    if (
      block.rect.width < 34 &&
      block.rect.height < 16 &&
      asciiText.length <= 12 &&
      !hasNaturalLanguageClause(asciiText) &&
      (hasMathSymbol(asciiText) ||
        /^(?:\(?[-+]?\d+(?:[.,-]\d+)?(?:e[-+]?\d+)?\)?|\[[-+]?\d+(?:[,.-]\d+)+\]|\|[A-Za-z0-9_]+\||\([A-Za-z]\s*[-.]\s*\d+[a-z]?\)|\d+\s+of\s+\d+|[A-Za-z]\d?|[A-Z][a-z]+[A-Z][A-Za-z]*|[a-z]\d[A-Za-z]\d+|time\s*[/,]\s*s|sleeve\s*\d+|\d+(?:\.\d+)?\s*(?:mm|cm|km|ms|hz|ghz|mhz|khz|db|nm|μm|um|kg|年)|(?:uav|ant|fig|ch)\s*[-]?\s*[a-z0-9]{1,3}|[0-9a-f]{8}|\((?:mp4|zip|avi|pdf|csv)\)|\/[A-Z]{2,6}|[A-Za-z]\d+[A-Za-z]+\d*|[A-Z]\d+\s+[A-Z]\d+|x,\s*m\s*[\d.]+|[A-Za-z]\d+\|[A-Za-z]\d+|(?:sin|cos|tan|sinc)[a-z0-9\s]{1,4}|[A-Za-z]{1,2}\s*[-−–]\s*[A-Za-z]{2,4}|[A-Za-z]{1,2}\s+[A-Za-z]{1,2}\s*\d?|[A-Za-z]+\([A-Za-z0-9]+\)|[0-9A-Za-z]+[:;~-]{2,}[0-9A-Za-z]*|[\u4e00-\u9fff]{1,3}\/[a-zA-Z]{1,3}|[a-z]{1,3}、[a-z]{1,3}|[\u4e00-\u9fff][a-z′']{1,4}[\u4e00-\u9fff])$/i.test(
          asciiText,
        ))
    ) {
      block.kind = "formula";
    }
  }

  return valid.filter((block) => !removed.has(block));
}

/**
 * Keeps every block inside the column it starts in.
 *
 * This is the layout constraint the page model buys: when the page is known to
 * have a gutter at `lo..hi` for this band of rows, a block whose rectangle still
 * reaches across it is one that could not be split (its text runs through the
 * gutter without a break - a wide table row, or a PDF whose text layer puts the
 * two columns' lines in one item). Translating it at that width would draw
 * Chinese over the neighbouring column, so it is cut back to the gutter instead.
 *
 * Blocks that legitimately span the page (the title, a full-width figure caption)
 * are not affected: they sit in bands the corridor does not cover.
 */
function applyColumnConstraints(
  blocks: PageBlock[],
  corridors: Corridor[],
): PageBlock[] {
  for (const block of blocks) {
    if (
      block.fullWidth ||
      block.kind === "table" ||
      (block.column === -1 && isCaptionHeadingLine(block.text))
    ) {
      continue;
    }
    const middle = block.rect.y + block.rect.height / 2;
    const right = block.rect.x + block.rect.width;
    for (const corridor of corridors) {
      if (middle < corridor.top || middle > corridor.bottom) {
        continue;
      }
      if (block.column === -1) {
        const vertOverlap =
          Math.min(block.rect.y + block.rect.height, corridor.bottom) -
          Math.max(block.rect.y, corridor.top);
        if (vertOverlap < block.rect.height * 0.25) {
          continue;
        }
      }
      // Only a block that has real content to the left of the gutter and reaches
      // past it is a merge. A block that starts at or inside the gutter belongs
      // to the right column and must be left alone.
      if (
        right <=
          corridor.hi +
            (block.column === -1 ? Math.max(12, block.fontSize * 1.5) : 0) ||
        corridor.lo - block.rect.x < MIN_COLUMN_TEXT
      ) {
        continue;
      }
      const clamped = corridor.lo - block.rect.x;
      // Never crush a wide prose block down to a narrow toothpick (< 35% of
      // its original width or < 72pt), which happens when an OCR hanging
      // indent fakes a left-margin corridor and would explode the text height.
      if (clamped < Math.max(72, block.rect.width * 0.35)) {
        continue;
      }
      logger.debug(
        MODULE,
        `block at y=${block.rect.y.toFixed(1)} reached across the gutter ` +
          `(${corridor.lo.toFixed(1)}-${corridor.hi.toFixed(1)}): ` +
          `width ${block.rect.width.toFixed(1)} -> ${clamped.toFixed(1)}`,
      );
      block.rect.width = clamped;
    }
  }
  return blocks;
}

/**
 * True when the lines share a right margin, which is what makes "this line stops
 * short" mean "this line ends a paragraph".
 *
 * Justified text fills every line to the margin; ragged-right text (captions,
 * reference lists, centred lines) does not, and there a short line carries no
 * meaning at all.
 */
function isJustified(
  lines: Line[],
  range: { left: number; right: number } | undefined,
): boolean {
  if (!range || lines.length < 2) {
    return false;
  }
  const flush = lines.filter(
    (line) => range.right - line.x1 <= Math.max(1.5, line.fontSize * 0.4),
  ).length;
  return flush / lines.length >= 0.6;
}

/**
 * Reading order: full-width blocks split the page into bands; inside a band the
 * left column comes before the right one, and within a column blocks follow
 * their vertical position. That matches how every paper tested so far reads.
 */
function orderBlocks(blocks: PageBlock[]): PageBlock[] {
  const bands = new Map<PageBlock, number>();
  let band = 0;
  let hasColumnBlocksInBand = false;
  for (const block of [...blocks].sort((a, b) => a.rect.y - b.rect.y)) {
    if (block.column === -1) {
      if (hasColumnBlocksInBand) {
        band++;
        hasColumnBlocksInBand = false;
      }
      bands.set(block, band);
      band++;
    } else {
      bands.set(block, band);
      hasColumnBlocksInBand = true;
    }
  }
  blocks.sort((a, b) => {
    const bandDiff = (bands.get(a) ?? 0) - (bands.get(b) ?? 0);
    if (bandDiff !== 0) {
      return bandDiff;
    }
    if (a.column !== b.column) {
      return a.column - b.column;
    }
    return a.rect.y - b.rect.y;
  });
  // When a narrow notation column ends halfway down a page, the right
  // column changes slot. Its lower paragraphs must still follow its upper
  // ones. Move only disjoint rows on the same physical column in this band.
  for (let i = 1; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.column < 0) continue;
    const r = block.rect;
    let insertAt = i;
    for (let j = i - 1; j >= 0; j--) {
      const other = blocks[j];
      // Do not jump ahead of the preceding row in the same slot.
      if (
        bands.get(other) !== bands.get(block) ||
        other.column === block.column
      )
        break;
      const o = other.rect;
      const overlap =
        Math.min(o.x + o.width, r.x + r.width) - Math.max(o.x, r.x);
      if (
        o.y >= r.y + r.height - 2 &&
        overlap > Math.min(r.width, o.width) * 0.7
      ) {
        insertAt = j;
      }
    }
    if (insertAt < i) {
      blocks.splice(i, 1);
      blocks.splice(insertAt, 0, block);
    }
  }
  return blocks;
}

function rectOf(lines: Line[]): BlockRect {
  const x = Math.min(...lines.map((l) => l.x0));
  const y = Math.min(...lines.map((l) => l.top));
  const x1 = Math.max(...lines.map((l) => l.x1));
  const y1 = Math.max(...lines.map((l) => l.bottom));
  return { x, y, width: Math.max(1, x1 - x), height: Math.max(1, y1 - y) };
}

/**
 * True when a line is set apart from its column on both sides.
 *
 * Prose fills the column, so it touches the left edge; an equation is indented
 * or centred and therefore leaves room on both sides. This is the "standalone
 * centred line" signal for equation detection.
 */
function isStandaloneCentered(
  line: Line,
  range: { left: number; right: number } | undefined,
): boolean {
  if (!range) {
    return false;
  }
  const width = range.right - range.left;
  if (width <= 0) {
    return false;
  }
  const indent = line.x0 - range.left;
  const rightMargin = range.right - line.x1;
  return indent > width * 0.12 && rightMargin > width * 0.12;
}

function joinLines(lines: Line[]): string {
  let joined = "";
  for (const line of lines) {
    const text = line.text.trim();
    if (!text) {
      continue;
    }
    if (!joined) {
      joined = text;
      continue;
    }
    // Rejoin words that the PDF hyphenated at the end of the previous line.
    if (/[A-Za-z]-$/.test(joined) && /^[a-z]/.test(text)) {
      joined = `${joined.slice(0, -1)}${text}`;
    } else {
      joined = `${joined} ${text}`;
    }
  }
  return joined.replace(/\s+/g, " ").trim();
}

/**
 * How many painted path fragments make a vector graphic.
 *
 * A highlight box behind text, an underline, a fraction bar: one or two paths,
 * and text over them must stay translatable. A diagram or a plot draws its
 * boxes, arrows and rules by the dozen, which no prose decoration reaches.
 */
const FIGURE_MIN_PATHS = 8;
/**
 * Some panels draw with very few paths - a minimal line plot is four strokes
 * (two axes and their ticks) yet every label inside it is still figure text. A
 * cluster of at least this many paths spanning a real two-dimensional area is a
 * plot; prose decoration never stacks two strokes in a 40x40pt box.
 */
const FIGURE_MIN_SPARSE_PATHS = 2;
const FIGURE_MIN_SPARSE_SIZE = 40;
/** A figure region is a real two-dimensional area, not a line of rules. */
const FIGURE_MIN_SIZE = 30;
/** Path fragments whose box is nearly the page itself are backgrounds, not figures. */
const FIGURE_MAX_AREA_SHARE = 0.85;
/** Two drawing fragments this close are part of the same graphic. */
const FIGURE_CLUSTER_GAP = 4;
/**
 * Chart annotations hang outside the drawing's own frame, so the drop test runs
 * against two padded bands rather than one bigger rect:
 *
 * - sides/top (x +-12, top -12): tick labels sit left/right of the plot box,
 *   panel letters a line above it;
 * - below (bottom +22, x +-6): the x-axis title's centre sits ~17pt under the
 *   frame, centred on the plot.
 *
 * A plus shape and not a rectangle because a caption can start a few points
 * under the drawing - Extended Data figures run to within 4pt of theirs - and a
 * padded rect would eat its first lines. Both bands also drop small type only:
 * captions are set at 7pt and up, figure furniture (ticks, legends, axis
 * titles) below that, so a caption inside a pad zone still keeps its text.
 */
const FIGURE_PAD_X = 12;
const FIGURE_PAD_TOP = 12;
const FIGURE_PAD_BOTTOM = 22;
const FIGURE_PAD_BELOW_X = 6;
const FIGURE_PAD_MAX_FONT = 7;
/** A real caption may sit in the pad zone below its figure at a small size. */
const FIGURE_CAPTION_START = /^(?:fig(?:ure)?\.?|table|图|表)\s*[A-Za-z]?\d+/i;
/**
 * Panels of one figure are unioned into a single region.
 *
 * A figure's furniture does not stop at its plot box: a legend sits in the gap
 * between two panels, a key-value table beside the bars it explains, a panel
 * letter above the row it names. All of that lives in the white space that
 * separates panels, so two regions overlapping on one axis and within a panel's
 * distance of each other on the other are one figure. Page structure never
 * qualifies: two figures in different columns hold no text in the gutter between
 * them, and two figures stacked in one column always have a caption between,
 * which keeps them further apart than panels of one figure are.
 */
const FIGURE_MERGE_GAP_X = 100;
const FIGURE_MERGE_GAP_Y = 40;

function insideRect(x: number, y: number, rect: BlockRect): boolean {
  return (
    x >= rect.x &&
    x <= rect.x + rect.width &&
    y >= rect.y &&
    y <= rect.y + rect.height
  );
}

/**
 * Unions figure regions that overlap on one axis and sit close on the other.
 *
 * Runs after the figure/ornament filter, so only recognised panels merge - a
 * stray rule near a figure cannot inflate a cluster into qualifying.
 */
function mergeFigureRegions(
  regions: FigureRegionMeta[],
  pageArea = Number.POSITIVE_INFINITY,
): FigureRegionMeta[] {
  const out = regions.map((r) => ({
    rect: { ...r.rect },
    paths: r.paths,
    images: r.images,
  }));
  /**
   * Repeats until stable: absorbing a region widens its host, which can pull in
   * a region that was checked (and skipped) before the host grew.
   */
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < out.length && !merged; i++) {
      for (let j = out.length - 1; j > i; j--) {
        const a = out[i].rect;
        const b = out[j].rect;
        const overlapY =
          Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
        const overlapX =
          Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
        const gapX = Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width));
        const gapY = Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height));
        if (
          !(overlapY > 0 && gapX < FIGURE_MERGE_GAP_X) &&
          !(overlapX > 0 && gapY < FIGURE_MERGE_GAP_Y)
        ) {
          continue;
        }
        const x = Math.min(a.x, b.x);
        const y = Math.min(a.y, b.y);
        const x1 = Math.max(a.x + a.width, b.x + b.width);
        const y1 = Math.max(a.y + a.height, b.y + b.height);
        const mergedArea = (x1 - x) * (y1 - y);
        // Never chain distant decorations/logos into a page-covering box.
        if (mergedArea >= pageArea * 0.65) {
          continue;
        }
        out[i] = {
          rect: { x, y, width: x1 - x, height: y1 - y },
          paths: out[i].paths + out[j].paths,
          images: out[i].images + out[j].images,
        };
        out.splice(j, 1);
        merged = true;
        break;
      }
    }
  }
  return out;
}

/**
 * The visible part of a drawing: where two rects overlap, or null when they do
 * not. Used to cut paths down to their clip - a panel's axis line is drawn
 * hundreds of points long but only the clipped part is on the page.
 */
function intersectRects(a: BlockRect, b: BlockRect): BlockRect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 - x <= 0 || y1 - y <= 0) {
    return null;
  }
  return { x, y, width: x1 - x, height: y1 - y };
}

interface FigureSeed {
  rect: BlockRect;
  isImage: boolean;
}

interface FigureCluster {
  rect: BlockRect;
  paths: number;
  images: number;
}

/**
 * Merges overlapping drawing fragments into figure regions.
 *
 * Why clustering: a plot or a block diagram arrives as dozens of unrelated
 * strokes, rules and fills; only their union is the region the reader sees as
 * "the figure". The merge is a plain union-find over intersecting boxes - the
 * fragments of one graphic touch each other, fragments of different graphics
 * (two plots in different panels) are separated by white space.
 */
function clusterFigureSeeds(seeds: FigureSeed[]): FigureCluster[] {
  const clusters: FigureCluster[] = [];
  for (const seed of seeds) {
    const current: FigureCluster = {
      rect: { ...seed.rect },
      paths: seed.isImage ? 0 : 1,
      images: seed.isImage ? 1 : 0,
    };
    let merged = true;
    while (merged) {
      merged = false;
      for (let i = 0; i < clusters.length; i++) {
        const other = clusters[i];
        const overlaps =
          current.rect.x - FIGURE_CLUSTER_GAP <
            other.rect.x + other.rect.width &&
          other.rect.x - FIGURE_CLUSTER_GAP <
            current.rect.x + current.rect.width &&
          current.rect.y - FIGURE_CLUSTER_GAP <
            other.rect.y + other.rect.height &&
          other.rect.y - FIGURE_CLUSTER_GAP <
            current.rect.y + current.rect.height;
        if (!overlaps) {
          continue;
        }
        const x = Math.min(current.rect.x, other.rect.x);
        const y = Math.min(current.rect.y, other.rect.y);
        const x1 = Math.max(
          current.rect.x + current.rect.width,
          other.rect.x + other.rect.width,
        );
        const y1 = Math.max(
          current.rect.y + current.rect.height,
          other.rect.y + other.rect.height,
        );
        current.rect = { x, y, width: x1 - x, height: y1 - y };
        current.paths += other.paths;
        current.images += other.images;
        clusters.splice(i, 1);
        merged = true;
      }
    }
    clusters.push(current);
  }
  return clusters;
}

/**
 * Raster image rectangles plus the page's vector figure regions.
 *
 * The figure regions are what keep graphics readable: pdf.js returns every
 * stroke, fill and rule a diagram is drawn with, and a diagram is exactly the
 * page area where many such fragments cluster. Text whose center falls inside a
 * cluster is part of the graphic - axis labels, box labels, legends - and is
 * excluded from translation before the layout pass ever sees it. Because the
 * threshold counts *painted* paths, a single highlight box or underline behind
 * prose never qualifies, and captions sit outside the cluster and stay
 * translatable.
 */
async function collectFigureGeometry(handle: {
  page: {
    getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }>;
  };
  util: {
    transform(a: number[], b: number[]): number[];
    applyTransform(point: number[], matrix: number[]): number[];
  };
  viewportTransform: number[];
  height: number;
  width: number;
}): Promise<{
  images: BlockRect[];
  figures: FigureRegionMeta[];
  zebraGroups: ZebraGroup[];
  hRules: BlockRect[];
  formFonts: FormFonts;
}> {
  const OPS = getOps();
  const imageOps = new Set(
    [
      OPS.paintImageXObject,
      OPS.paintInlineImageXObject,
      OPS.paintImageMaskXObject,
    ].filter((value) => typeof value === "number"),
  );
  const clipOps = new Set(
    [OPS.clip, OPS.eoClip].filter((value) => typeof value === "number"),
  );
  const paintPathOps = new Set(
    [
      OPS.stroke,
      OPS.closeStroke,
      OPS.fill,
      OPS.eoFill,
      OPS.fillStroke,
      OPS.eoFillStroke,
      OPS.closeFillStroke,
      OPS.closeEOFillStroke,
    ].filter((value) => typeof value === "number"),
  );
  const ops = await handle.page.getOperatorList();
  const flip = handle.viewportTransform;
  const pageArea = handle.width * handle.height;
  const pageRect: BlockRect = {
    x: 0,
    y: 0,
    width: handle.width,
    height: handle.height,
  };
  const stack: Array<{
    ctm: number[];
    clip: BlockRect;
    form: BlockRect | null;
  }> = [];
  const formFonts: FormFonts = new Map();
  let form: BlockRect | null = null;
  let ctm = [1, 0, 0, 1, 0, 0];
  let clip = pageRect;
  const images: BlockRect[] = [];
  const seeds: FigureSeed[] = [];
  const stripeRects: BlockRect[] = [];
  const hRules: BlockRect[] = [];
  /** Bounding box of the path being built, committed by the next paint op. */
  let pendingPath: BlockRect | null = null;
  /** Individual sub-rectangles inside a batched `constructPath` call. */
  let pendingSubRects: BlockRect[] = [];
  const transformUserRect = (
    ux: number,
    uy: number,
    uw: number,
    uh: number,
  ): BlockRect => {
    const matrix = handle.util.transform(flip, ctm);
    const corners = [
      [ux, uy],
      [ux + uw, uy],
      [ux + uw, uy + uh],
      [ux, uy + uh],
    ].map((point) => handle.util.applyTransform(point, matrix));
    const xs = corners.map((point) => point[0]);
    const ys = corners.map((point) => point[1]);
    return {
      x: Math.min(...xs),
      y: Math.min(...ys),
      width: Math.max(...xs) - Math.min(...xs),
      height: Math.max(...ys) - Math.min(...ys),
    };
  };
  /**
   * Extracts individual sub-rectangles from a single `constructPath` call.
   * Publishers (Wiley/InDesign, LaTeX colortbl) routinely batch all zebra
   * stripes of a table into one `constructPath` + one `fill`, so inspecting
   * only `minMax` hides the individual row stripes behind one tall bounding box.
   */
  const extractSubRects = (args: unknown[]): BlockRect[] => {
    const pathOps = args[0];
    const coords = args[1];
    if (!Array.isArray(pathOps) || !Array.isArray(coords)) {
      return [];
    }
    const rects: BlockRect[] = [];
    let ci = 0;
    let poly: Array<[number, number]> = [];
    const flushPoly = () => {
      if (poly.length >= 4 && poly.length <= 5) {
        const xs = poly.map((p) => p[0]);
        const ys = poly.map((p) => p[1]);
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        const minY = Math.min(...ys);
        const maxY = Math.max(...ys);
        const axisAligned = poly.every(
          ([px, py]) =>
            (Math.abs(px - minX) <= 0.5 || Math.abs(px - maxX) <= 0.5) &&
            (Math.abs(py - minY) <= 0.5 || Math.abs(py - maxY) <= 0.5),
        );
        if (axisAligned && maxX - minX > 0.5 && maxY - minY > 0.5) {
          rects.push(transformUserRect(minX, minY, maxX - minX, maxY - minY));
        }
      }
      poly = [];
    };
    for (const op of pathOps) {
      if (op === OPS.rectangle) {
        flushPoly();
        if (ci + 3 < coords.length) {
          const ux = Number(coords[ci]);
          const uy = Number(coords[ci + 1]);
          const uw = Number(coords[ci + 2]);
          const uh = Number(coords[ci + 3]);
          if (
            Number.isFinite(ux) &&
            Number.isFinite(uy) &&
            Number.isFinite(uw) &&
            Number.isFinite(uh) &&
            (Math.abs(uw) > 0.5 || Math.abs(uh) > 0.5)
          ) {
            rects.push(transformUserRect(ux, uy, uw, uh));
          }
        }
        ci += 4;
      } else if (op === OPS.moveTo) {
        flushPoly();
        if (ci + 1 < coords.length) {
          poly.push([Number(coords[ci]), Number(coords[ci + 1])]);
        }
        ci += 2;
      } else if (op === OPS.lineTo) {
        if (ci + 1 < coords.length) {
          poly.push([Number(coords[ci]), Number(coords[ci + 1])]);
        }
        ci += 2;
      } else if (op === OPS.closePath) {
        flushPoly();
      } else if (op === OPS.curveTo) {
        poly = [];
        ci += 6;
      } else if (op === OPS.curveTo2 || op === OPS.curveTo3) {
        poly = [];
        ci += 4;
      }
    }
    flushPoly();
    return rects;
  };
  /** Page-space box of a path, or null when it could not be measured. */
  const pathBox = (args: unknown[]): BlockRect | null => {
    /**
     * pdf.js precomputes the path's exact bounding box (`minMax`) in path user
     * space; its two corners through the CTM are exact in page space. The flat
     * coordinate list is only a fallback, and a coarse one - pairing points
     * pulls curve control points into the box.
     */
    const minMax = args[2];
    if (
      Array.isArray(minMax) &&
      minMax.length >= 4 &&
      minMax.every((value) => Number.isFinite(value))
    ) {
      const matrix = handle.util.transform(flip, ctm);
      // All four corners: a rotated CTM turns the box into a diamond, and two
      // corners alone would under-measure it.
      const corners = [
        [minMax[0], minMax[1]],
        [minMax[2], minMax[1]],
        [minMax[2], minMax[3]],
        [minMax[0], minMax[3]],
      ].map((point) => handle.util.applyTransform(point, matrix));
      const xs = corners.map((point) => point[0]);
      const ys = corners.map((point) => point[1]);
      return {
        x: Math.min(...xs),
        y: Math.min(...ys),
        width: Math.max(...xs) - Math.min(...xs),
        height: Math.max(...ys) - Math.min(...ys),
      };
    }
    const coords = args[1];
    if (Array.isArray(coords) && coords.length >= 2) {
      const matrix = handle.util.transform(flip, ctm);
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (let j = 0; j + 1 < coords.length; j += 2) {
        const point = handle.util.applyTransform(
          [Number(coords[j]), Number(coords[j + 1])],
          matrix,
        );
        minX = Math.min(minX, point[0]);
        minY = Math.min(minY, point[1]);
        maxX = Math.max(maxX, point[0]);
        maxY = Math.max(maxY, point[1]);
      }
      return {
        x: minX,
        y: minY,
        width: maxX - minX,
        height: maxY - minY,
      };
    }
    return null;
  };
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const args = ops.argsArray[i];
    if (
      fn === OPS.save ||
      fn === OPS.paintFormXObjectBegin ||
      fn === OPS.beginGroup
    ) {
      stack.push({ ctm, clip, form });
      if (fn === OPS.save) continue;
      // A transparent Form XObject carries its BBox on the enclosing group.
      // The group's matrix transforms only its bounds, whereas the form's
      // own matrix also applies to all drawing operations inside the form.
      const group =
        fn === OPS.beginGroup
          ? (args[0] as { matrix?: number[]; bbox?: number[] })
          : null;
      const matrix = group ? group.matrix : args[0];
      const bbox = group ? group.bbox : args[1];
      const parent = ctm;
      if (Array.isArray(matrix) && matrix.length === 6)
        ctm = handle.util.transform(ctm, matrix);
      if (
        Array.isArray(bbox) &&
        bbox.length === 4 &&
        bbox.every(Number.isFinite)
      ) {
        const box = transformUserRect(
          bbox[0],
          bbox[1],
          bbox[2] - bbox[0],
          bbox[3] - bbox[1],
        );
        clip = intersectRects(clip, box) ?? { x: 0, y: 0, width: 0, height: 0 };
        form = clip;
      }
      if (group) ctm = parent;
    } else if (fn === OPS.setFont && typeof args[0] === "string") {
      const name = args[0];
      const bounds = formFonts.get(name);
      if (!form) formFonts.set(name, null);
      else if (bounds === undefined) formFonts.set(name, [form]);
      else if (bounds && !bounds.includes(form)) bounds.push(form);
    } else if (
      fn === OPS.restore ||
      fn === OPS.paintFormXObjectEnd ||
      fn === OPS.endGroup
    ) {
      const state = stack.pop();
      if (state) {
        ctm = state.ctm;
        clip = state.clip;
        form = state.form;
      }
    } else if (
      fn === OPS.transform &&
      Array.isArray(args) &&
      args.length >= 6
    ) {
      ctm = handle.util.transform(ctm, args as number[]);
    } else if (fn === OPS.constructPath && Array.isArray(args)) {
      const box = pathBox(args);
      if (box && (box.width > 0.5 || box.height > 0.5)) {
        pendingPath = box;
      }
      pendingSubRects = extractSubRects(args);
    } else if (clipOps.has(fn)) {
      /**
       * The path just built becomes the clip: panels draw far outside their
       * frame and cut the overflow off (axis paths run past the panel), so only
       * the intersection is visible geometry.
       */
      if (pendingPath) {
        const next = intersectRects(clip, pendingPath);
        clip = next ?? { x: 0, y: 0, width: 0, height: 0 };
      }
      pendingPath = null;
      pendingSubRects = [];
    } else if (paintPathOps.has(fn)) {
      const isFilledOp =
        fn === OPS.fill ||
        fn === OPS.eoFill ||
        fn === OPS.fillStroke ||
        fn === OPS.eoFillStroke ||
        fn === OPS.closeFillStroke ||
        fn === OPS.closeEOFillStroke;
      // A stroked horizontal rule has zero geometric height. Test it with a
      // hairline thickness before the area-based intersection discards it.
      if (
        !isFilledOp &&
        pendingPath &&
        pendingPath.width >= 110 &&
        pendingPath.height === 0
      ) {
        const rule = intersectRects(clip, {
          ...pendingPath,
          y: pendingPath.y - 0.25,
          height: 0.5,
        });
        if (rule && rule.width >= 110) hRules.push(rule);
      }
      const visible = pendingPath ? intersectRects(clip, pendingPath) : null;
      const subVisible = pendingSubRects
        .map((r) => intersectRects(clip, r))
        .filter((r): r is BlockRect => r !== null);
      const rectParts = subVisible.length
        ? subVisible
        : visible
          ? [visible]
          : [];
      for (const part of rectParts) {
        if (part.width * part.height >= pageArea * FIGURE_MAX_AREA_SHARE) {
          continue;
        }
        if (part.width >= 110 && part.height <= 3) {
          hRules.push(part);
        } else if (
          isFilledOp &&
          part.width >= 24 &&
          part.height >= 6 &&
          part.height <= 48
        ) {
          stripeRects.push(part);
        }
      }
      if (
        visible &&
        visible.width * visible.height < pageArea * FIGURE_MAX_AREA_SHARE
      ) {
        seeds.push({ rect: visible, isImage: false });
      }
      pendingPath = null;
      pendingSubRects = [];
    } else if (imageOps.has(fn)) {
      pendingPath = null;
      pendingSubRects = [];
      const matrix = handle.util.transform(flip, ctm);
      const p0 = handle.util.applyTransform([0, 0], matrix);
      const p1 = handle.util.applyTransform([1, 1], matrix);
      const rect = intersectRects(clip, {
        x: Math.min(p0[0], p1[0]),
        y: Math.min(p0[1], p1[1]),
        width: Math.abs(p1[0] - p0[0]),
        height: Math.abs(p1[1] - p0[1]),
      });
      // Skip hairline or absurd rects (masks, tiling artefacts).
      if (rect && rect.width > 4 && rect.height > 4) {
        images.push(rect);
        seeds.push({ rect, isImage: true });
      }
    }
  }
  const mergedRowStripes = mergeHorizontalStripes(stripeRects);
  const zebraGroups = buildZebraGroups(mergedRowStripes);
  const zebraSourceSet = new Set(
    stripeRects.filter((raw) =>
      zebraGroups.some(
        (g) =>
          raw.y >= g.rect.y - 2 &&
          raw.y + raw.height <= g.rect.y + g.rect.height + 2 &&
          raw.x >= g.rect.x - 2 &&
          raw.x + raw.width <= g.rect.x + g.rect.width + 2,
      ),
    ),
  );
  const figureSeeds = zebraSourceSet.size
    ? seeds.filter((seed) => !zebraSourceSet.has(seed.rect))
    : seeds;
  const clusters = clusterFigureSeeds(figureSeeds);
  const figures = mergeFigureRegions(
    clusters
      .filter(
        (cluster) =>
          (cluster.paths >= FIGURE_MIN_PATHS ||
            cluster.images > 0 ||
            (cluster.paths >= FIGURE_MIN_SPARSE_PATHS &&
              cluster.rect.width >= FIGURE_MIN_SPARSE_SIZE &&
              cluster.rect.height >= FIGURE_MIN_SPARSE_SIZE)) &&
          cluster.rect.width >= FIGURE_MIN_SIZE &&
          cluster.rect.height >= FIGURE_MIN_SIZE,
      )
      .map((cluster) => ({
        rect: cluster.rect,
        paths: cluster.paths,
        images: cluster.images,
      })),
    pageArea,
  );
  if (figures.length) {
    logger.debug(
      MODULE,
      `figure regions: ${figures
        .map(
          ({ rect, paths }) =>
            `x ${rect.x.toFixed(0)}-${(rect.x + rect.width).toFixed(0)} y ${rect.y.toFixed(
              0,
            )}-${(rect.y + rect.height).toFixed(0)} (${paths}p)`,
        )
        .join(", ")}`,
    );
  }
  return { images, figures, zebraGroups, hRules, formFonts };
}

/**
 * Merges horizontally adjacent cell-level shaded rectangles on the same row
 * into full-width row stripes before zebra-group detection. Publishers such as
 * Wiley/InDesign often paint each table cell's gray shading individually rather
 * than as a single full-width bar.
 */
export function mergeHorizontalStripes(rects: BlockRect[]): BlockRect[] {
  if (!rects.length) {
    return [];
  }
  const sorted = [...rects].sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: BlockRect[][] = [];
  for (const rect of sorted) {
    const row = rows.find(
      (bucket) =>
        Math.abs(bucket[0].y - rect.y) <= 2.5 &&
        Math.abs(bucket[0].height - rect.height) <= 2.5,
    );
    if (row) {
      row.push(rect);
    } else {
      rows.push([rect]);
    }
  }
  const merged: BlockRect[] = [];
  for (const row of rows) {
    row.sort((a, b) => a.x - b.x);
    let current = { ...row[0] };
    for (let i = 1; i < row.length; i++) {
      const next = row[i];
      const gap = next.x - (current.x + current.width);
      if (gap <= 6) {
        const right = Math.max(current.x + current.width, next.x + next.width);
        const top = Math.min(current.y, next.y);
        const bottom = Math.max(
          current.y + current.height,
          next.y + next.height,
        );
        current = {
          x: current.x,
          y: top,
          width: right - current.x,
          height: bottom - top,
        };
      } else {
        if (current.width >= 110) {
          merged.push(current);
        }
        current = { ...next };
      }
    }
    if (current.width >= 110) {
      merged.push(current);
    }
  }
  return merged;
}

/**
 * Groups identical-width horizontal shaded bands stacked vertically (zebra-
 * striped tables such as Wiley Table 1 and Table 2).
 */
export function buildZebraGroups(stripes: BlockRect[]): ZebraGroup[] {
  if (stripes.length < 3) {
    return [];
  }
  const sorted = [...stripes].sort((a, b) => a.y - b.y || a.x - b.x);
  const used = new Set<BlockRect>();
  const groups: ZebraGroup[] = [];

  for (const seed of sorted) {
    if (used.has(seed)) {
      continue;
    }
    const members: BlockRect[] = [seed];
    let bottom = seed.y + seed.height;
    for (const candidate of sorted) {
      if (candidate === seed || used.has(candidate)) {
        continue;
      }
      if (
        Math.abs(candidate.x - seed.x) > 6 ||
        Math.abs(candidate.width - seed.width) > 6
      ) {
        continue;
      }
      const gap = candidate.y - bottom;
      if (gap < -2 || gap > 48) {
        continue;
      }
      members.push(candidate);
      bottom = Math.max(bottom, candidate.y + candidate.height);
    }
    if (members.length >= 3) {
      for (const m of members) {
        used.add(m);
      }
      const x = Math.min(...members.map((m) => m.x));
      const y = Math.min(...members.map((m) => m.y));
      const x1 = Math.max(...members.map((m) => m.x + m.width));
      const y1 = Math.max(...members.map((m) => m.y + m.height));
      if (y1 - y >= 40) {
        groups.push({
          rect: { x, y, width: x1 - x, height: y1 - y },
          stripes: members,
        });
      }
    }
  }
  return groups;
}
