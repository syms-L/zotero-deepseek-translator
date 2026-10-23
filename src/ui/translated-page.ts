import { logger } from "../core/logger";
import type { PageRecord, SegmentRecord } from "../core/types";

/**
 * Draws the translated page.
 *
 * The page is built on top of the *original* rendered page rather than from
 * scratch:
 *
 *   1. the original page is painted as the background, so equations, figures,
 *      symbols, rules and every other non-prose element stay exactly as they
 *      were typeset, in exactly their original relative position;
 *   2. each block that has a translation is erased (the original English leaves
 *      the page) and the Chinese is drawn into the same rectangle;
 *   3. blocks without a translation are left untouched, so the page shows at a
 *      glance what is translated and what is not.
 *
 * This replaced an approach that redrew everything from scratch. Re-typesetting
 * mathematics was the core problem: a PDF's text layer mangles formulas
 * (`1⁄4` for "=", `ð` for "("), so drawing that text produced convincing-looking
 * nonsense, and copying narrow strips around each formula dragged neighbouring
 * prose along with it.
 */

const MODULE = "translated-page";

const FONT_STACK =
  '"Segoe UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif';

/**
 * Never shrink below this share of the original type size. Kept low because
 * leaving a block unreadably small is worse than losing layout fidelity, and
 * overflow pushes the following text out of place.
 */
const MIN_FONT_SCALE = 0.52;
/** Leading bounds used when stretching a translation to fill its box. */
const MIN_LEADING = 1.06;
const MAX_LEADING = 2.1;
/** Padding around an erased region, so no English pixels survive at the edges. */
const ERASE_PADDING = 1.5;

export interface TranslatedPageOptions {
  page: PageRecord;
  /** Rendered original page: the background and the source of erased regions. */
  sourceCanvas: HTMLCanvasElement | null;
  canvas: HTMLCanvasElement;
  /** PDF points -> CSS pixels. */
  scale: number;
  devicePixelRatio: number;
  /**
   * Segments the reader asked to see in the original language again.
   *
   * Their translation stays in the model and the cache; skipping them here means
   * the block is neither erased nor redrawn, so the original page shows through.
   * Edit mode drives this set - clicking a translated block toggles it.
   */
  hiddenSegments?: ReadonlySet<string>;
}

export interface TranslatedPageResult {
  translatedBlocks: number;
  pendingBlocks: number;
  /** True when a block needed more room than its original rectangle. */
  overflowed: boolean;
  /** Rendered lines, used by the transparent selectable text layer. */
  textItems: TranslatedTextItem[];
}

export interface TranslatedTextItem {
  text: string;
  left: number;
  top: number;
  fontSize: number;
}

interface LaidOutBlock {
  segment: SegmentRecord;
  lines: string[];
  fontSize: number;
  left: number;
  top: number;
  width: number;
  height: number;
  /** First-line indent, already scaled to CSS pixels. */
  indent: number;
  /** Distance between the baselines of two lines of this block. */
  lineHeight: number;
}

export function renderTranslatedPage(
  options: TranslatedPageOptions,
): TranslatedPageResult {
  const { page, canvas, sourceCanvas } = options;
  const context = canvas.getContext(
    "2d",
  ) as unknown as CanvasRenderingContext2D | null;
  if (!context) {
    return {
      translatedBlocks: 0,
      pendingBlocks: 0,
      overflowed: false,
      textItems: [],
    };
  }
  const scale = options.scale > 0 ? options.scale : 1;
  const dpr = Math.min(2, options.devicePixelRatio || 1);
  const pageWidth = page.width * scale;
  const pageHeight = page.height * scale;

  // Lay the translated blocks out first: their size decides the canvas height.
  const { blocks, overflowed } = layoutBlocks(
    page,
    context,
    scale,
    dpr,
    options.hiddenSegments,
  );
  const extraHeight = blocks.reduce(
    (bottom, block) => Math.max(bottom, block.top + block.height + 6),
    pageHeight,
  );
  const cssHeight = Math.max(pageHeight, extraHeight);

  canvas.width = Math.max(1, Math.round(pageWidth * dpr));
  canvas.height = Math.max(1, Math.round(cssHeight * dpr));
  Object.assign(canvas.style, {
    width: `${Math.round(pageWidth)}px`,
    height: `${Math.round(cssHeight)}px`,
  });

  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, pageWidth, cssHeight);

  // 1. The original page is the background.
  if (sourceCanvas && sourceCanvas.width > 0) {
    try {
      context.drawImage(
        sourceCanvas,
        0,
        0,
        sourceCanvas.width,
        sourceCanvas.height,
        0,
        0,
        pageWidth,
        pageHeight,
      );
    } catch (error) {
      logger.warn(
        MODULE,
        `could not paint the original page: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * 2. Erase before drawing anything: every block's original position (so no
   *    English survives under the Chinese) *and* its final position (which
   *    differs when a block was pushed down).
   *
   *    Both passes must finish before the first `fillText`. Clearing a rect
   *    immediately before its own text - which is what the first version of this
   *    code did - also clears whatever was already drawn there: the cover's
   *    highlight rows sit 7 CSS px apart while the erase box is padded 1.5 px on
   *    every side, so each bullet's box ate the top third of the Chinese above
   *    it and the text looked doubled and half-erased.
   */
  for (const block of blocks) {
    erase(context, block.segment, scale);
    context.fillStyle = "#ffffff";
    context.fillRect(
      block.left - ERASE_PADDING,
      block.top - ERASE_PADDING,
      block.width + ERASE_PADDING * 2,
      block.height + ERASE_PADDING * 2,
    );
  }

  // 3. Draw the translations.
  for (const block of blocks) {
    context.font = fontFor(block.fontSize);
    context.textBaseline = "top";
    context.fillStyle = "#1a1a1a";
    block.lines.forEach((line, index) => {
      const x = index === 0 ? block.left + block.indent : block.left;
      context.fillText(
        line,
        snapToGrid(x, dpr),
        snapToGrid(block.top + index * block.lineHeight, dpr),
      );
    });
  }

  logger.debug(
    MODULE,
    `page ${page.pageIndex + 1}: translated=${blocks.length} ` +
      `pending=${page.segments.length - blocks.length}` +
      (overflowed ? " (a block needed more room)" : ""),
  );
  const textItems = blocks.flatMap((block) =>
    block.lines.map((line, index) => ({
      text: line,
      left: index === 0 ? block.left + block.indent : block.left,
      top: block.top + index * block.lineHeight,
      fontSize: block.fontSize,
    })),
  );
  return {
    translatedBlocks: blocks.length,
    pendingBlocks: page.segments.length - blocks.length,
    overflowed,
    textItems,
  };
}

function layoutBlocks(
  page: PageRecord,
  context: CanvasRenderingContext2D,
  scale: number,
  dpr: number,
  hiddenSegments?: ReadonlySet<string>,
): { blocks: LaidOutBlock[]; overflowed: boolean } {
  const blocks: LaidOutBlock[] = [];
  const cursors = new Map<number, number>();
  let overflowed = false;

  for (const segment of page.segments) {
    // Only prose with a finished translation replaces anything on the page.
    if (segment.kind !== "paragraph" || !segment.targetText) {
      continue;
    }
    // The reader switched this block back to the original language: leaving it
    // out means the background page keeps its own text there.
    if (hiddenSegments?.has(segment.segmentID)) {
      continue;
    }
    /**
     * A translation identical to the source means there was nothing to
     * translate - the model echoes identifiers, code and fragments of
     * mathematics. Drawing it would replace correctly typeset text with the
     * PDF's mangled text layer, so the original is left in place.
     */
    if (normalize(segment.targetText) === normalize(segment.sourceText)) {
      continue;
    }
    const left = segment.rect.x * scale;
    const top0 = segment.rect.y * scale;
    const width = Math.max(24, segment.rect.width * scale);
    const boxHeight = Math.max(8, segment.rect.height * scale);
    const maxFont = Math.max(6, segment.fontSize * scale);

    /**
     * Type size and position are snapped to the device pixel grid before
     * drawing. Without it Chinese at the size of a 7.5pt paper is rasterised at
     * a fractional pixel size on a fractional baseline, and the strokes come out
     * hollow and mushy - CJK glyphs have far more strokes per em than the Latin
     * they replace, so they are the first to suffer.
     */
    let fontSize = snapToGrid(maxFont, dpr);
    /**
     * The paragraph's first-line indent. Capped at a quarter of the column so a
     * badly measured indent can never eat a whole line.
     */
    const indent = Math.min(width * 0.25, Math.max(0, segment.indent * scale));
    let lines = wrapText(
      context,
      segment.targetText,
      width,
      fontFor(fontSize),
      indent,
    );
    while (
      lines.length * fontSize * MIN_LEADING > boxHeight &&
      fontSize > maxFont * MIN_FONT_SCALE
    ) {
      const next = snapToGrid(fontSize * 0.93, dpr);
      if (next >= fontSize) {
        // Snapping rounded back to the same size: stop instead of looping.
        break;
      }
      fontSize = next;
      lines = wrapText(
        context,
        segment.targetText,
        width,
        fontFor(fontSize),
        indent,
      );
    }

    /**
     * Stretch the leading so the translation fills exactly the rectangle the
     * original text occupied.
     *
     * Chinese says the same thing in fewer lines than English. Without this the
     * translated page drifts out of step with the original: every block ends
     * early, leaves a white gap, and the paragraphs below no longer line up.
     */
    const lineHeightThatFills = boxHeight / Math.max(1, lines.length);
    let lineHeight = Math.min(
      Math.max(lineHeightThatFills, fontSize * MIN_LEADING),
      fontSize * MAX_LEADING,
    );
    let height = lines.length * lineHeight;
    if (height > boxHeight + 1) {
      // Did not fit even at the smallest type size: keep the block in place and
      // let it use the space below.
      overflowed = true;
      lineHeight = fontSize * MIN_LEADING;
      height = lines.length * lineHeight;
    }

    const column = segment.column;
    // A block is drawn where the original text was. Only one that genuinely did
    // not fit pushes the following block down, and only by its overflow.
    const previousBottom = cursors.get(column) ?? 0;
    const top = Math.max(top0, previousBottom);
    blocks.push({
      segment,
      lines,
      fontSize,
      left,
      top,
      width,
      height,
      indent,
      lineHeight,
    });
    cursors.set(column, top + height + 1);
  }
  return { blocks, overflowed };
}

function erase(
  context: CanvasRenderingContext2D,
  segment: SegmentRecord,
  scale: number,
): void {
  context.fillStyle = "#ffffff";
  context.fillRect(
    segment.rect.x * scale - ERASE_PADDING,
    segment.rect.y * scale - ERASE_PADDING,
    segment.rect.width * scale + ERASE_PADDING * 2,
    segment.rect.height * scale + ERASE_PADDING * 2,
  );
}

function fontFor(fontSize: number): string {
  return `${fontSize.toFixed(2)}px ${FONT_STACK}`;
}

/** Snaps a CSS length onto the device pixel grid. */
function snapToGrid(value: number, dpr: number): number {
  return Math.round(value * dpr) / dpr;
}

/** Whitespace-insensitive comparison, for "is this the same text" checks. */
function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Greedy wrap that also breaks between CJK characters and inside long tokens.
 *
 * `firstIndent` narrows the first line only - the same thing a paragraph's
 * first-line indent does to the text that follows it.
 */
function wrapText(
  context: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  font: string,
  firstIndent = 0,
): string[] {
  context.font = font;
  const lines: string[] = [];
  const widthFor = (index: number) =>
    index === 0 ? Math.max(8, maxWidth - firstIndent) : maxWidth;
  for (const paragraph of text.split(/\n+/)) {
    if (!paragraph.trim()) {
      continue;
    }
    let current = "";
    const pushCurrent = () => {
      if (current.trim()) {
        lines.push(current.trimEnd());
      }
      current = "";
    };
    for (const token of tokenize(paragraph)) {
      // A token wider than the box (a DOI, a long identifier) has to be broken
      // by character, or it would be drawn outside its column.
      if (
        !/\s/.test(token) &&
        context.measureText(token).width > widthFor(lines.length)
      ) {
        for (const character of token) {
          if (
            current &&
            context.measureText(current + character).width >
              widthFor(lines.length)
          ) {
            pushCurrent();
          }
          current += character;
        }
        continue;
      }
      if (
        current &&
        context.measureText(current + token).width > widthFor(lines.length)
      ) {
        pushCurrent();
        current = token.trimStart();
      } else {
        current += token;
      }
    }
    pushCurrent();
  }
  return lines.length ? lines : [text];
}

/**
 * Splits into units that may be broken between: words for Latin text, single
 * characters for CJK (Chinese has no spaces, so word-based wrapping would
 * overflow its box).
 */
function tokenize(text: string): string[] {
  return (
    text.match(
      /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]|[^\s\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]+|\s+/g,
    ) ?? [text]
  );
}
