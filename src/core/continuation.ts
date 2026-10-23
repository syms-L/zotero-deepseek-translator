import type { AttachmentDocument, PageRecord, SegmentRecord } from "./types";

/**
 * A possible paragraph continuation across a page or column boundary.
 *
 * The two blocks stay separate in the page model. This only records that their
 * translation should see the adjacent source text; merging them would corrupt
 * the layout and risk joining unrelated text.
 */
export interface SegmentNeighbors {
  previous: { page: PageRecord; segment: SegmentRecord } | null;
  next: { page: PageRecord; segment: SegmentRecord } | null;
  previousContinues: boolean;
  nextContinues: boolean;
  /** Stable discriminator for context-dependent cache entries. */
  cacheDiscriminator: string;
}

const SENTENCE_END = /[.!?。！？][")'”’\]]*$/u;
const LOWER_START = /^[“"'([]?[a-z]/u;
const CONTINUATION_VERSION = 1;
const neighborsByDocument = new WeakMap<
  AttachmentDocument,
  Map<string, SegmentNeighbors>
>();

/** Finds adjacent prose blocks in document reading order. */
export function findSegmentNeighbors(
  document: AttachmentDocument,
  target: SegmentRecord,
): SegmentNeighbors {
  let neighbors = neighborsByDocument.get(document);
  if (!neighbors) {
    const prose = document.pages.flatMap((page) =>
      page.segments
        .filter((segment) => segment.kind === "paragraph")
        .map((segment) => ({ page, segment })),
    );
    neighbors = new Map();
    for (let index = 0; index < prose.length; index++) {
      const current = prose[index];
      const previous = index > 0 ? prose[index - 1] : null;
      const next = index + 1 < prose.length ? prose[index + 1] : null;
      const previousContinues =
        !!previous && isLikelyContinuation(previous, current);
      const nextContinues = !!next && isLikelyContinuation(current, next);
      const cacheDiscriminator =
        previousContinues || nextContinues
          ? [
              `continuation-v${CONTINUATION_VERSION}`,
              previousContinues ? previous.segment.segmentID : "",
              nextContinues ? next.segment.segmentID : "",
            ].join(":")
          : "";
      neighbors.set(current.segment.segmentID, {
        previous,
        next,
        previousContinues,
        nextContinues,
        cacheDiscriminator,
      });
    }
    neighborsByDocument.set(document, neighbors);
  }
  return (
    neighbors.get(target.segmentID) ?? {
      previous: null,
      next: null,
      previousContinues: false,
      nextContinues: false,
      cacheDiscriminator: "",
    }
  );
}

/**
 * Conservative: a likely continuation needs a page/column boundary, matching
 * type size, an unfinished previous sentence and a lowercase continuation.
 */
export function isLikelyContinuation(
  previous: { page: PageRecord; segment: SegmentRecord },
  next: { page: PageRecord; segment: SegmentRecord },
): boolean {
  const a = previous.segment;
  const b = next.segment;
  if (
    a.kind !== "paragraph" ||
    b.kind !== "paragraph" ||
    Math.abs(a.fontSize - b.fontSize) > 2
  ) {
    return false;
  }

  const aBottom = a.rect.y + a.rect.height;
  const pageOrdered = b.pageIndex > a.pageIndex;
  const pageBoundary =
    pageOrdered &&
    aBottom >= previous.page.height * 0.55 &&
    b.rect.y <= next.page.height * 0.45;
  const columnBoundary =
    b.pageIndex === a.pageIndex &&
    a.column >= 0 &&
    b.column >= 0 &&
    a.column !== b.column &&
    aBottom >= previous.page.height * 0.55 &&
    b.rect.y <= next.page.height * 0.45;
  if (!pageBoundary && !columnBoundary) {
    return false;
  }

  const before = a.sourceText.trimEnd();
  const after = b.sourceText.trimStart();
  if (!before || !after || SENTENCE_END.test(before)) {
    return false;
  }
  const hyphenated = /[A-Za-z]-$/u.test(before);
  // A new paragraph normally starts with a first-line indent; a cross-boundary
  // continuation starts at the column edge.
  if (!hyphenated && b.indent > 3) {
    return false;
  }
  return hyphenated || LOWER_START.test(after);
}
