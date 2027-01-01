import { logger } from "../core/logger";
import type {
  BlockRect,
  InlineFormulaRun,
  PageRecord,
  SegmentRecord,
} from "../core/types";
import type { ReaderThemePalette } from "../core/reader-layout";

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
 *      inline formulas are copied back as source-page raster patches while the
 *      surrounding sentence is reflowed;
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
  '"PingFang SC", "Noto Sans CJK SC", "Source Han Sans SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif';

/** Soft ink tone used on light pages instead of harsh #000000. */
export function resolveReadableInkColor(foreground: string): string {
  return foreground.trim().toUpperCase() === "#000000" ? "#1c2026" : foreground;
}

/**
 * Never shrink body prose below 85% of its source type size so adjacent
 * paragraphs on the same page always share a harmonious, readable font size.
 */
const MIN_FONT_SCALE = 0.85;
/** Leading bounds kept in a narrow, cohesive CJK range (matching rich HTML). */
const MIN_LEADING = 1.34;
const MAX_LEADING = 1.58;
/** Padding around an erased region, tight enough to avoid nibbling box borders. */
const ERASE_PADDING = 1.0;

const themedSourceCache = new WeakMap<
  HTMLCanvasElement,
  { key: string; canvas: HTMLCanvasElement }
>();

const sampledPixelCache = new WeakMap<
  HTMLCanvasElement,
  { key: string; width: number; height: number; data: Uint8ClampedArray }
>();

export interface PlacedBlockBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  sourceTop: number;
  sourceBottom: number;
}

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
  /** Match the surrounding native Reader theme. */
  readerTheme?: ReaderThemePalette;
  /** Incremented whenever the source canvas has been repainted. */
  sourceRevision?: number;
  colorScheme?: "light" | "dark";
}

export interface TranslatedPageResult {
  translatedBlocks: number;
  pendingBlocks: number;
  /** True when a block needed more room than its original rectangle. */
  overflowed: boolean;
  /** Rendered lines, used by the transparent selectable text layer. */
  textItems: TranslatedTextItem[];
  /** Structured formulas that must be rendered by the browser's MathML engine. */
  mathItems: TranslatedMathItem[];
}

export interface TranslatedTextItem {
  text: string;
  left: number;
  top: number;
  fontSize: number;
}

export interface TranslatedMathItem {
  mathml: string;
  left: number;
  top: number;
  width: number;
  height: number;
  fontSize: number;
}

interface LaidOutBlock {
  segment: SegmentRecord;
  lines: RichLine[];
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

/**
 * Rectangles that keep their source coordinates while translated prose reflows.
 *
 * Formula, table and image content is deliberately not redrawn. Those regions
 * are therefore immovable obstacles: moving a shorter Chinese paragraph upward
 * must stop before touching them.
 */
export function collectFixedLayoutRegions(
  page: PageRecord,
  hiddenSegments: ReadonlySet<string> = new Set(),
): BlockRect[] {
  const pageArea = Math.max(1, page.width * page.height);
  return [
    ...page.images.filter((image) => {
      const share = (image.width * image.height) / pageArea;
      // Exclude full-page background / OCR underlay images
      if (
        share >= 0.72 ||
        (image.width >= page.width * 0.88 && image.height >= page.height * 0.82)
      ) {
        return false;
      }
      // Exclude thin full-height/full-width decorative margin or border stripes
      if (
        (image.width < 28 && image.height > page.height * 0.7) ||
        (image.height < 18 && image.width > page.width * 0.7)
      ) {
        return false;
      }
      return true;
    }),
    ...page.segments
      .filter((segment) => !hasVisibleTranslation(segment, hiddenSegments))
      .map((segment) => segment.rect),
  ];
}

/** True when a segment contributes translated prose to the page. */
export function hasVisibleTranslation(
  segment: SegmentRecord,
  hiddenSegments: ReadonlySet<string> = new Set(),
): boolean {
  if (
    (segment.kind !== "paragraph" && segment.kind !== "reference") ||
    !segment.targetText ||
    hiddenSegments.has(segment.segmentID)
  ) {
    return false;
  }
  if (normalize(segment.targetText) === normalize(segment.sourceText)) {
    return false;
  }
  // If the translation has no CJK characters and matches the source ignoring
  // whitespace (e.g. an author line "Jolle W. Jolles 1,2,3" -> "Jolle W. Jolles1,2,3"),
  // keep the original PDF typography intact instead of overwriting superscripts.
  if (
    !HAS_CJK.test(segment.targetText) &&
    !HAS_CJK.test(segment.sourceText) &&
    compactIdentity(segment.targetText) === compactIdentity(segment.sourceText)
  ) {
    return false;
  }
  return true;
}

const HAS_CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

function compactIdentity(text: string): string {
  return text.replace(/[\s\u00a0]+/g, "").toLowerCase();
}

/**
 * Share the vertical constraints between canvas, HTML and PDF export. Measure
 * list pitch from the next visible paragraph in the same horizontal space.
 * Ordinary body text keeps its normal size unless space actually runs out.
 */
export function blockTypography(
  page: PageRecord,
  index: number,
  proposedTop: number,
  fixedRegions: readonly BlockRect[],
  scale: number,
  hiddenSegments?: ReadonlySet<string>,
): { leading: number; heightBudget?: number; drift: number } {
  const segment = page.segments[index];
  const { x, y, width, height } = segment.rect;
  const font = Math.max(6, segment.fontSize * scale);
  const top = y * scale;
  const drift = Math.max(0, proposedTop - top);
  const single = height * scale <= font * 1.65;
  let nextTop = Infinity;
  for (let i = index + 1; i < page.segments.length; i++) {
    const other = page.segments[i];
    const r = other.rect;
    if (
      r.y * scale > top + 1 &&
      r.y * scale < nextTop &&
      (Math.min(x + width, r.x + r.width) - Math.max(x, r.x)) * scale > 2 &&
      hasVisibleTranslation(other, hiddenSegments)
    ) {
      nextTop = r.y * scale;
    }
  }

  const pitch = nextTop - top;
  let leading = 1.48;
  if (single) {
    leading =
      pitch <= font * 1.85
        ? Math.max(1.12, Math.min(1.36, (pitch - 0.5) / font))
        : 1.28;
  } else if (segment.kind === "reference") {
    leading = 1.32;
  } else if (pitch - height * scale < font * 0.45) {
    leading = 1.38;
  }
  if (drift > font) {
    leading = Math.max(
      single ? 1.1 : 1.2,
      leading - Math.min(0.24, (drift / font - 1) * 0.06),
    );
  }

  const fixed = nextFixedTop(segment, fixedRegions, scale);
  const pageEnd =
    page.height > 0 && y + height <= page.height + 4
      ? page.height * scale - 2
      : Infinity;
  const limit = Math.min(
    pageEnd,
    fixed === null ? Infinity : fixed - 1.5,
    // Recover drift within an existing gap, without squeezing intersecting
    // source rectangles (e.g. a side label inside a taller paragraph).
    pitch >= height * scale - 1 ? nextTop - 0.5 : Infinity,
  );
  const available = limit - proposedTop;
  const target = Math.max(height * scale, font * leading + 1);
  return {
    leading,
    drift,
    heightBudget: available < target ? Math.max(6, available) : undefined,
  };
}

function paragraphGap(sourceGap: number): number {
  return Math.max(0.5, Math.min(2, sourceGap));
}

/**
 * Proposes the vertical start of a translated block using 2D horizontal overlap
 * against every previously placed translated block (regardless of column ID).
 */
export function proposeBlockTop(
  left: number,
  right: number,
  sourceTop: number,
  placed: readonly PlacedBlockBox[],
): number {
  let top = sourceTop;
  for (const box of placed) {
    if (Math.min(right, box.right) - Math.max(left, box.left) <= 2) continue;
    if (box.sourceTop <= sourceTop + 1) {
      top = Math.max(
        top,
        box.bottom + paragraphGap(sourceTop - box.sourceBottom),
      );
    }
  }
  return top;
}

/**
 * Resolves a block's final vertical position so it overlaps neither fixed
 * source regions (figures, tables, equations) nor any previously placed
 * translated block sharing horizontal space.
 */
export function finalizeBlockTop(
  proposedTop: number,
  blockHeight: number,
  segment: SegmentRecord,
  fixedRegions: readonly BlockRect[],
  placed: readonly PlacedBlockBox[],
  scale: number,
): number {
  const left = segment.rect.x * scale;
  const right = (segment.rect.x + segment.rect.width) * scale;
  let top = proposedTop;
  for (let pass = 0; pass <= fixedRegions.length + placed.length; pass++) {
    let nextTop = resolveTranslationTop(
      top,
      blockHeight,
      segment,
      fixedRegions,
      scale,
    );
    for (const box of placed) {
      if (Math.min(right, box.right) - Math.max(left, box.left) <= 2) {
        continue;
      }
      const sep = paragraphGap(segment.rect.y * scale - box.sourceBottom);
      if (nextTop < box.bottom + sep && nextTop + blockHeight > box.top) {
        nextTop = Math.max(nextTop, box.bottom + sep);
      }
    }
    if (Math.abs(nextTop - top) < 0.01) {
      break;
    }
    top = nextTop;
  }
  return top;
}

/**
 * Samples the actual local background color behind a block on the themed
 * source canvas (e.g. a gray abstract box, tinted sidebar, or white paper).
 *
 * Uses a sparse 6x4 interior grid and takes the 75th (light theme) or 25th
 * (dark theme) luminance percentile so dark/light text strokes never skew the
 * background color and the translated text blends seamlessly into colored boxes.
 */
export function sampleBlockBackground(
  sourceCanvas: HTMLCanvasElement | null,
  page: Pick<PageRecord, "width" | "height">,
  rect: BlockRect,
  theme: ReaderThemePalette,
  sourceRevision = 0,
): string {
  if (!sourceCanvas || sourceCanvas.width <= 0 || page.width <= 0) {
    return theme.background;
  }
  const pixels = getThemedSourcePixels(sourceCanvas, theme, sourceRevision);
  if (!pixels) {
    return theme.background;
  }
  const scaleX = pixels.width / page.width;
  const scaleY = pixels.height / page.height;
  const x0 = Math.max(
    0,
    Math.min(pixels.width - 1, Math.floor(rect.x * scaleX)),
  );
  const y0 = Math.max(
    0,
    Math.min(pixels.height - 1, Math.floor(rect.y * scaleY)),
  );
  const x1 = Math.max(
    x0,
    Math.min(pixels.width - 1, Math.ceil((rect.x + rect.width) * scaleX)),
  );
  const y1 = Math.max(
    y0,
    Math.min(pixels.height - 1, Math.ceil((rect.y + rect.height) * scaleY)),
  );

  const insetX = Math.max(0, Math.floor((x1 - x0) * 0.1));
  const insetY = Math.max(0, Math.floor((y1 - y0) * 0.14));
  const sx0 = Math.min(x1, x0 + insetX);
  const sx1 = Math.max(sx0, x1 - insetX);
  const sy0 = Math.min(y1, y0 + insetY);
  const sy1 = Math.max(sy0, y1 - insetY);

  const samples: Array<{ lum: number; r: number; g: number; b: number }> = [];
  const cols = 7;
  const rows = 5;
  for (let row = 0; row < rows; row++) {
    const sy = Math.round(sy0 + ((sy1 - sy0) * (row + 0.5)) / rows);
    for (let col = 0; col < cols; col++) {
      const sx = Math.round(sx0 + ((sx1 - sx0) * (col + 0.5)) / cols);
      const offset = (sy * pixels.width + sx) * 4;
      const r = pixels.data[offset];
      const g = pixels.data[offset + 1];
      const b = pixels.data[offset + 2];
      const a = pixels.data[offset + 3];
      if (a < 200) {
        continue;
      }
      samples.push({
        lum: 0.2126 * r + 0.7152 * g + 0.0722 * b,
        r,
        g,
        b,
      });
    }
  }
  if (!samples.length) {
    return theme.background;
  }
  samples.sort((a, b) => a.lum - b.lum);
  const bgRgb = parseHexColor(theme.background);
  const fgRgb = parseHexColor(theme.foreground);
  const isDarkTheme =
    bgRgb &&
    fgRgb &&
    0.2126 * bgRgb[0] + 0.7152 * bgRgb[1] + 0.0722 * bgRgb[2] <
      0.2126 * fgRgb[0] + 0.7152 * fgRgb[1] + 0.0722 * fgRgb[2];
  // Discard ink-colored pixels (~30% darkest on light pages, ~30% brightest on
  // dark pages), then pick the dominant quantized background color cluster so
  // touching a white paper margin outside a tinted box cannot skew the sample.
  const trimCount = Math.floor(samples.length * 0.3);
  const bgCandidates = isDarkTheme
    ? samples.slice(0, Math.max(1, samples.length - trimCount))
    : samples.slice(Math.min(samples.length - 1, trimCount));
  const buckets = new Map<string, typeof samples>();
  for (const s of bgCandidates) {
    const key = `${s.r >> 3},${s.g >> 3},${s.b >> 3}`;
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.push(s);
    } else {
      buckets.set(key, [s]);
    }
  }
  let bestBucket = bgCandidates;
  let bestCount = -1;
  for (const bucket of buckets.values()) {
    if (bucket.length > bestCount) {
      bestCount = bucket.length;
      bestBucket = bucket;
    }
  }
  const picked = bestBucket[Math.floor(bestBucket.length / 2)];
  return `#${toHexByte(picked.r)}${toHexByte(picked.g)}${toHexByte(picked.b)}`;
}

/**
 * Samples the original foreground ink color inside a block on the themed
 * source canvas. Preserves intentional accent colors (such as orange "OPEN"
 * badges, blue IEEE titles, or green Frontiers headings) while keeping normal
 * neutral black/dark-gray prose at the soft readable theme ink color.
 */
export function sampleBlockForeground(
  sourceCanvas: HTMLCanvasElement | null,
  page: Pick<PageRecord, "width" | "height">,
  rect: BlockRect,
  theme: ReaderThemePalette,
  sourceRevision = 0,
): string {
  const fallback = resolveReadableInkColor(theme.foreground);
  if (!sourceCanvas || sourceCanvas.width <= 0 || page.width <= 0) {
    return fallback;
  }
  const bgRgb = parseHexColor(theme.background);
  const fgRgb = parseHexColor(theme.foreground);
  const isDarkTheme =
    bgRgb &&
    fgRgb &&
    0.2126 * bgRgb[0] + 0.7152 * bgRgb[1] + 0.0722 * bgRgb[2] <
      0.2126 * fgRgb[0] + 0.7152 * fgRgb[1] + 0.0722 * fgRgb[2];
  // Only preserve accent colors on light/sepia pages; dark mode remaps ink.
  if (isDarkTheme) {
    return fallback;
  }
  const pixels = getThemedSourcePixels(sourceCanvas, theme, sourceRevision);
  if (!pixels) {
    return fallback;
  }
  const scaleX = pixels.width / page.width;
  const scaleY = pixels.height / page.height;
  const x0 = Math.max(
    0,
    Math.min(pixels.width - 1, Math.floor(rect.x * scaleX)),
  );
  const y0 = Math.max(
    0,
    Math.min(pixels.height - 1, Math.floor(rect.y * scaleY)),
  );
  const x1 = Math.max(
    x0,
    Math.min(pixels.width - 1, Math.ceil((rect.x + rect.width) * scaleX)),
  );
  const y1 = Math.max(
    y0,
    Math.min(pixels.height - 1, Math.ceil((rect.y + rect.height) * scaleY)),
  );

  const coloredInk: Array<{ r: number; g: number; b: number; chroma: number }> =
    [];
  let totalInk = 0;
  const stepX = Math.max(1, Math.floor((x1 - x0) / 14));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 8));
  for (let sy = y0; sy <= y1; sy += stepY) {
    for (let sx = x0; sx <= x1; sx += stepX) {
      const offset = (sy * pixels.width + sx) * 4;
      const r = pixels.data[offset];
      const g = pixels.data[offset + 1];
      const b = pixels.data[offset + 2];
      const a = pixels.data[offset + 3];
      if (a < 200) {
        continue;
      }
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (lum > 205) {
        continue;
      }
      totalInk++;
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      if (chroma >= 38) {
        coloredInk.push({ r, g, b, chroma });
      }
    }
  }
  if (totalInk < 3 || coloredInk.length < Math.max(2, totalInk * 0.45)) {
    return fallback;
  }
  coloredInk.sort((a, b) => b.chroma - a.chroma);
  const picked = coloredInk[Math.floor(coloredInk.length * 0.25)];
  return `#${toHexByte(picked.r)}${toHexByte(picked.g)}${toHexByte(picked.b)}`;
}

/**
 * Returns the character length of a translated run-in bold lead-in phrase
 * (e.g. "主动 Ornstein–Uhlenbeck 粒子。" -> 26), or 0 if no clear boundary.
 */
export function findLeadInBoundary(text: string): number {
  const trimmed = text.trimStart();
  const leadingSpaces = text.length - trimmed.length;
  const maxScan = Math.min(trimmed.length, 44);
  for (let i = 2; i < maxScan; i++) {
    const ch = trimmed[i];
    if (ch === "。" || ch === "：" || ch === ":") {
      return leadingSpaces + i + 1;
    }
    if (ch === "." && (i + 1 >= trimmed.length || /\s/.test(trimmed[i + 1]))) {
      return leadingSpaces + i + 1;
    }
  }
  return 0;
}

function toHexByte(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, "0");
}

function getThemedSourcePixels(
  sourceCanvas: HTMLCanvasElement,
  theme: ReaderThemePalette,
  sourceRevision: number,
): { width: number; height: number; data: Uint8ClampedArray } | null {
  const width = sourceCanvas.width;
  const height = sourceCanvas.height;
  const key = [
    sourceRevision,
    width,
    height,
    theme.background,
    theme.foreground,
    String(theme.invertImages ?? false),
  ].join("|");
  const cached = sampledPixelCache.get(sourceCanvas);
  if (cached && cached.key === key) {
    return cached;
  }
  const targetCanvas = resolveThemedSourceCanvas(
    sourceCanvas,
    theme,
    sourceRevision,
  );
  // Downscale large canvases to a compact thumbnail (<= 160px wide) before
  // `getImageData` so hardware-accelerated Gecko canvases never stall the main
  // thread for 50-150ms doing a full-resolution GPU->CPU readback on page turn.
  const MAX_SAMPLE_WIDTH = 160;
  let readCanvas: HTMLCanvasElement = targetCanvas;
  if (targetCanvas.width > MAX_SAMPLE_WIDTH && targetCanvas.height > 0) {
    const sampleDoc = targetCanvas.ownerDocument ?? sourceCanvas.ownerDocument;
    if (sampleDoc) {
      const thumb = sampleDoc.createElement("canvas");
      const ratio = MAX_SAMPLE_WIDTH / targetCanvas.width;
      thumb.width = MAX_SAMPLE_WIDTH;
      thumb.height = Math.max(1, Math.round(targetCanvas.height * ratio));
      const thumbCtx = thumb.getContext("2d", {
        willReadFrequently: true,
      }) as unknown as CanvasRenderingContext2D | null;
      if (thumbCtx) {
        thumbCtx.drawImage(targetCanvas, 0, 0, thumb.width, thumb.height);
        readCanvas = thumb;
      }
    }
  }
  const ctx = readCanvas.getContext("2d", {
    willReadFrequently: true,
  }) as unknown as CanvasRenderingContext2D | null;
  if (!ctx) {
    return null;
  }
  try {
    const imageData = ctx.getImageData(
      0,
      0,
      readCanvas.width,
      readCanvas.height,
    );
    const entry = {
      key,
      width: imageData.width,
      height: imageData.height,
      data: imageData.data,
    };
    sampledPixelCache.set(sourceCanvas, entry);
    return entry;
  } catch {
    return null;
  }
}

/**
 * Resolves a reflowed paragraph against fixed source regions.
 *
 * A paragraph cannot jump above the closest untranslated region that originally
 * preceded it. If its measured height would still touch a fixed region, it is
 * placed below that region instead of painting over it.
 */
export function resolveTranslationTop(
  proposedTop: number,
  blockHeight: number,
  segment: SegmentRecord,
  fixedRegions: readonly BlockRect[],
  scale: number,
): number {
  const left = segment.rect.x * scale;
  const right = (segment.rect.x + segment.rect.width) * scale;
  const sourceTop = segment.rect.y * scale;
  const sourceBottom = (segment.rect.y + segment.rect.height) * scale;
  let top = proposedTop;
  let preceding: BlockRect | null = null;

  for (const region of fixedRegions) {
    if (!overlapsHorizontally(left, right, region, scale)) {
      continue;
    }
    const regionBottom = (region.y + region.height) * scale;
    // Only treat a region as strictly preceding when it actually ended at or
    // above `sourceTop`; an enclosing background/panel that extends past
    // `sourceTop` must never teleport the paragraph to `regionBottom`.
    if (
      region.y * scale < sourceTop &&
      regionBottom <= sourceTop + 4 &&
      (!preceding || region.y > preceding.y)
    ) {
      preceding = region;
    }
  }
  if (preceding) {
    const regionBottom = (preceding.y + preceding.height) * scale;
    const sourceGap = Math.max(0, sourceTop - regionBottom);
    top = Math.max(top, regionBottom + sourceGap);
  }

  for (let attempt = 0; attempt <= fixedRegions.length; attempt++) {
    let pushedTop = top;
    for (const region of fixedRegions) {
      if (!overlapsHorizontally(left, right, region, scale)) {
        continue;
      }
      const regionTop = region.y * scale;
      const regionBottom = (region.y + region.height) * scale;
      // Never teleport a paragraph below a fixed region that started at or
      // below the paragraph's own original top (e.g., an equation, figure,
      // inset graphical abstract, or partial OCR image strip overlapping the
      // paragraph): doing so inverts reading order and triggers cascading
      // downward avalanches.
      if (regionTop >= sourceTop - 4) {
        continue;
      }
      // If the fixed region vertically encloses or heavily overlaps the
      // paragraph in the original PDF (e.g., text printed inside a shaded
      // panel or over a partial OCR image strip), keep the paragraph in place
      // instead of ejecting it below the panel.
      const sourceOverlap =
        Math.min(sourceBottom, regionBottom) - Math.max(sourceTop, regionTop);
      if (
        (regionTop <= sourceTop + 4 && regionBottom >= sourceBottom - 4) ||
        sourceOverlap > (sourceBottom - sourceTop) * 0.45
      ) {
        continue;
      }
      if (top < regionBottom + 2 && top + blockHeight > regionTop) {
        pushedTop = Math.max(pushedTop, regionBottom + 2);
      }
    }
    if (Math.abs(pushedTop - top) < 0.01) {
      break;
    }
    top = pushedTop;
  }
  return top;
}

/**
 * Top of the closest fixed region after a source block in the same column.
 *
 * A lead-in such as "ort can be written as follow," must remain above its
 * equation. This boundary lets the renderer shrink that short line rather than
 * moving the whole line below the equation.
 */
export function nextFixedTop(
  segment: SegmentRecord,
  fixedRegions: readonly BlockRect[],
  scale: number,
): number | null {
  const left = segment.rect.x * scale;
  const right = (segment.rect.x + segment.rect.width) * scale;
  const sourceTop = segment.rect.y * scale;
  let top: number | null = null;
  for (const region of fixedRegions) {
    const regionTop = region.y * scale;
    if (
      regionTop >= sourceTop &&
      overlapsHorizontally(left, right, region, scale) &&
      (top === null || regionTop < top)
    ) {
      top = regionTop;
    }
  }
  return top;
}

interface RichLine {
  tokens: RichToken[];
}

type RichToken =
  | {
      kind: "text";
      text: string;
      width: number;
    }
  | {
      kind: "formula";
      formula: InlineFormulaRun;
      width: number;
      height: number;
    };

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
      mathItems: [],
    };
  }
  const scale = options.scale > 0 ? options.scale : 1;
  const dpr = Math.min(3, Math.max(1, options.devicePixelRatio || 1));
  const theme =
    options.readerTheme ??
    (options.colorScheme === "dark"
      ? {
          background: "#2E3440",
          foreground: "#D8DEE9",
        }
      : { background: "#FFFFFF", foreground: "#000000" });
  const pageBackground = theme.background;
  const translatedText = resolveReadableInkColor(theme.foreground);
  const sourceRevision = options.sourceRevision ?? 0;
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
  context.fillStyle = pageBackground;
  context.fillRect(0, 0, pageWidth, cssHeight);

  // 1. The original page is the background.
  if (sourceCanvas && sourceCanvas.width > 0) {
    try {
      drawSourceRegion(
        context,
        sourceCanvas,
        { x: 0, y: 0, width: sourceCanvas.width, height: sourceCanvas.height },
        { x: 0, y: 0, width: pageWidth, height: pageHeight },
        theme,
        sourceRevision,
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
  const allPageRects: BlockRect[] = [
    ...page.images,
    ...page.segments.map((s) => s.rect),
  ];
  for (const block of blocks) {
    const blockBackground = sampleBlockBackground(
      sourceCanvas,
      page,
      block.segment.rect,
      theme,
      sourceRevision,
    );
    const padRight = computeSafeRightErasePad(
      block.segment,
      allPageRects,
      page.width,
      scale,
    );
    erase(context, block.segment, scale, blockBackground, padRight);
    const padY =
      block.segment.rect.height <= block.segment.fontSize * 1.8
        ? 0.4
        : ERASE_PADDING;
    context.fillStyle = blockBackground;
    context.fillRect(
      block.left - ERASE_PADDING,
      block.top - padY,
      block.width + ERASE_PADDING + padRight,
      block.height + padY * 2,
    );
  }

  // 3. Draw the translations.
  const mathItems: TranslatedMathItem[] = [];
  for (const block of blocks) {
    // Rich paragraphs are rendered by the HTML/KaTeX layer above this canvas.
    // Drawing the same text here leaves a second, unformatted copy underneath.
    if (usesRichRenderer(block.segment)) {
      continue;
    }
    context.font = fontFor(block.fontSize, block.segment.bold);
    context.textBaseline = "top";
    context.fillStyle = sampleBlockForeground(
      sourceCanvas,
      page,
      block.segment.rect,
      theme,
      sourceRevision,
    );
    const fullText = block.segment.renderText ?? block.segment.targetText ?? "";
    let boldCharsRemaining =
      block.segment.leadInBold && !block.segment.bold
        ? findLeadInBoundary(fullText)
        : 0;
    block.lines.forEach((line, lineIndex) => {
      let x = lineIndex === 0 ? block.left + block.indent : block.left;
      const lineTop = block.top + lineIndex * block.lineHeight;
      for (const token of line.tokens) {
        if (token.kind === "text") {
          if (boldCharsRemaining > 0) {
            if (token.text.length <= boldCharsRemaining) {
              context.font = fontFor(block.fontSize, true);
              context.fillText(
                token.text,
                snapToGrid(x, dpr),
                snapToGrid(lineTop, dpr),
              );
              boldCharsRemaining -= token.text.length;
              if (boldCharsRemaining <= 0) {
                context.font = fontFor(block.fontSize, block.segment.bold);
              }
            } else {
              const head = token.text.slice(0, boldCharsRemaining);
              const tail = token.text.slice(boldCharsRemaining);
              context.font = fontFor(block.fontSize, true);
              context.fillText(
                head,
                snapToGrid(x, dpr),
                snapToGrid(lineTop, dpr),
              );
              const headWidth = context.measureText(head).width;
              context.font = fontFor(block.fontSize, block.segment.bold);
              context.fillText(
                tail,
                snapToGrid(x + headWidth, dpr),
                snapToGrid(lineTop, dpr),
              );
              boldCharsRemaining = 0;
            }
          } else {
            context.fillText(
              token.text,
              snapToGrid(x, dpr),
              snapToGrid(lineTop, dpr),
            );
          }
          x += token.width;
          continue;
        }
        boldCharsRemaining = 0;
        context.font = fontFor(block.fontSize, block.segment.bold);
        const formulaTop =
          lineTop +
          block.fontSize * 0.8 -
          (token.formula.baseline - token.formula.rect.y) * scale;
        if (token.formula.mathml) {
          mathItems.push({
            mathml: token.formula.mathml,
            left: x,
            top: formulaTop,
            width: token.width,
            height: token.height,
            fontSize: block.fontSize,
          });
        }
        drawFormulaPatch(
          context,
          sourceCanvas,
          page,
          token.formula.rect,
          token.formula.text,
          {
            x,
            y: formulaTop,
            width: token.width,
            height: token.height,
          },
          dpr,
          theme,
          sourceRevision,
        );
        x += token.width;
      }
    });
  }

  /**
   * Paragraph rectangles can overlap a nearby display formula by a few points
   * because PDF line boxes include ascender and descender space. Erasing the
   * paragraph must not erase those formula pixels. Restore every fixed source
   * region after erased prose has been cleared.
   */
  restoreFixedRegions(
    context,
    sourceCanvas,
    collectFixedLayoutRegions(page, options.hiddenSegments),
    page,
    scale,
    theme,
    sourceRevision,
  );

  logger.debug(
    MODULE,
    `page ${page.pageIndex + 1}: translated=${blocks.length} ` +
      `pending=${page.segments.length - blocks.length}` +
      (overflowed ? " (a block needed more room)" : ""),
  );
  const textItems = blocks.flatMap((block) =>
    block.lines.flatMap((line, lineIndex) => {
      let x = lineIndex === 0 ? block.left + block.indent : block.left;
      const top = block.top + lineIndex * block.lineHeight;
      return line.tokens.map((token) => {
        const item = {
          text: token.kind === "text" ? token.text : token.formula.text,
          left: x,
          top:
            token.kind === "text"
              ? top
              : top +
                block.fontSize * 0.8 -
                (token.formula.baseline - token.formula.rect.y) * scale,
          fontSize:
            token.kind === "text" ? block.fontSize : Math.max(6, token.height),
        };
        x += token.width;
        return item;
      });
    }),
  );
  return {
    translatedBlocks: blocks.length,
    pendingBlocks: page.segments.length - blocks.length,
    overflowed,
    textItems,
    mathItems,
  };
}

function restoreFixedRegions(
  context: CanvasRenderingContext2D,
  sourceCanvas: HTMLCanvasElement | null,
  regions: readonly BlockRect[],
  page: PageRecord,
  scale: number,
  theme: ReaderThemePalette,
  sourceRevision: number,
): void {
  if (!sourceCanvas || sourceCanvas.width <= 0 || page.width <= 0) {
    return;
  }
  const sourceScaleX = sourceCanvas.width / page.width;
  const sourceScaleY = sourceCanvas.height / page.height;
  for (const region of regions) {
    drawSourceRegion(
      context,
      sourceCanvas,
      {
        x: region.x * sourceScaleX,
        y: region.y * sourceScaleY,
        width: region.width * sourceScaleX,
        height: region.height * sourceScaleY,
      },
      {
        x: region.x * scale,
        y: region.y * scale,
        width: region.width * scale,
        height: region.height * scale,
      },
      theme,
      sourceRevision,
    );
  }
}

function usesRichRenderer(segment: SegmentRecord): boolean {
  return (
    (segment.kind === "paragraph" || segment.kind === "reference") &&
    !!segment.richTextMode
  );
}

function layoutBlocks(
  page: PageRecord,
  context: CanvasRenderingContext2D,
  scale: number,
  dpr: number,
  hiddenSegments?: ReadonlySet<string>,
): { blocks: LaidOutBlock[]; overflowed: boolean } {
  const blocks: LaidOutBlock[] = [];
  const placed: PlacedBlockBox[] = [];
  const fixedRegions = collectFixedLayoutRegions(page, hiddenSegments);
  let overflowed = false;

  for (let segIdx = 0; segIdx < page.segments.length; segIdx++) {
    const segment = page.segments[segIdx];
    if (!hasVisibleTranslation(segment, hiddenSegments)) {
      continue;
    }
    const left = segment.rect.x * scale;
    const top0 = segment.rect.y * scale;
    const width = Math.max(24, segment.rect.width * scale);
    const right = left + width;
    const boxHeight = Math.max(8, segment.rect.height * scale);
    const maxFont = Math.max(6, segment.fontSize * scale);
    const renderText = segment.renderText ?? segment.targetText!;
    const proposedTop = proposeBlockTop(left, right, top0, placed);
    const {
      leading: adaptiveLeading,
      heightBudget,
      drift,
    } = blockTypography(
      page,
      segIdx,
      proposedTop,
      fixedRegions,
      scale,
      hiddenSegments,
    );
    const layoutHeight =
      heightBudget === undefined
        ? boxHeight
        : Math.max(8, Math.min(boxHeight, heightBudget));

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
    let lines = wrapRichText(
      context,
      renderText,
      segment.inlineFormulas ?? [],
      scale,
      width,
      fontFor(fontSize, segment.bold),
      indent,
    );
    const tightBounded = heightBudget !== undefined || drift > maxFont * 1.4;
    const minScaleForBlock = tightBounded ? 0.78 : MIN_FONT_SCALE;
    let minLeadingForBlock = Math.min(
      adaptiveLeading,
      tightBounded ? 1.18 : MIN_LEADING,
    );
    const shrinkUntil = (targetScale: number, targetHeight: number) => {
      while (
        lines.length * fontSize * minLeadingForBlock > targetHeight &&
        fontSize > Math.max(6, maxFont * targetScale)
      ) {
        const next = Math.max(
          Math.max(6, maxFont * targetScale),
          snapToGrid(fontSize * 0.93, dpr),
        );
        if (next >= fontSize) {
          // Snapping rounded back to the same size: stop instead of looping.
          break;
        }
        fontSize = next;
        lines = wrapRichText(
          context,
          renderText,
          segment.inlineFormulas ?? [],
          scale,
          width,
          fontFor(fontSize, segment.bold),
          indent,
        );
      }
    };
    shrinkUntil(minScaleForBlock, layoutHeight);
    // Extreme-overflow safety valve: if a very dense condensed-font paragraph
    // or oversized cover heading still overflows `layoutHeight` by > 20pt even
    // at 0.78x, allow gradual compression down to 0.68x (leading 1.12) so it
    // never triggers a >50pt cascade drift onto subsequent paragraphs.
    if (
      lines.length * fontSize * minLeadingForBlock >
      layoutHeight + 20 * scale
    ) {
      minLeadingForBlock = Math.min(minLeadingForBlock, 1.12);
      shrinkUntil(0.68, layoutHeight + 16 * scale);
    }

    /**
     * Stretch the leading so the translation fills exactly the rectangle the
     * original text occupied.
     *
     * Chinese says the same thing in fewer lines than English. Without this the
     * translated page drifts out of step with the original: every block ends
     * early, leaves a white gap, and the paragraphs below no longer line up.
     */
    const lineHeightThatFills = layoutHeight / Math.max(1, lines.length);
    // Even under pressure a line must fit its tallest formula patch.
    const minLineHeight = Math.max(
      fontSize * minLeadingForBlock,
      ...lines.flatMap((line) =>
        line.tokens.map((token) =>
          token.kind === "formula" ? token.height : 0,
        ),
      ),
    );
    const lineHeight = Math.max(
      minLineHeight,
      Math.min(
        lineHeightThatFills,
        fontSize * (lines.length === 1 ? adaptiveLeading : MAX_LEADING),
      ),
    );
    const height = lines.length * lineHeight;
    if (height > layoutHeight + 1) overflowed = true;

    const top = finalizeBlockTop(
      proposedTop,
      height,
      segment,
      fixedRegions,
      placed,
      scale,
    );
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
    placed.push({
      left,
      right,
      top,
      bottom: top + height,
      sourceTop: top0,
      sourceBottom: top0 + boxHeight,
    });
  }
  return { blocks, overflowed };
}

/**
 * Computes a safe extra right-edge erase padding in CSS pixels.
 *
 * Letter-spaced uppercase headings (e.g. Wiley/Springer bold caps) often render
 * their final glyph (such as `?` or `S`) a few points past pdf.js's reported
 * `item.width`. Extending the erase box slightly to the right—clamped strictly
 * before any neighbouring block or image—removes trailing ghost glyphs cleanly.
 */
function computeSafeRightErasePad(
  segment: SegmentRecord,
  allRects: readonly BlockRect[],
  pageWidth: number,
  scale: number,
): number {
  const rect = segment.rect;
  const right = rect.x + rect.width;
  const desiredPts =
    segment.bold || rect.height <= segment.fontSize * 2.5
      ? Math.max(2, segment.fontSize * 0.75)
      : Math.max(1.5, segment.fontSize * 0.35);
  let clearancePts = Math.max(0, pageWidth - right - 2);
  for (const other of allRects) {
    if (other === rect) {
      continue;
    }
    const yOverlap =
      Math.min(rect.y + rect.height, other.y + other.height) -
      Math.max(rect.y, other.y);
    if (yOverlap <= 0) {
      continue;
    }
    if (other.x >= right - 1) {
      clearancePts = Math.min(clearancePts, Math.max(0, other.x - right - 2));
    }
  }
  return Math.max(ERASE_PADDING, Math.min(desiredPts, clearancePts) * scale);
}

function erase(
  context: CanvasRenderingContext2D,
  segment: SegmentRecord,
  scale: number,
  background = "#ffffff",
  padRight = ERASE_PADDING,
): void {
  const padY =
    segment.rect.height <= segment.fontSize * 1.8 ? 0.4 : ERASE_PADDING;
  context.fillStyle = background;
  context.fillRect(
    segment.rect.x * scale - ERASE_PADDING,
    segment.rect.y * scale - padY,
    segment.rect.width * scale + ERASE_PADDING + padRight,
    segment.rect.height * scale + padY * 2,
  );
}

/**
 * Copies a formula's original raster glyphs from the source canvas. This keeps
 * font metrics, scripts, operators and malformed-but-visible PDF glyphs intact
 * without requiring a formula OCR or a TeX reconstruction step.
 */
function drawFormulaPatch(
  context: CanvasRenderingContext2D,
  sourceCanvas: HTMLCanvasElement | null,
  page: PageRecord,
  rect: InlineFormulaRun["rect"],
  fallbackText: string,
  destination: { x: number; y: number; width: number; height: number },
  dpr: number,
  theme: ReaderThemePalette,
  sourceRevision: number,
): void {
  if (!sourceCanvas || sourceCanvas.width <= 0 || page.width <= 0) {
    context.fillText(
      fallbackText,
      snapToGrid(destination.x, dpr),
      snapToGrid(destination.y, dpr),
    );
    return;
  }
  const sourceScale = sourceCanvas.width / page.width;
  const sourceHeightScale = sourceCanvas.height / page.height;
  drawSourceRegion(
    context,
    sourceCanvas,
    {
      x: rect.x * sourceScale,
      y: rect.y * sourceHeightScale,
      width: rect.width * sourceScale,
      height: rect.height * sourceHeightScale,
    },
    {
      x: snapToGrid(destination.x, dpr),
      y: snapToGrid(destination.y, dpr),
      width: destination.width,
      height: destination.height,
    },
    theme,
    sourceRevision,
  );
}

function resolveThemedSourceCanvas(
  sourceCanvas: HTMLCanvasElement,
  theme: ReaderThemePalette,
  sourceRevision: number,
  fallbackDoc?: Document | null,
): HTMLCanvasElement {
  const background = parseHexColor(theme.background);
  const foreground = parseHexColor(theme.foreground);
  const defaultLight =
    theme.background.toUpperCase() === "#FFFFFF" &&
    theme.foreground.toUpperCase() === "#000000";
  if (!background || !foreground || defaultLight) {
    return sourceCanvas;
  }
  const document_ = sourceCanvas.ownerDocument ?? fallbackDoc ?? null;
  if (!document_) {
    return sourceCanvas;
  }
  const key = [
    sourceRevision,
    sourceCanvas.width,
    sourceCanvas.height,
    theme.background,
    theme.foreground,
    String(theme.invertImages ?? false),
  ].join("|");
  let cached = themedSourceCache.get(sourceCanvas);
  if (!cached || cached.key !== key) {
    const mapped = mapSourceCanvas(
      document_,
      sourceCanvas,
      background,
      foreground,
      theme.invertImages === true,
    );
    if (!mapped) {
      return sourceCanvas;
    }
    cached = { key, canvas: mapped };
    themedSourceCache.set(sourceCanvas, cached);
  }
  return cached.canvas;
}

function drawSourceRegion(
  context: CanvasRenderingContext2D,
  sourceCanvas: HTMLCanvasElement,
  source: { x: number; y: number; width: number; height: number },
  destination: { x: number; y: number; width: number; height: number },
  theme: ReaderThemePalette,
  sourceRevision: number,
): void {
  const resolved = resolveThemedSourceCanvas(
    sourceCanvas,
    theme,
    sourceRevision,
    context.canvas?.ownerDocument ?? null,
  );
  context.drawImage(
    resolved,
    source.x,
    source.y,
    source.width,
    source.height,
    destination.x,
    destination.y,
    destination.width,
    destination.height,
  );
}

function mapSourceCanvas(
  doc: Document,
  source: HTMLCanvasElement,
  background: [number, number, number],
  foreground: [number, number, number],
  invertImages: boolean,
): HTMLCanvasElement | null {
  const mapped = doc.createElement("canvas");
  mapped.width = source.width;
  mapped.height = source.height;
  const context = mapped.getContext("2d", {
    willReadFrequently: true,
  }) as unknown as CanvasRenderingContext2D | null;
  if (!context) {
    return null;
  }
  context.drawImage(source, 0, 0);
  const image = context.getImageData(0, 0, mapped.width, mapped.height);
  const data = image.data;
  for (let index = 0; index < data.length; index += 4) {
    const red = data[index];
    const green = data[index + 1];
    const blue = data[index + 2];
    const max = Math.max(red, green, blue);
    const min = Math.min(red, green, blue);
    if (max - min <= 20) {
      const tone = 1 - (red + green + blue) / 765;
      data[index] = blend(background[0], foreground[0], tone);
      data[index + 1] = blend(background[1], foreground[1], tone);
      data[index + 2] = blend(background[2], foreground[2], tone);
    } else if (invertImages) {
      data[index] = 255 - red;
      data[index + 1] = 255 - green;
      data[index + 2] = 255 - blue;
    }
  }
  context.putImageData(image, 0, 0);
  return mapped;
}

function blend(background: number, foreground: number, tone: number): number {
  return Math.round(background + (foreground - background) * tone);
}

function parseHexColor(value: string): [number, number, number] | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(value.trim());
  if (!match) {
    return null;
  }
  const numeric = Number.parseInt(match[1], 16);
  return [(numeric >> 16) & 255, (numeric >> 8) & 255, numeric & 255];
}

function fontFor(fontSize: number, bold = false): string {
  return `${bold ? "700 " : ""}${fontSize.toFixed(2)}px ${FONT_STACK}`;
}

/** Snaps a CSS length onto the device pixel grid. */
function snapToGrid(value: number, dpr: number): number {
  return Math.round(value * dpr) / dpr;
}

/** Whitespace-insensitive comparison, for "is this the same text" checks. */
function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function overlapsHorizontally(
  left: number,
  right: number,
  region: BlockRect,
  scale: number,
): boolean {
  const regionLeft = region.x * scale;
  const regionRight = (region.x + region.width) * scale;
  return Math.min(right, regionRight) - Math.max(left, regionLeft) > 0.5;
}

/**
 * Greedy wrap for mixed translated text and original formula patches.
 *
 * Formula tokens are atomic: a line may move around them, but never split or
 * redraw their interior. `firstIndent` narrows the first line only.
 */
function wrapRichText(
  context: CanvasRenderingContext2D,
  text: string,
  formulas: readonly InlineFormulaRun[],
  scale: number,
  maxWidth: number,
  font: string,
  firstIndent = 0,
): RichLine[] {
  context.font = font;
  const lines: RichLine[] = [];
  const widthFor = (index: number) =>
    index === 0 ? Math.max(8, maxWidth - firstIndent) : maxWidth;
  for (const paragraph of text.split(/\n+/)) {
    if (!paragraph.trim()) {
      continue;
    }
    const tokens = buildRichTokens(context, paragraph, formulas, scale);
    let current: RichToken[] = [];
    let currentWidth = 0;
    const pushCurrent = () => {
      while (current.length && isBlankTextToken(current[current.length - 1])) {
        current.pop();
      }
      while (current.length && isBlankTextToken(current[0])) {
        current.shift();
      }
      if (current.length) {
        lines.push({ tokens: current });
      }
      current = [];
      currentWidth = 0;
    };
    for (const token of tokens) {
      const available = widthFor(lines.length);
      // A token wider than the box (a DOI, a long identifier) has to be broken
      // by character. Formula patches stay whole and may overflow if necessary.
      if (
        token.kind === "text" &&
        !/\s/.test(token.text) &&
        token.width > available
      ) {
        for (const character of token.text) {
          const width = context.measureText(character).width;
          if (current.length && currentWidth + width > available) {
            pushCurrent();
          }
          current.push({ kind: "text", text: character, width });
          currentWidth += width;
        }
        continue;
      }
      if (current.length && currentWidth + token.width > available) {
        pushCurrent();
        if (token.kind === "text" && !token.text.trim()) {
          continue;
        }
        current.push(token);
        currentWidth = token.width;
      } else {
        if (!current.length && token.kind === "text" && !token.text.trim()) {
          continue;
        }
        current.push(token);
        currentWidth += token.width;
      }
    }
    pushCurrent();
  }
  return lines.length
    ? lines
    : [
        {
          tokens: [
            { kind: "text", text, width: context.measureText(text).width },
          ],
        },
      ];
}

export function buildRichTokens(
  context: CanvasRenderingContext2D,
  text: string,
  formulas: readonly InlineFormulaRun[],
  scale: number,
): RichToken[] {
  const tokens: RichToken[] = [];
  const pushFormula = (formula: InlineFormulaRun | undefined): boolean => {
    if (!formula) {
      return false;
    }
    tokens.push({
      kind: "formula",
      formula,
      width: Math.max(4, formula.rect.width * scale),
      height: Math.max(4, formula.rect.height * scale),
    });
    return true;
  };
  let cursor = 0;
  const appendText = (value: string): void => {
    for (const part of tokenize(value)) {
      tokens.push({
        kind: "text",
        text: part,
        width: context.measureText(part).width,
      });
    }
  };
  const marker = /\u27e6\s*(\d+)\s*\u27e7/g;
  let match: RegExpExecArray | null;
  let hasMarkers = false;
  while ((match = marker.exec(text))) {
    hasMarkers = true;
    appendText(text.slice(cursor, match.index));
    const index = Number(match[1]);
    const formula =
      formulas.find((candidate) => candidate.placeholder === index) ??
      formulas[index];
    if (!pushFormula(formula)) {
      appendText(match[0]);
    }
    cursor = match.index + match[0].length;
  }
  if (hasMarkers) {
    appendText(text.slice(cursor));
    return tightenFormulaTokenSpacing(tokens);
  }
  cursor = 0;
  for (const formula of formulas) {
    const index = text.indexOf(formula.text, cursor);
    if (index < 0) {
      continue;
    }
    appendText(text.slice(cursor, index));
    pushFormula(formula);
    cursor = index + formula.text.length;
  }
  appendText(text.slice(cursor));
  return tightenFormulaTokenSpacing(tokens);
}

const TIGHT_PUNCT = /^[，。、；：！？（）()【】《》「」『』,.;:!?[\]]+$/;

/**
 * Collapses bloated ASCII whitespace tokens immediately before/after inline
 * formula raster patches so symbols sit naturally inside CJK prose instead of
 * leaving wide empty gaps on both sides.
 */
function tightenFormulaTokenSpacing(tokens: RichToken[]): RichToken[] {
  const out: RichToken[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i];
    if (cur.kind === "text" && isBlankTextToken(cur)) {
      const prev = out[out.length - 1];
      const next = tokens[i + 1];
      const touchesFormula =
        prev?.kind === "formula" || next?.kind === "formula";
      if (touchesFormula) {
        const other = prev?.kind === "formula" ? next : prev;
        if (
          !other ||
          (other.kind === "text" && TIGHT_PUNCT.test(other.text.trim()))
        ) {
          // Drop whitespace right between a formula and punctuation/edge.
          continue;
        }
        // Keep only a hairline 1.5px breather between CJK prose and a formula.
        out.push({
          kind: "text",
          text: "",
          width: Math.min(cur.width, 1.5),
        });
        continue;
      }
    }
    out.push(cur);
  }
  return out;
}

function isBlankTextToken(token: RichToken): boolean {
  return token.kind === "text" && !token.text.trim();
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
