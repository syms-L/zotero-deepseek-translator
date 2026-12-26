import { config } from "../../package.json";

export type ReaderLayoutMode = "hybrid" | "classic";

export interface ReaderThemePalette {
  background: string;
  foreground: string;
  invertImages?: boolean;
}

export const DEFAULT_READER_SPLIT = 50;
export const MIN_READER_SPLIT = 25;
export const MAX_READER_SPLIT = 75;

export interface ReaderPageSnapshot {
  /** Internal, zero-based PDF page index. */
  pageIndex: number;
  /** Normalized scroll position within the current native Reader document. */
  scrollRatio: number;
  /**
   * Continuous page-relative vertical offset in `[0, 1)`:
   * `(scrollTop - pageTop) / pageStride`.
   * Aligns both viewports' top edges to the exact same line even across page
   * boundaries or when a page is shorter than the viewport.
   */
  pageOffsetRatio?: number;
  /** Normalized horizontal position when the Reader or translation is zoomed. */
  horizontalRatio: number;
  /** Total pages reported by the native Reader. */
  pageCount: number;
}

export function parseReaderLayoutMode(value: unknown): ReaderLayoutMode {
  return value === "classic" ? "classic" : "hybrid";
}

export function getReaderLayoutMode(): ReaderLayoutMode {
  try {
    return parseReaderLayoutMode(
      Zotero.Prefs.get(`${config.prefsPrefix}.ui.readerMode`, true),
    );
  } catch {
    return "hybrid";
  }
}

export function clampReaderSplit(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) {
    return DEFAULT_READER_SPLIT;
  }
  return Math.min(
    MAX_READER_SPLIT,
    Math.max(MIN_READER_SPLIT, Math.round(numeric)),
  );
}

export function getReaderSplit(): number {
  try {
    return clampReaderSplit(
      Zotero.Prefs.get(`${config.prefsPrefix}.ui.readerSplit`, true),
    );
  } catch {
    return DEFAULT_READER_SPLIT;
  }
}

/** Reader's public page number is one-based; internal pageIndex is zero-based. */
export function readerPageNumberToIndex(pageNumber: unknown): number | null {
  const numeric =
    typeof pageNumber === "number" ? pageNumber : Number(pageNumber);
  if (!Number.isFinite(numeric) || numeric < 1) {
    return null;
  }
  return Math.max(0, Math.floor(numeric) - 1);
}

export function readerPageIndexToNumber(pageIndex: unknown): number | null {
  const numeric = typeof pageIndex === "number" ? pageIndex : Number(pageIndex);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return null;
  }
  return Math.floor(numeric) + 1;
}

export function normalizedScrollRatio(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
): number {
  const range = scrollHeight - clientHeight;
  if (!Number.isFinite(range) || range <= 0 || !Number.isFinite(scrollTop)) {
    return 0;
  }
  return Math.min(1, Math.max(0, scrollTop / range));
}

export function normalizedPageScrollRatio(
  scrollTop: number,
  pageTop: number,
  pageHeight: number,
  viewportHeight: number,
): number {
  return normalizedScrollRatio(scrollTop - pageTop, pageHeight, viewportHeight);
}

export function normalizedHorizontalRatio(
  scrollLeft: number,
  scrollWidth: number,
  clientWidth: number,
): number {
  return normalizedScrollRatio(scrollLeft, scrollWidth, clientWidth);
}

/**
 * Maps a continuous scroll offset into a `(pageIndex, pageOffsetRatio)` pair
 * where `pageOffsetRatio` is the fraction `[0, 1)` of the page's vertical
 * stride (`nextPageTop - pageTop`) scrolled past the top of `pageIndex`.
 */
export function computeContinuousPageCoordinate(
  scrollTop: number,
  pageTops: readonly number[],
  lastPageStride: number,
): { pageIndex: number; pageOffsetRatio: number } {
  if (!pageTops.length || !Number.isFinite(scrollTop)) {
    return { pageIndex: 0, pageOffsetRatio: 0 };
  }
  let idx = 0;
  for (let i = 0; i < pageTops.length; i++) {
    if (pageTops[i] <= scrollTop + 1) {
      idx = i;
    } else {
      break;
    }
  }
  const top = pageTops[idx];
  const stride =
    idx + 1 < pageTops.length
      ? Math.max(1, pageTops[idx + 1] - top)
      : Math.max(1, lastPageStride);
  const ratio = Math.min(0.999, Math.max(0, (scrollTop - top) / stride));
  return { pageIndex: idx, pageOffsetRatio: ratio };
}
