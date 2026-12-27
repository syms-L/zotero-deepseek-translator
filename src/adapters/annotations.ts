import { logger } from "../core/logger";

/**
 * Zotero annotations, read and written through the library.
 *
 * An annotation is a normal child item of the PDF attachment, so the plugin
 * never has to talk to the native reader: a highlight created here appears in
 * Zotero's own reader and its sidebar, and a highlight made there is read back
 * and drawn on the plugin's original pane. That is the whole "sync" - one
 * shared data model in the library, two views of it.
 *
 * Positions are stored the way Zotero stores them: `rects` are
 * `[x1, y1, x2, y2]` in **native PDF points with a bottom-left origin**, not in
 * the top-left, y-down space pdf.js works in. The two differ by a vertical
 * flip, which `flipRectsVertically` applies; getting this wrong makes a
 * highlight land mirrored on the page.
 */

const MODULE = "annotations";

/** Zotero's own default highlight colour. */
export const DEFAULT_HIGHLIGHT_COLOR = "#ffd400";

/**
 * Converts rectangles between pdf.js viewport space (top-left origin, y down)
 * and Zotero's stored space (bottom-left origin, y up).
 *
 * The transform is its own inverse, so the same call converts both ways. The
 * caller must pass the page height in PDF points - rects from different pages
 * cannot be converted with one height.
 */
export function flipRectsVertically(
  rects: number[][],
  pageHeight: number,
): number[][] {
  if (!(pageHeight > 0)) {
    return rects;
  }
  return rects.map((rect) => {
    const [x1, y1, x2, y2] = rect;
    return [
      Math.min(x1, x2),
      pageHeight - Math.max(y1, y2),
      Math.max(x1, x2),
      pageHeight - Math.min(y1, y2),
    ];
  });
}

export type AnnotationKind = "highlight" | "underline" | "note";

export interface AnnotationRecord {
  id: number;
  key: string;
  /** "highlight", "underline", "note", ... kept as a string on purpose. */
  type: string;
  pageIndex: number;
  color: string;
  comment: string;
  text: string;
  /** As stored by Zotero: bottom-left origin, y up. See `flipRectsVertically`. */
  rects: number[][];
}

export interface CreateAnnotationOptions {
  attachmentID: number;
  pageIndex: number;
  /** The label shown in Zotero's sidebar, e.g. "5". */
  pageLabel: string;
  /** `[x1, y1, x2, y2]` in Zotero's space: bottom-left origin, y up. */
  rects: number[][];
  /** The text that was selected, kept for the sidebar snippet. */
  text: string;
  comment?: string;
  color?: string;
}

/** True when the runtime can create annotation items at all. */
export function annotationsSupported(): boolean {
  try {
    const id = Zotero.ItemTypes.getID("annotation");
    return typeof id === "number" && id > 0;
  } catch {
    return false;
  }
}

/** Every active (non-trashed) annotation of an attachment. */
export function listAnnotations(attachmentID: number): AnnotationRecord[] {
  const attachment = Zotero.Items.get(attachmentID);
  if (!attachment || !attachment.isPDFAttachment()) {
    return [];
  }
  let items: Zotero.Item[];
  try {
    items = attachment.getAnnotations(false);
  } catch (error) {
    logger.warn(
      MODULE,
      `could not list annotations of ${attachmentID}: ${message(error)}`,
    );
    return [];
  }
  const records: AnnotationRecord[] = [];
  for (const item of items) {
    if (item.deleted) {
      continue;
    }
    const position = parsePosition(item);
    if (!position) {
      continue;
    }
    records.push({
      id: item.id,
      key: item.key,
      type: String(item.annotationType ?? "highlight"),
      pageIndex: position.pageIndex,
      color: item.annotationColor || DEFAULT_HIGHLIGHT_COLOR,
      comment: item.annotationComment ?? "",
      text: item.annotationText ?? "",
      rects: position.rects,
    });
  }
  return records;
}

export function createHighlight(
  options: CreateAnnotationOptions,
): Promise<boolean> {
  return createAnnotation("highlight", options);
}

export function createNote(options: CreateAnnotationOptions): Promise<boolean> {
  return createAnnotation("note", options);
}

async function createAnnotation(
  type: AnnotationKind,
  options: CreateAnnotationOptions,
): Promise<boolean> {
  const attachment = Zotero.Items.get(options.attachmentID);
  if (!attachment || !attachment.isPDFAttachment()) {
    logger.warn(
      MODULE,
      `cannot annotate ${options.attachmentID}: not a PDF attachment`,
    );
    return false;
  }
  if (!options.rects.length) {
    return false;
  }
  // Resolved and applied explicitly rather than relying on the constructor's
  // handling of a type name, which has differed between Zotero versions.
  const annotationTypeID = Zotero.ItemTypes.getID("annotation");
  if (typeof annotationTypeID !== "number" || annotationTypeID <= 0) {
    logger.warn(MODULE, "the runtime has no annotation item type");
    return false;
  }
  try {
    const item = new Zotero.Item();
    item.setType(annotationTypeID);
    item.libraryID = attachment.libraryID;
    item.parentID = attachment.id;
    item.annotationType = type;
    item.annotationText = options.text;
    item.annotationComment = options.comment ?? "";
    item.annotationColor = options.color ?? DEFAULT_HIGHLIGHT_COLOR;
    item.annotationPageLabel = options.pageLabel;
    item.annotationSortIndex = buildSortIndex(options.pageIndex, options.rects);
    item.annotationPosition = JSON.stringify({
      pageIndex: options.pageIndex,
      rects: options.rects,
    });
    await item.saveTx();
    logger.info(
      MODULE,
      `created ${type} on page ${options.pageIndex + 1} of ${options.attachmentID}`,
    );
    return true;
  } catch (error) {
    logger.error(
      MODULE,
      `could not create ${type} on ${options.attachmentID}: ${message(error)}`,
      error instanceof Error ? error.stack : "",
    );
    return false;
  }
}

interface AnnotationPosition {
  pageIndex: number;
  rects: number[][];
}

function parsePosition(item: Zotero.Item): AnnotationPosition | null {
  const raw = item.annotationPosition;
  if (!raw) {
    return null;
  }
  try {
    const position = JSON.parse(raw) as {
      pageIndex?: unknown;
      rects?: unknown;
    };
    if (
      typeof position.pageIndex !== "number" ||
      !Array.isArray(position.rects)
    ) {
      return null;
    }
    const rects = position.rects.filter(
      (rect): rect is number[] => Array.isArray(rect) && rect.length >= 4,
    );
    return rects.length ? { pageIndex: position.pageIndex, rects } : null;
  } catch {
    return null;
  }
}

/**
 * Sort key in Zotero's own format: page number, then vertical offset. Only
 * affects the order entries are listed in the sidebar, so an approximate value
 * is fine.
 */
function buildSortIndex(pageIndex: number, rects: number[][]): string {
  const y = Math.round(rects[0]?.[1] ?? 0);
  return `${String(pageIndex + 1).padStart(5, "0")}|${String(y).padStart(6, "0")}|00000`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
