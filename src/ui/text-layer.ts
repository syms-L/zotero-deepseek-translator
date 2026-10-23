import type { AnnotationRecord } from "../adapters/annotations";
import type { PdfTextItem } from "../adapters/pdf-renderer";
import type { TranslatedTextItem } from "./translated-page";
import { logger } from "../core/logger";
import { createHtmlElement } from "../utils/dom";

/**
 * DOM layers that sit on top of the rendered page canvas.
 *
 * The canvas gives a faithful picture but cannot be selected, and it shows no
 * annotations. Two transparent layers fix that:
 *
 *   - the *text layer* carries one transparent span per pdf.js text run, so the
 *     page can be selected and copied;
 *   - the *annotation layer* draws the highlight/underline/note rectangles that
 *     are stored in the library, so the original pane shows the same annotations
 *     the native reader does.
 *
 * Both layers are laid out in CSS pixels by scaling the PDF-point geometry with
 * the same `scale` the renderer used. A rectangle measured from a selection is
 * converted back the same way, which is why a new highlight lands exactly where
 * it was drawn.
 */

const MODULE = "text-layer";

/**
 * Share of the font size that sits above the baseline. pdf.js text runs give a
 * baseline, the DOM wants a box top; this is the usual ascent approximation and
 * matches the block extractor's value.
 */
const ASCENT = 0.85;

const TEXT_FONT_STACK =
  '"Segoe UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif';

/**
 * Opacity of a highlight, applied to the annotation as a whole.
 *
 * On the group rather than on each rectangle, and that is the point: one
 * highlight is stored as several rectangles (one per line, often one per text
 * run), and consecutive ones overlap by a point or two at the line ends. With
 * the alpha on every box those overlaps composited twice and the middle of a
 * highlight came out visibly darker than its ends. A single opacity on the
 * group composites the rectangles together first, so the whole highlight is one
 * flat, slightly translucent colour.
 */
const HIGHLIGHT_OPACITY = 0.25;

/** Lays transparent, selectable text over the page. */
export function buildTextLayer(
  doc: Document,
  layer: HTMLElement,
  items: PdfTextItem[],
  scale: number,
): void {
  layer.replaceChildren();
  if (!items.length || !(scale > 0)) {
    return;
  }
  const spans: HTMLSpanElement[] = [];
  const fragment = doc.createDocumentFragment();
  for (const item of items) {
    const span = createHtmlElement(doc, "span", { text: item.text });
    span.style.position = "absolute";
    span.style.left = `${item.left * scale}px`;
    span.style.top = `${(item.baseline - item.fontSize * ASCENT) * scale}px`;
    span.style.fontSize = `${item.fontSize * scale}px`;
    span.style.fontFamily = TEXT_FONT_STACK;
    span.style.lineHeight = "1";
    span.style.whiteSpace = "pre";
    // Invisible text: the glyphs on the canvas below are the visible ones.
    span.style.color = "transparent";
    span.style.transformOrigin = "0% 0%";
    if (item.width > 0) {
      span.dataset.targetWidth = String(item.width * scale);
    }
    fragment.append(span);
    spans.push(span);
  }
  layer.append(fragment);

  /**
   * Stretch each run to the width pdf.js measured for it. The browser's font
   * metrics differ from the embedded font's, so without this a drag selects a
   * slightly different range than the pixels under the pointer. Widths are all
   * read before any transform is written, keeping this to a single reflow.
   */
  const measured = spans.map((span) => span.getBoundingClientRect().width);
  spans.forEach((span, index) => {
    const target = Number(span.dataset.targetWidth ?? "");
    const natural = measured[index];
    if (!target || !natural) {
      return;
    }
    const ratio = target / natural;
    if (Number.isFinite(ratio) && Math.abs(ratio - 1) > 0.01) {
      span.style.transform = `scaleX(${ratio.toFixed(4)})`;
    }
  });
  logger.debug(
    MODULE,
    `text layer: ${spans.length} run(s) at scale ${scale.toFixed(3)}`,
  );
}

/** Lays selectable, transparent text over the translated canvas. */
export function buildTranslatedTextLayer(
  doc: Document,
  layer: HTMLElement,
  items: TranslatedTextItem[],
): void {
  layer.replaceChildren();
  if (!items.length) {
    return;
  }
  const fragment = doc.createDocumentFragment();
  for (const item of items) {
    const span = createHtmlElement(doc, "span", { text: item.text });
    span.style.position = "absolute";
    span.style.display = "block";
    span.style.left = `${item.left}px`;
    span.style.top = `${item.top}px`;
    span.style.fontSize = `${item.fontSize}px`;
    span.style.fontFamily = TEXT_FONT_STACK;
    span.style.lineHeight = "1";
    span.style.whiteSpace = "pre";
    span.style.color = "transparent";
    fragment.append(span);
  }
  layer.append(fragment);
  logger.debug(MODULE, `translated text layer: ${items.length} line(s)`);
}

/** Draws the annotations of one page in Zotero's own colours. */
export function buildAnnotationOverlay(
  doc: Document,
  layer: HTMLElement,
  annotations: AnnotationRecord[],
  pageIndex: number,
  scale: number,
): void {
  layer.replaceChildren();
  if (!(scale > 0)) {
    return;
  }
  const fragment = doc.createDocumentFragment();
  let drawn = 0;
  for (const annotation of annotations) {
    if (annotation.pageIndex !== pageIndex) {
      continue;
    }
    const isNote = annotation.type === "note";
    const isUnderline = annotation.type === "underline";
    /**
     * One group per annotation, so the rectangles of a single highlight share
     * one opacity and cannot darken each other where they overlap. `inset: 0`
     * keeps the group transparent to hit-testing and gives the rectangles the
     * page as their coordinate origin, exactly as before.
     */
    const group = createHtmlElement(doc, "div");
    group.style.position = "absolute";
    group.style.inset = "0";
    group.style.pointerEvents = "none";
    if (!isNote && !isUnderline) {
      group.style.opacity = String(HIGHLIGHT_OPACITY);
    }
    const title = annotation.comment || annotation.text;
    if (title) {
      group.title = title;
    }
    let painted = 0;
    for (const rect of annotation.rects) {
      const [x1, y1, x2, y2] = rect;
      const box = createHtmlElement(doc, "div");
      box.style.position = "absolute";
      const left = Math.min(x1, x2) * scale;
      const top = Math.min(y1, y2) * scale;
      const width = Math.abs(x2 - x1) * scale;
      const height = Math.abs(y2 - y1) * scale;
      box.style.left = `${left}px`;
      box.style.top = `${top}px`;
      if (isNote) {
        // A note is an anchor, not a range: a fixed marker at its position.
        box.style.width = `${Math.max(10, width)}px`;
        box.style.height = `${Math.max(10, height)}px`;
        box.style.border = `1.5px solid ${annotation.color}`;
        box.style.borderRadius = "2px";
      } else {
        box.style.width = `${width}px`;
        box.style.height = `${height}px`;
        if (isUnderline) {
          // A line under the text rather than a filled band over it.
          box.style.borderBottom = `2px solid ${annotation.color}`;
        } else {
          box.style.background = annotation.color;
        }
      }
      group.append(box);
      painted++;
      drawn++;
    }
    if (painted) {
      fragment.append(group);
    }
  }
  layer.append(fragment);
  if (drawn) {
    logger.debug(
      MODULE,
      `annotation overlay: ${drawn} rect(s) on page ${pageIndex + 1}`,
    );
  }
}

/**
 * Converts the current selection into Zotero rectangles.
 *
 * Zotero stores `[x1, y1, x2, y2]` in PDF points with y growing downwards. The
 * browser reports client rectangles in CSS pixels, so they are shifted to the
 * page's own origin and divided by the render scale, then clamped to the page so
 * a drag that ran past the margin cannot store an out-of-bounds highlight.
 */
export function selectionRects(
  win: Window,
  pageElement: HTMLElement,
  scale: number,
  pageWidth: number,
  pageHeight: number,
): number[][] {
  if (!(scale > 0)) {
    return [];
  }
  const range = activeRange(win, pageElement);
  if (!range) {
    return [];
  }
  const pageRect = pageElement.getBoundingClientRect();
  const rects: number[][] = [];
  for (const clientRect of Array.from(range.getClientRects() ?? [])) {
    if (clientRect.width < 1 || clientRect.height < 1) {
      continue;
    }
    const x1 = clamp((clientRect.left - pageRect.left) / scale, 0, pageWidth);
    const y1 = clamp((clientRect.top - pageRect.top) / scale, 0, pageHeight);
    const x2 = clamp((clientRect.right - pageRect.left) / scale, 0, pageWidth);
    const y2 = clamp((clientRect.bottom - pageRect.top) / scale, 0, pageHeight);
    if (x2 - x1 < 0.5 || y2 - y1 < 0.5) {
      continue;
    }
    rects.push([x1, y1, x2, y2]);
  }
  return rects;
}

/** The selected text, trimmed; empty when there is no selection. */
export function selectedText(win: Window): string {
  return win.getSelection()?.toString().trim() ?? "";
}

/** Where to place the floating toolbar, relative to the page element. */
export function selectionAnchor(
  win: Window,
  pageElement: HTMLElement,
): { left: number; top: number } | null {
  const range = activeRange(win, pageElement);
  if (!range) {
    return null;
  }
  const rect = range.getBoundingClientRect();
  if (!rect.width && !rect.height) {
    return null;
  }
  const pageRect = pageElement.getBoundingClientRect();
  return { left: rect.left - pageRect.left, top: rect.top - pageRect.top };
}

function activeRange(win: Window, pageElement: HTMLElement): Range | null {
  const selection = win.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) {
    return null;
  }
  const range = selection.getRangeAt(0);
  return pageElement.contains(range.commonAncestorContainer) ? range : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
