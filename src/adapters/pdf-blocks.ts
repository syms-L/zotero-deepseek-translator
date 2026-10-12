import { logger } from "../core/logger";
import { looksLikeFormula, looksLikeSymbolText } from "../core/text-segmenter";
import { hasMathSymbol, looksLikeProseLine } from "../core/text-segmenter";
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
  /** First-line indent in PDF points, relative to `rect.x`. */
  indent: number;
  /** 0 = left column, 1 = right column, -1 = spans the page. */
  column: number;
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
  /(CMMI|CMSY|CMEX|CMR\d*|MSAM|MSBM|Euler|EUSM|Symbol|MathematicalPi|STIX|XITS|LatinModern|mtmi|mtsy|MathJax|MJX|Dingbats)/i;

interface Line {
  top: number;
  bottom: number;
  x0: number;
  x1: number;
  fontSize: number;
  text: string;
  mathFont: boolean;
  /**
   * True when the line mixes at least two font sizes - the signature of
   * superscripts and subscripts set inline with the base text. Ordinary prose
   * keeps one size per line, so this (combined with a math character) is a
   * reliable formula signal the text alone cannot give.
   */
  mixedSizes: boolean;
}

/** Character with its position in page space, used while building lines. */
interface TextChar {
  str: string;
  x: number;
  x1: number;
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
interface TableCandidate {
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
 * How far a row may sit outside a corridor's supporting rows and still be split
 * at it. Covers a band's first/last line when it happens to lack the wide space
 * the rest of the band has.
 */
const GUTTER_Y_MARGIN = 12;
/** The whole run after a gap that is just an equation number, e.g. "(2)". */
const EQUATION_NUMBER_RUN = /^\(\d{1,3}[a-z]?\)$/;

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

/**
 * A drop cap is one glyph (at most two, twice for good measure) set far larger
 * than the line it opens. The count and the ratio together are what keep the
 * rule off lines of mathematics, whose glyphs mix sizes on purpose.
 */
const DROP_CAP_MAX_GLYPHS = 2;
/** How much larger than the line's other glyphs a drop cap has to be. */
const DROP_CAP_RATIO = 1.4;

/** A line that opens a list item: it starts a block of its own. */
const BULLET_START = /^[•·‣▪◦●○◆■□※*]\s*/u;
/**
 * A line that opens a *numbered* list item ("1. ", "2) ").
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
const NUMBERED_ITEM_START = /^\d{1,2}[.)]\s+\S/u;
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

export async function extractPageLayout(
  attachmentID: number,
  pageIndex: number,
): Promise<PageLayout> {
  const handle = await getPageHandle(attachmentID, pageIndex);
  let images: BlockRect[] = [];
  let figures: BlockRect[] = [];
  try {
    const geometry = await collectFigureGeometry(handle);
    images = geometry.images;
    figures = geometry.figures;
  } catch (error) {
    logger.debug(
      MODULE,
      `figure geometry unavailable for page ${pageIndex + 1}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const content = await handle.page.getTextContent();
  const { lines, corridors, tables } = buildLines(
    content.items,
    handle,
    handle.width,
    figures,
  );
  const blocks = groupBlocks(lines, handle.width, corridors, tables);

  logger.debug(
    MODULE,
    `page ${pageIndex + 1}: ${lines.length} line(s) -> ${blocks.length} block(s), ` +
      `${images.length} image(s), ${figures.length} figure region(s)`,
  );
  return {
    width: handle.width,
    height: handle.height,
    blocks,
    images,
    tables: tables.map((table) => table.rect),
    gutters: corridors.map((corridor) => ({
      lo: corridor.lo,
      hi: corridor.hi,
      top: corridor.top,
      bottom: corridor.bottom,
    })),
  };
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
  figures: BlockRect[],
): { lines: Line[]; corridors: Corridor[]; tables: TableRegion[] } {
  const chars: TextChar[] = [];
  let figureChars = 0;
  for (const item of items) {
    if (!item.str || !item.str.trim()) {
      continue;
    }
    const m = handle.util.transform(handle.viewportTransform, item.transform);
    const fontSize = Math.hypot(m[2], m[3]) || item.height || 10;
    const x = m[4];
    // The viewport transform already flips pdf.js's y-up user space into y-down
    // page space, so m[5] is the baseline measured from the top. Negating it
    // here flipped the whole page and scattered every block.
    const baseline = m[5];
    const char: TextChar = {
      str: item.str,
      x,
      x1: x + (item.width || 0),
      top: baseline - fontSize * 0.85,
      bottom: baseline + fontSize * 0.3,
      fontSize,
      fontName: item.fontName ?? "",
    };
    /**
     * Text inside a figure region is part of the graphic - axis labels, diagram
     * box labels, legends. Translating it destroyed the figure, so it is dropped
     * before rows (and therefore gutters and tables) are built: the figure's own
     * text must not be able to fake the page's column structure.
     */
    if (
      figures.some((rect) => {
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
      figureChars += item.str.length;
      continue;
    }
    chars.push(char);
  }
  if (figureChars) {
    logger.debug(
      MODULE,
      `dropped ${figureChars} char(s) inside ${figures.length} figure region(s)`,
    );
  }
  if (!chars.length) {
    return { lines: [], corridors: [], tables: [] };
  }
  // PDF y grows upwards; negating it makes "top" increase downwards, which
  // matches every other coordinate in this code base.
  chars.sort((a, b) => a.top - b.top || a.x - b.x);

  // 1. Group characters into visual rows, ignoring columns for now.
  const rows: TextChar[][] = [];
  for (const char of chars) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(char.top - row[0].top) <= row[0].fontSize * 0.5) {
      row.push(char);
    } else {
      rows.push([char]);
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
   * Three or more gutters running through the same rows are a table's grid, not
   * the page's columns: they must not split anything (that is what turned every
   * cell into its own segment) and they must not constrain the prose around
   * them.
   */
  const tables = detectTables(rows, allGutters, figures);
  const tableGutters = new Set(tables.flatMap((table) => table.gutters));
  const corridors = allGutters.filter((gutter) => !tableGutters.has(gutter));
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
    row.sort((a, b) => a.x - b.x);
    const cuts: number[] = [];
    for (const corridor of corridors) {
      const index = splitIndexAt(row, corridor);
      if (index > 0) {
        cuts.push(index);
      }
    }
    cuts.sort((a, b) => a - b);
    let start = 0;
    for (const cut of cuts) {
      if (cut > start) {
        lines.push(makeLine(row.slice(start, cut)));
        start = cut;
      }
    }
    if (start < row.length) {
      lines.push(makeLine(row.slice(start)));
    }
  }
  return {
    lines: lines.sort((a, b) => a.top - b.top),
    corridors,
    tables: tables.map((table) => table.region),
  };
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
): TableCandidate[] {
  if (corridors.length < MIN_TABLE_GUTTERS) {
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
  for (const band of bands) {
    if (band.length < MIN_TABLE_GUTTERS) {
      continue;
    }
    // Inside the margin a corridor keeps for its own band sits the rows that
    // actually carried the gutters - the table, without its caption.
    const topLimit =
      Math.min(...band.map((item) => item.top)) + GUTTER_Y_MARGIN;
    const bottomLimit =
      Math.max(...band.map((item) => item.bottom)) - GUTTER_Y_MARGIN;
    const gridRows: TextChar[][] = [];
    for (const row of rows) {
      const rowTop = Math.min(...row.map((char) => char.top));
      if (rowTop < topLimit || rowTop > bottomLimit) {
        continue;
      }
      const sorted = [...row].sort((a, b) => a.x - b.x);
      const crossed = band.some(
        (corridor) => splitIndexAt(sorted, corridor) > 0,
      );
      if (crossed) {
        gridRows.push(sorted);
      }
    }
    if (gridRows.length < MIN_TABLE_ROWS) {
      continue;
    }
    const crossings = gridRows.reduce(
      (sum, row) =>
        sum + band.filter((corridor) => splitIndexAt(row, corridor) > 0).length,
      0,
    );
    /**
     * A real grid's rows run through most of its columns - that is what the
     * gutters are: the white space between cells that carry text. A false band
     * (a figure's sub-panels chained onto the page's column gutter) rows cross
     * only one or two of its gutters, so a low mean rejects it.
     */
    if (crossings < gridRows.length * band.length * 0.5) {
      logger.debug(
        MODULE,
        `rejected table candidate: ${band.length} gutters, ${gridRows.length} ` +
          `crossing row(s), mean crossings ${(crossings / gridRows.length).toFixed(1)}`,
      );
      continue;
    }
    logger.debug(
      MODULE,
      `table candidate: ${band.length} gutters (${band
        .map(
          (corridor) => `${corridor.lo.toFixed(1)}-${corridor.hi.toFixed(1)}`,
        )
        .join(", ")}), ${gridRows.length} crossing row(s), ` +
        `band y ${topLimit.toFixed(0)}-${bottomLimit.toFixed(0)}`,
    );
    /**
     * Every row between the first and last one that carries the grid belongs
     * to the table - not just the rows that cross a gutter.
     *
     * A cell's text wraps on its own: "IR proximity, acc, encoders" in the
     * sensing column is a row with a single item and no gap at all, so it never
     * crossed a gutter and stayed behind as prose when only the crossing rows
     * were claimed.
     */
    const gridLeft = Math.min(
      ...gridRows.map((row) => Math.min(...row.map((char) => char.x))),
    );
    const gridRight = Math.max(
      ...gridRows.map((row) => Math.max(...row.map((char) => char.x1))),
    );
    const tableRows = rows.filter((row) => {
      const top = Math.min(...row.map((char) => char.top));
      if (
        top < topLimit - TABLE_ROW_TOLERANCE ||
        top > bottomLimit + TABLE_ROW_TOLERANCE
      ) {
        return false;
      }
      // ... and stay inside the table, so a caption or a line of prose that
      // happens to sit in the same band is not swallowed.
      const left = Math.min(...row.map((char) => char.x));
      const right = Math.max(...row.map((char) => char.x1));
      return left >= gridLeft - 1 && right <= gridRight + 1;
    });
    const rect = rectOf(tableRows.map((row) => makeLine(row)));
    /**
     * A ruled table is text; a figure is graphics, and the two cannot share
     * area. A candidate whose region covers a figure region is therefore a
     * false grid - the page's column gutter chained with gaps inside figures
     * laid out below it - and accepting it swallowed whole pages of prose into
     * a single never-translated block. The inset lets a real table that merely
     * touches a figure's edge survive the test.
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
        )} covers figure region x ${covering.x.toFixed(0)}-${(
          covering.x + covering.width
        ).toFixed(0)} y ${covering.y.toFixed(0)}-${(
          covering.y + covering.height
        ).toFixed(0)}`,
      );
      continue;
    }
    const text = tableRows
      .map((row) => makeLine(row).text)
      .filter(Boolean)
      .join(" ");
    tables.push({
      gutters: band,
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
  return tables;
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
      .replace(/\s+/gu, "");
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
    const corridorOfGroup = (): Corridor | null => {
      if (!group.length) {
        return null;
      }
      const lo = Math.max(...group.map((gap) => gap.lo));
      const hi = Math.min(...group.map((gap) => gap.hi));
      if (hi <= lo) {
        return null;
      }
      const top = Math.min(...group.map((gap) => rows[gap.row][0].top));
      const bottom = Math.max(
        ...group.map((gap) => {
          const row = rows[gap.row];
          return row[0].top + row[0].fontSize * 1.15;
        }),
      );
      const enoughGaps = group.length >= MIN_GUTTER_ROWS;
      /**
       * At least two rows must have put the gap here, however wide and
       * well-supported the corridor looks. One row is a line that happened to
       * break wide - an inline formula, a stretched justified space - and the
       * rows around it read as two columns only because that one row's band
       * happens to hold them.
       */
      const relaxed =
        group.length >= 2 &&
        hi - lo >= pageWidth * MIN_WIDE_GUTTER_SHARE &&
        countCorridorSupport(rows, top, bottom, lo, hi) >= MIN_GUTTER_ROWS;
      if (!enoughGaps && !relaxed) {
        return null;
      }
      return { lo, hi, rows: group.length, top, bottom };
    };
    const flush = () => {
      const corridor = corridorOfGroup();
      if (corridor) {
        clustered.push(corridor);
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
    .map((corridor) => ({
      ...corridor,
      top: corridor.top - GUTTER_Y_MARGIN,
      bottom: corridor.bottom + GUTTER_Y_MARGIN,
    }))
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
    const host = kept.find(
      (other) =>
        other.top < corridor.bottom &&
        corridor.top < other.bottom &&
        corridor.lo - other.hi < NESTED_GUTTER_DISTANCE,
    );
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

/**
 * How many rows inside a corridor's band agree with it.
 *
 * A row agrees when it sits wholly on one side of the corridor, or when it has a
 * gap that spans it. A row whose text runs straight through the corridor with no
 * break does not: that row is one that the corridor would wrongly cut. Used to
 * admit a corridor that fewer than MIN_GUTTER_ROWS rows produced a gap for but
 * whose surrounding band still reads as two columns (see corridorOfGroup).
 */
function countCorridorSupport(
  rows: TextChar[][],
  top: number,
  bottom: number,
  lo: number,
  hi: number,
): number {
  let count = 0;
  for (const row of rows) {
    if (!row.length) {
      continue;
    }
    const rowTop = row[0].top;
    if (rowTop < top || rowTop > bottom) {
      continue;
    }
    const sorted = [...row].sort((a, b) => a.x - b.x);
    const left = sorted[0].x;
    const right = sorted[sorted.length - 1].x1;
    if (
      right <= lo + GUTTER_EDGE_TOLERANCE ||
      left >= hi - GUTTER_EDGE_TOLERANCE
    ) {
      count++;
      continue;
    }
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i - 1].x1 <= hi + 0.5 && sorted[i].x >= lo - 0.5) {
        count++;
        break;
      }
    }
  }
  return count;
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
    if (row[index - 1].x1 > corridor.hi + 0.5) {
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
    top: number;
    bottom: number;
    fontSize: number;
    fontName: string;
  }>,
): Line {
  chars.sort((a, b) => a.x - b.x);
  let text = "";
  let previousEnd: number | null = null;
  let mathFont = false;
  let minSize = Number.POSITIVE_INFINITY;
  let maxSize = 0;
  for (const char of chars) {
    if (previousEnd !== null) {
      const gap = char.x - previousEnd;
      // pdf.js usually keeps spaces in `str`; this only repairs the gaps it
      // drops, which is what produced "atScienceDirect" from the flat text.
      if (gap > char.fontSize * 0.25 && !text.endsWith(" ")) {
        text += " ";
      }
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
   * The line's type size.
   *
   * Normally the largest glyph size, but a drop cap is an exception: some
   * journals set a paragraph's first letter two or three times the body size
   * ("T his review ..."). Taken at face value that made the line it opens three
   * times the size of every other line in its paragraph, so the paragraph was
   * cut in two there and its translation was drawn at the cap's scale - the
   * "font sizes do not agree" a reader sees.
   *
   * The cap is recognised as a *single* oversized glyph: at most two glyphs sit
   * at the maximum, and that maximum is at least 1.4x the size most of the
   * glyphs are set in. A line of mathematics mixes base and script sizes on
   * purpose and keeps its maximum, so no ordinary line changes size.
   */
  const atMaxSize = chars.filter(
    (char) => char.fontSize >= maxSize - 0.01,
  ).length;
  const dominantSize = dominantFontSize(chars);
  const dropCap =
    atMaxSize <= DROP_CAP_MAX_GLYPHS &&
    maxSize >= dominantSize * DROP_CAP_RATIO;
  return {
    top: Math.min(...chars.map((c) => c.top)),
    bottom: Math.max(...chars.map((c) => c.bottom)),
    x0: Math.min(...chars.map((c) => c.x)),
    x1: Math.max(...chars.map((c) => c.x1)),
    fontSize: dropCap ? dominantSize : maxSize,
    text: text.replace(/\s+/g, " ").trim(),
    mathFont,
    // Sub- and superscripts sit at roughly 70% of the base size; ordinary
    // mixed prose (e.g. a footnote marker) does not cluster enough small
    // glyphs to trip this.
    mixedSizes: maxSize > 0 && minSize < maxSize * 0.72,
  };
}

function assignColumn(
  line: Line,
  corridors: Corridor[],
  pageWidth: number,
): number {
  /**
   * A page with no gutter is one column, however wide its lines are.
   *
   * Without this the centre test below filed a ragged last line separately from
   * the rest of its paragraph: every full line reaches past the middle and is
   * marked full-width (-1), while the short tail ("robots.", "rowed from
   * physics.") stops before it and was filed under the left column (0). Columns
   * are grouped independently, so each paragraph came back as two blocks - the
   * body under one id and its last line under another - and the tail was sent to
   * the model (and drawn) as a sentence of its own.
   */
  if (!corridors.length) {
    return -1;
  }
  const midpoint = pageWidth / 2;
  const spansCentre = line.x0 < midpoint * 0.9 && line.x1 > midpoint * 1.1;
  if (
    spansCentre ||
    (line.x0 < pageWidth * 0.12 && line.x1 > pageWidth * 0.88)
  ) {
    return -1;
  }
  return (line.x0 + line.x1) / 2 < midpoint ? 0 : 1;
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
function dominantFontSize(items: Array<{ fontSize: number }>): number {
  const counts = new Map<number, number>();
  for (const item of items) {
    const size = Math.round(item.fontSize * 10) / 10;
    counts.set(size, (counts.get(size) ?? 0) + 1);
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
function isFragmentLine(line: Line, bodyFontSize: number): boolean {
  const compact = line.text.replace(/\s+/gu, "");
  if (!compact) {
    return true;
  }
  if (line.fontSize < bodyFontSize * FRAGMENT_FONT_SHARE) {
    return true;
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
  if (looksLikeProseLine(line.text)) {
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
  corridors: Corridor[],
  tables: TableRegion[],
): PageBlock[] {
  /**
   * A table's rows are not prose. They are pulled out here and replaced by one
   * block, so the original table stays as printed and no cell is ever sent to
   * the model on its own.
   */
  const tableRowTops = new Set(tables.flatMap((table) => table.rowTops));
  const prose = lines.filter(
    (line) => !tableRowTops.has(Math.round(line.top * 10) / 10),
  );
  /**
   * Lines are grouped *per column*.
   *
   * Walking them in page order instead looks equivalent but is not: rows of a
   * two-column page alternate left, right, left, right, so every line appears to
   * switch column and each one becomes its own block - which is how a page ended
   * up with 122 blocks instead of a dozen paragraphs.
   */
  const byColumn = new Map<number, Line[]>();
  for (const line of prose) {
    const column = assignColumn(line, corridors, pageWidth);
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

  const blocks: PageBlock[] = [];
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
      (line, index) => !isFormula[index] && isFragmentLine(line, bodyFontSize),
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
        });
      }
      index = end;
    }
    let pending: Line[] = [];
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
    const flush = () => {
      if (!pending.length) {
        return;
      }
      const text = joinLines(pending);
      const verbatim =
        !looksLikeProseLine(text) &&
        (looksLikeFormula(text) || looksLikeSymbolText(text));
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
        text,
        rect,
        fontSize: Math.max(...pending.map((line) => line.fontSize)),
        /**
         * Measured against the final rectangle, so a block clamped to its column
         * cannot also gain an indent it never had.
         */
        indent: Math.max(0, pending[0].x0 - rect.x),
        column,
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
        continue;
      }
      /**
       * A numbered item does too. Its marker is the only signal that the prose
       * before it and the prose after it are different points: without it the
       * item's opening line merged into the paragraph above (the intro
       * sentence), so the whole list came out as one run-on paragraph.
       */
      if (NUMBERED_ITEM_START.test(line.text)) {
        flush();
        pending = [line];
        continue;
      }
      /**
       * A paragraph continues while the leading stays regular. Sentence-ending
       * punctuation is *not* a paragraph break; what breaks a paragraph is extra
       * space between lines or a change of type size (a heading before body text).
       */
      const sameTypeSize = Math.abs(line.fontSize - previous.fontSize) <= 1;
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
      const sameStart =
        Math.abs(line.x0 - previous.x0) <= startTolerance ||
        Math.abs(line.x0 - pending[0].x0) <= startTolerance;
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
      const columnLeft = Math.min(...pending.map((item) => item.x0));
      const indented = line.x0 - columnLeft > Math.max(3, line.fontSize * 0.8);
      /**
       * A list item is set with a hanging indent: the marker sits on the column
       * edge and every wrapped line under it is indented. The indent test would
       * read each of those wrapped lines as a new paragraph, cutting the item
       * into one block per line - and a one-line-tall block cannot hold the
       * Chinese, which then shrinks or spills onto the item below. While the
       * block still opens a list item and the line above has not finished a
       * sentence, the indent is that hanging indent, not a paragraph start.
       */
      const hangingIndent =
        (BULLET_START.test(pending[0].text) ||
          NUMBERED_ITEM_START.test(pending[0].text)) &&
        !SENTENCE_END.test(previous.text);
      const endsParagraph =
        ((indented && !hangingIndent) ||
          (isJustified(pending, columnRange) &&
            columnRange !== undefined &&
            SENTENCE_END.test(previous.text) &&
            columnRange.right - previous.x1 >
              Math.max(6, previous.fontSize * 1.2))) &&
        previous.fontSize === line.fontSize;
      if (sameTypeSize && regularLeading && sameStart && !endsParagraph) {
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
  return orderBlocks(
    applyColumnConstraints([...blocks, ...tableBlocks], corridors),
  );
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
    const middle = block.rect.y + block.rect.height / 2;
    const right = block.rect.x + block.rect.width;
    for (const corridor of corridors) {
      if (middle < corridor.top || middle > corridor.bottom) {
        continue;
      }
      // Only a block that has real content to the left of the gutter and reaches
      // past it is a merge. A block that starts at or inside the gutter belongs
      // to the right column and must be left alone.
      if (
        right <= corridor.hi ||
        corridor.lo - block.rect.x < MIN_COLUMN_TEXT
      ) {
        continue;
      }
      const clamped = corridor.lo - block.rect.x;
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
  for (const block of [...blocks].sort((a, b) => a.rect.y - b.rect.y)) {
    bands.set(block, band);
    if (block.column === -1) {
      band++;
    }
  }
  return blocks.sort((a, b) => {
    const bandDiff = (bands.get(a) ?? 0) - (bands.get(b) ?? 0);
    if (bandDiff !== 0) {
      return bandDiff;
    }
    if (a.column !== b.column) {
      return a.column - b.column;
    }
    return a.rect.y - b.rect.y;
  });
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
  return lines
    .map((line, index) => {
      const text = line.text.trim();
      if (index === 0) {
        return text;
      }
      // Rejoin words that the PDF hyphenated across a line break.
      if (text && /[A-Za-z]-$/.test(text)) {
        return text.slice(0, -1);
      }
      return ` ${text}`;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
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
function mergeFigureRegions(rects: BlockRect[]): BlockRect[] {
  const out = rects.map((rect) => ({ ...rect }));
  /**
   * Repeats until stable: absorbing a region widens its host, which can pull in
   * a region that was checked (and skipped) before the host grew.
   */
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < out.length && !merged; i++) {
      for (let j = out.length - 1; j > i; j--) {
        const a = out[i];
        const b = out[j];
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
        out[i] = { x, y, width: x1 - x, height: y1 - y };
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
  height: number;
  width: number;
}): Promise<{ images: BlockRect[]; figures: BlockRect[] }> {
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
  const flip = [1, 0, 0, -1, 0, handle.height];
  const pageArea = handle.width * handle.height;
  const pageRect: BlockRect = {
    x: 0,
    y: 0,
    width: handle.width,
    height: handle.height,
  };
  const stack: Array<{ ctm: number[]; clip: BlockRect }> = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  let clip = pageRect;
  const images: BlockRect[] = [];
  const seeds: FigureSeed[] = [];
  /** Bounding box of the path being built, committed by the next paint op. */
  let pendingPath: BlockRect | null = null;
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
    if (fn === OPS.save) {
      stack.push({ ctm: ctm.slice(), clip });
    } else if (fn === OPS.restore) {
      const state = stack.pop();
      if (state) {
        ctm = state.ctm;
        clip = state.clip;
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
    } else if (paintPathOps.has(fn)) {
      const visible = pendingPath ? intersectRects(clip, pendingPath) : null;
      if (
        visible &&
        visible.width * visible.height < pageArea * FIGURE_MAX_AREA_SHARE
      ) {
        seeds.push({ rect: visible, isImage: false });
      }
      pendingPath = null;
    } else if (imageOps.has(fn)) {
      pendingPath = null;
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
  const clusters = clusterFigureSeeds(seeds);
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
      .map((cluster) => cluster.rect),
  );
  if (figures.length) {
    logger.debug(
      MODULE,
      `figure regions: ${figures
        .map(
          (rect) =>
            `x ${rect.x.toFixed(0)}-${(rect.x + rect.width).toFixed(0)} y ${rect.y.toFixed(
              0,
            )}-${(rect.y + rect.height).toFixed(0)}`,
        )
        .join(", ")}`,
    );
  }
  return { images, figures };
}
