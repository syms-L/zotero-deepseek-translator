import katex from "katex";
import { exportDocumentToPdfFile } from "../adapters/pdf-export-io";
import { ExtractionError } from "../adapters/pdf-extractor";
import {
  annotationsSupported,
  createHighlight,
  createNote,
  flipRectsVertically,
  listAnnotations,
} from "../adapters/annotations";
import {
  computeAdaptiveRenderDpr,
  getPageTextLayout,
  renderPageToCanvas,
  type RenderedPage,
} from "../adapters/pdf-renderer";
import { isProviderId, providerLabel } from "../adapters/provider-registry";
import { config } from "../../package.json";
import { ensureDocument, getDocument } from "../core/document-service";
import { logger } from "../core/logger";
import {
  findDomTextClientRects,
  getDomSelectionOffsets,
  mapSelectedSentences,
  mergeLineRects,
  splitChineseSentences,
  splitEnglishSentences,
} from "../core/sentence-align";
import { getTranslationSettings, isPluginEnabled } from "../core/settings";
import { stripLatexMarkup } from "../core/text-segmenter";
import {
  computeContinuousPageCoordinate,
  type ReaderThemePalette,
} from "../core/reader-layout";
import { appendViewLog } from "../core/view-log";
import {
  cancelPrefetch,
  cancelPageTranslation,
  cancelStaleCurrent,
  enqueuePageTranslation,
  isTranslating,
  onPageUpdated,
  onQueueChanged,
  prefetchAround,
  queueSnapshot,
  retryFailedSegments,
  translatePage,
} from "../core/translation-service";
import { toDisplayPageLabel, toPhysicalPageNumber } from "../core/types";
import type {
  AttachmentDocument,
  PageRecord,
  SegmentRecord,
} from "../core/types";
import { createHtmlElement } from "../utils/dom";
import { setWorkspaceIcon } from "./workspace-icons";
import { getString } from "../utils/locale";
import { SerialExecutor } from "../utils/serial-executor";
import {
  openPluginPreferences,
  showZoteroSidebar,
} from "../integration/sidebar";
import { showLogDialog } from "./log-dialog";
import {
  buildAnnotationOverlay,
  buildTextLayer,
  buildTranslatedTextLayer,
  selectedText,
  selectionAnchor,
  selectionRects,
} from "./text-layer";
import {
  collectFixedLayoutRegions,
  findLeadInBoundary,
  finalizeBlockTop,
  hasVisibleTranslation,
  nextFixedTop,
  proposeBlockTop,
  renderTranslatedPage,
  sampleBlockBackground,
  sampleBlockForeground,
} from "./translated-page";
import type { PlacedBlockBox, TranslatedMathItem } from "./translated-page";

/**
 * Dual-pane translation workspace.
 *
 * Layout: page toolbar on top, original text on the left, translation on the
 * right. Only the current page is rendered, so a 300-page paper costs the same
 * as a 3-page one and switching pages stays instant.
 *
 * The view is deliberately dumb: it reads an already-built document from the
 * document service, renders it, and reports nothing back. Translation state
 * (stage 3+) will arrive as data changes, not as DOM edits from elsewhere.
 */

const MODULE = "workspace";
// WheelEvent is not guaranteed in the bootstrap sandbox, so use the DOM values.
const WHEEL_DELTA_LINE = 1;
const WHEEL_DELTA_PAGE = 2;

/**
 * Structural layout is applied inline rather than only through the plugin
 * stylesheet.
 *
 * Reason (observed in a real user session): if the stylesheet is not applied -
 * a stale build, a failed chrome:// load, another plugin's stylesheet - the
 * workspace degrades into a single vertical stack of unstyled text instead of a
 * left/right split. Layout is not decoration; a missing stylesheet must not be
 * able to break the core reading experience. Colors, typography and the
 * "not translated yet" styling still come from addon/content/styles.css.
 */
function applyLayout(
  element: HTMLElement,
  style: Partial<CSSStyleDeclaration>,
): void {
  Object.assign(element.style, style);
}

export interface CrossHighlightTarget {
  pageIndex: number;
  /** Normalized page coordinates in [0, 1] (top-left origin). */
  nx0: number;
  ny0: number;
  nx1: number;
  ny1: number;
  /** Optional full segment bounding box in normalized page coordinates for DOM disambiguation. */
  segNx0?: number;
  segNy0?: number;
  segNx1?: number;
  segNy1?: number;
  /** Raw text selected on the initiating pane (for Left->Right sentence mapping). */
  selectedText?: string;
  /** Mapped opposite-language sentence strings (for Right->Left exact DOM highlight). */
  matchedTexts?: string[];
}

export interface WorkspaceView {
  readonly attachmentID: number;
  destroy(): void;
  ensureLoaded(): Promise<void>;
  goToPage(pageIndex: number): void;
  currentPageIndex(): number;
  setPageNavigationVisible(visible: boolean): void;
  currentScrollPosition(): WorkspaceScrollPosition;
  setScrollPosition(position: WorkspaceScrollPosition): void;
  setScrollRatio(ratio: number): void;
  zoomBy(factor: number): void;
  setReaderTheme(theme: ReaderThemePalette): void;
  setCrossHighlight(target: CrossHighlightTarget | null): void;
}

export interface WorkspaceScrollPosition {
  verticalRatio: number;
  horizontalRatio: number;
  /** Continuous multi-page coordinate: top-visible page and offset ratio [0, 1). */
  pageIndex?: number;
  pageOffsetRatio?: number;
}

export interface WorkspaceViewOptions {
  /**
   * `translation-only` keeps the source canvas as an internal rendering source
   * but projects only the translated page. It is used beside Zotero's native
   * Reader, which already owns the original page and all PDF interactions.
   */
  presentation?: "classic" | "translation-only";
  initialPageIndex?: number;
  /** Hide local page controls; the native Reader owns navigation. */
  externalPageNavigation?: boolean;
  /** Do not extract the document until translation is first requested. */
  deferExtraction?: boolean;
  /** Total pages already known from the native Reader while extraction is deferred. */
  totalPages?: number;
  /**
   * Hybrid mode only: hide the native Reader and let the translated page use
   * the whole tab. Returns true when only the translation is visible.
   */
  onToggleNativeReader?: () => boolean;
  onToggleSynchronizedZoom?: () => boolean;
  /** Called when the user scrolls the translated page. */
  onTranslationScroll?: (position: WorkspaceScrollPosition) => void;
  /** Called when the user flips pages from inside the translation pane. */
  onTranslationPageChange?: (
    pageIndex: number,
    position: WorkspaceScrollPosition,
  ) => void;
  /** Called when the user Ctrl/Command-wheel zooms the translated page. */
  onTranslationZoom?: (factor: number) => void;
  /** Called when the user selects text on the translated pane for opposite-pane highlight. */
  onTranslatedSelectionChange?: (targets: CrossHighlightTarget[]) => void;
  readerTheme?: ReaderThemePalette;
  /** Cap high-DPI canvas work; hybrid mode uses a slightly lower cap. */
  maxDevicePixelRatio?: number;
}

interface ViewElements {
  root: HTMLElement;
  toolbar: HTMLElement;
  pageLabel: HTMLElement;
  pageInput: HTMLInputElement;
  prevButton: HTMLButtonElement;
  nextButton: HTMLButtonElement;
  autoTranslateButton: HTMLButtonElement;
  translationOnlyButton: HTMLButtonElement;
  syncLabel: HTMLElement;
  syncToggle: HTMLInputElement;
  fitPageButton: HTMLButtonElement;
  syncZoomButton: HTMLButtonElement;
  /**
   * Toggles between "translate this page" and "cancel": while a page is being
   * translated the button *is* the cancel control, so there is never a second,
   * redundant cancel button next to it.
   */
  translateButton: HTMLButtonElement;
  /**
   * "Retry failed segments": shown only when the page has failures, so a single
   * throttled paragraph can be redone without wiping the ones that worked.
   */
  retryButton: HTMLButtonElement;
  /**
   * "Edit" / "Done editing": turns the block overlay on the translated page on
   * and off, so a block the classifier did not read as prose can be marked by
   * hand and translated.
   */
  editButton: HTMLButtonElement;
  /** Current page's translation progress, e.g. "3/12 segments translated". */
  progressLabel: HTMLElement;
  /** One-line queue status next to the toolbar. */
  queueLabel: HTMLElement;
  cancelBackgroundButton: HTMLButtonElement;
  /** Translation source, so the controls are reachable inside the workspace. */
  sourceSelect: HTMLSelectElement;
  status: HTMLElement;
  toastStack: HTMLElement;
  /** Scroll container holding the rendered PDF page. */
  sourceBody: HTMLElement;
  sourcePane: HTMLElement;
  /** Positioning context for the canvas and the two layers drawn over it. */
  sourcePage: HTMLElement;
  sourceCanvas: HTMLCanvasElement;
  /** Transparent, selectable text laid over the canvas. */
  sourceTextLayer: HTMLElement;
  /** Highlight/underline/note rectangles read from the library. */
  sourceAnnotationLayer: HTMLElement;
  /** Floating "highlight / note" toolbar shown over a selection. */
  annotateToolbar: HTMLElement;
  annotateHighlightButton: HTMLButtonElement;
  annotateNoteButton: HTMLButtonElement;
  /** Shown instead of the two buttons while a note is being written. */
  noteInput: HTMLInputElement;
  noteSaveButton: HTMLButtonElement;
  /** Scroll container holding the layout-matched translation. */
  targetBody: HTMLElement;
  targetPane: HTMLElement;
  targetCanvas: HTMLCanvasElement;
  targetRichLayer: HTMLElement;
  /** Positioning context for the translated canvas and the edit overlay. */
  targetPage: HTMLElement;
  targetTextLayer: HTMLElement;
  /** MathML formulas returned by the model, positioned over the canvas. */
  targetMathLayer: HTMLElement;
  /** Dashed block rectangles, drawn in edit mode only. */
  targetEditLayer: HTMLElement;
}

export function createWorkspaceView(
  container: Element,
  attachmentID: number,
  doc: Document,
  options: WorkspaceViewOptions = {},
): WorkspaceView {
  const autoTranslateResetKey = `${config.prefsPrefix}.ui.autoTranslateResetV1`;
  if (!Zotero.Prefs.get(autoTranslateResetKey, true)) {
    // The old build defaulted this on; reset it once so existing readers start
    // with manual translation, while later checkbox choices remain respected.
    Zotero.Prefs.set(`${config.prefsPrefix}.translate.auto`, false, true);
    Zotero.Prefs.set(autoTranslateResetKey, true, true);
  }
  // `tab-content` provides no layout of its own, so make it fill the deck.
  const styled = container as HTMLElement;
  applyLayout(styled, {
    display: "block",
    flex: "1",
    minHeight: "0",
    overflow: "hidden",
  });
  container.replaceChildren();

  const elements = buildSkeleton(container, doc, attachmentID);
  const disposers: Array<() => void> = [];

  let document_: AttachmentDocument | null = getDocument(attachmentID);
  let pageIndex = Math.max(0, Math.floor(options.initialPageIndex ?? 0));
  let pendingPageIndex: number | null = null;
  let pendingScrollRatio: number | null = null;
  let pendingContinuousPage: number | null = null;
  let pendingContinuousOffset: number | null = null;
  let pendingHorizontalRatio = 0;
  let readerTheme = options.readerTheme ?? defaultReaderTheme(doc);
  let colorScheme = colorSchemeForTheme(readerTheme);
  const maxDevicePixelRatio = Math.min(
    3,
    Math.max(2, options.maxDevicePixelRatio ?? 3),
  );
  applyReaderTheme(doc, readerTheme);
  let syncScroll = true;
  const externalPageNavigation = options.externalPageNavigation === true;
  let pageNavigationVisible = !externalPageNavigation;
  let loadPromise: Promise<void> | null = null;
  let translationOnly = options.presentation === "translation-only";
  const continuousMode = options.presentation === "translation-only";
  const CONTINUOUS_GAP_PX = 10;
  const CONTINUOUS_WINDOW_RADIUS = 1;

  interface ContinuousPageSlot {
    index: number;
    host: HTMLElement;
    mounted: boolean;
    sourceCanvas: HTMLCanvasElement | null;
    sourceRevision: number;
    renderedWidth: number;
    renderedScale: number;
    fitScale: number;
    targetCanvas: HTMLCanvasElement | null;
    richLayer: HTMLElement | null;
    textLayer: HTMLElement | null;
    mathLayer: HTMLElement | null;
    editLayer: HTMLElement | null;
    repaintTimer: ReturnType<typeof setTimeout> | null;
  }

  const targetStack = createHtmlElement(doc, "div", {
    className: "dsat-ws-page-stack",
  });
  applyLayout(targetStack, {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: `${CONTINUOUS_GAP_PX}px`,
    paddingBottom: "16px",
  });
  const continuousSlots: ContinuousPageSlot[] = [];
  let continuousLayoutGeneration = 0;
  let cachedSlotTops: number[] = [];
  let cachedLastStride = 852;
  let continuousWindowTimer: ReturnType<typeof setTimeout> | null = null;
  let targetScrollSyncFrame: number | null = null;
  let pendingTargetScrollPos: WorkspaceScrollPosition | null = null;

  function refreshContinuousGeometryCache(): void {
    if (!continuousSlots.length) {
      cachedSlotTops = [];
      cachedLastStride = 852;
      return;
    }
    const bodyRect = elements.targetBody.getBoundingClientRect();
    const scrollTop = elements.targetBody.scrollTop;
    cachedSlotTops = continuousSlots.map((slot) =>
      bodyRect.height > 0
        ? slot.host.getBoundingClientRect().top - bodyRect.top + scrollTop
        : slot.host.offsetTop,
    );
    const last = continuousSlots[continuousSlots.length - 1];
    cachedLastStride = Math.max(1, last.host.offsetHeight + CONTINUOUS_GAP_PX);
  }

  function scheduleContinuousWindowSync(centerIndex: number): void {
    if (continuousWindowTimer !== null) {
      clearTimeout(continuousWindowTimer);
    }
    continuousWindowTimer = setTimeout(() => {
      continuousWindowTimer = null;
      if (!destroyed) {
        syncContinuousWindow(centerIndex);
      }
    }, 50);
  }
  let sourceZoom = 1;
  let targetZoom = 1;
  let lastTranslatedScale = 0;
  let sourceRevision = 0;
  let zoomCommitTimer: ReturnType<typeof setTimeout> | null = null;
  let pdfRenderDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let bgTranslateTimer: ReturnType<typeof setTimeout> | null = null;
  let zoomSourceDirty = false;
  let zoomTargetDirty = false;
  let zoomPreviewFrame: number | null = null;
  let activePane: "source" | "target" = "source";
  let pointerInside = false;
  let destroyed = false;
  /**
   * pdf.js page proxies are shared by rendering, text-layer reads and document
   * extraction. Running those operations together caused intermittent blank or
   * failed pages, so every access goes through this one queue.
   */
  const pdfWork = new SerialExecutor();
  let lastRequestedPage = 0;
  let renderRetries = 0;
  /**
   * Page, scale and PDF-point size of the last successful original-page render.
   *
   * The page size in points is kept alongside the scale because it is the space
   * annotation rectangles live in, and it cannot be recovered from the canvas
   * once a resize has changed the scale.
   */
  let lastRendered: {
    pageIndex: number;
    scale: number;
    fitScale: number;
    pageWidth: number;
    pageHeight: number;
  } | null = null;

  function on<K extends keyof HTMLElementEventMap>(
    target: EventTarget,
    type: K | string,
    listener: (event: Event) => void,
  ): void {
    target.addEventListener(type, listener);
    disposers.push(() => target.removeEventListener(type, listener));
  }

  const activeToasts = new Map<
    string,
    { el: HTMLElement; timer: ReturnType<typeof setTimeout> | null }
  >();
  let toastSeq = 0;

  function dismissToast(key: string): void {
    const entry = activeToasts.get(key);
    if (!entry) {
      return;
    }
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    activeToasts.delete(key);
    entry.el.classList.remove("dsat-ws-toast-visible");
    setTimeout(() => {
      entry.el.remove();
    }, 240);
  }

  function pushToast(
    text: string,
    kind: "info" | "error" = "info",
    replaceKey?: string,
  ): void {
    const trimmed = text.trim();
    if (!trimmed) {
      if (replaceKey) {
        dismissToast(replaceKey);
      }
      return;
    }
    const key = replaceKey ?? `toast-${++toastSeq}`;
    let entry = activeToasts.get(key);
    if (!entry) {
      // Keep at most 4 stacked toasts so the bottom-right stays tidy.
      while (activeToasts.size >= 4) {
        const oldestKey = activeToasts.keys().next().value;
        if (!oldestKey) {
          break;
        }
        dismissToast(oldestKey);
      }
      const el = createHtmlElement(doc, "div", {
        className: "dsat-ws-toast",
        text: trimmed,
      });
      elements.toastStack.append(el);
      entry = { el, timer: null };
      activeToasts.set(key, entry);
      const win = doc.defaultView;
      if (win?.requestAnimationFrame) {
        win.requestAnimationFrame(() => {
          el.classList.add("dsat-ws-toast-visible");
        });
      } else {
        el.classList.add("dsat-ws-toast-visible");
      }
    } else {
      entry.el.textContent = trimmed;
      entry.el.classList.add("dsat-ws-toast-visible");
    }
    entry.el.classList.toggle("dsat-ws-toast-error", kind === "error");
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
    }
    const durationMs = kind === "error" ? 5000 : 3200;
    entry.timer = setTimeout(() => {
      dismissToast(key);
    }, durationMs);
  }

  disposers.push(() => {
    for (const entry of activeToasts.values()) {
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
      }
      entry.el.remove();
    }
    activeToasts.clear();
  });

  function setStatus(text: string, kind: "info" | "error" = "info"): void {
    elements.status.textContent = text;
    elements.status.classList.toggle("dsat-ws-status-error", kind === "error");
    if (text.trim()) {
      pushToast(text, kind);
    }
  }

  function knownPageCount(): number {
    return document_?.pageCount ?? options.totalPages ?? 0;
  }

  function updateToolbar(): void {
    const total = knownPageCount();
    elements.pageInput.value = String(toPhysicalPageNumber(pageIndex));
    elements.pageInput.max = String(Math.max(total, 1));
    elements.pageInput.disabled = total === 0;
    elements.pageLabel.textContent = getString("workspace-page-of", {
      args: { total },
    });
    elements.prevButton.disabled = pageIndex <= 0;
    elements.nextButton.disabled = total === 0 || pageIndex >= total - 1;
  }

  function setPageNavigationVisible(visible: boolean): void {
    pageNavigationVisible = visible;
    const display = visible ? "" : "none";
    elements.prevButton.style.display = display;
    elements.nextButton.style.display = display;
    elements.pageInput.style.display = display;
  }

  function ensureContinuousSlots(): boolean {
    if (!continuousMode || !document_) {
      return false;
    }
    const targetW = Math.max(120, sourceTargetWidth() * targetZoom);
    const total = document_.pageCount;
    if (continuousSlots.length !== total) {
      for (const slot of continuousSlots) {
        unmountContinuousSlot(slot);
      }
      continuousSlots.length = 0;
      targetStack.replaceChildren();
      for (let i = 0; i < total; i++) {
        const host = createHtmlElement(doc, "div", {
          className: "dsat-ws-page dsat-ws-page-slot",
          attrs: { "data-page-index": String(i) },
        });
        applyLayout(host, {
          position: "relative",
          margin: "0 auto",
          background: readerTheme.background,
          lineHeight: "0",
          flex: "0 0 auto",
          boxShadow: "0 1px 4px rgba(0, 0, 0, 0.12)",
        });
        host.style.setProperty("contain", "layout style");
        continuousSlots.push({
          index: i,
          host,
          mounted: false,
          sourceCanvas: null,
          sourceRevision: 0,
          renderedWidth: 0,
          renderedScale: 0,
          fitScale: 0,
          targetCanvas: null,
          richLayer: null,
          textLayer: null,
          mathLayer: null,
          editLayer: null,
          repaintTimer: null,
        });
        targetStack.append(host);
      }
    }
    for (let i = 0; i < continuousSlots.length; i++) {
      const slot = continuousSlots[i];
      const page = document_.pages[i];
      const pWidth = page && page.width > 0 ? page.width : 595;
      const pHeight = page && page.height > 0 ? page.height : 842;
      const pScale = targetW / pWidth;
      const cssW = Math.max(1, Math.round(pWidth * pScale));
      const cssH = Math.max(1, Math.round(pHeight * pScale));
      slot.host.style.width = `${cssW}px`;
      slot.host.style.minHeight = `${cssH}px`;
      slot.host.style.background = readerTheme.background;
      if (slot.fitScale <= 0) {
        slot.fitScale = pScale / Math.max(0.1, targetZoom);
      }
    }
    if (!elements.targetBody.contains(targetStack)) {
      elements.targetBody.replaceChildren(targetStack);
    }
    refreshContinuousGeometryCache();
    return true;
  }

  function unmountContinuousSlot(slot: ContinuousPageSlot): void {
    if (slot.repaintTimer !== null) {
      clearTimeout(slot.repaintTimer);
      slot.repaintTimer = null;
    }
    if (!slot.mounted) {
      return;
    }
    slot.mounted = false;
    slot.renderedWidth = 0;
    slot.renderedScale = 0;
    if (slot.sourceCanvas) {
      slot.sourceCanvas.width = 0;
      slot.sourceCanvas.height = 0;
      slot.sourceCanvas = null;
    }
    if (slot.targetCanvas) {
      slot.targetCanvas.width = 0;
      slot.targetCanvas.height = 0;
      slot.targetCanvas = null;
    }
    slot.richLayer = null;
    slot.textLayer = null;
    slot.mathLayer = null;
    slot.editLayer = null;
    slot.host.replaceChildren();
  }

  function mountContinuousSlot(slot: ContinuousPageSlot): void {
    if (slot.mounted) {
      return;
    }
    slot.mounted = true;
    slot.sourceCanvas = createHtmlElement(doc, "canvas", {
      className: "dsat-ws-page-canvas",
    });
    const targetCanvas = createHtmlElement(doc, "canvas", {
      className: "dsat-ws-page-canvas",
    });
    applyLayout(targetCanvas, { display: "block" });
    const richLayer = createHtmlElement(doc, "div", {
      className: "dsat-ws-rich-layer",
    });
    applyLayout(richLayer, {
      position: "absolute",
      inset: "0",
      overflow: "visible",
      pointerEvents: "none",
      zIndex: "3",
    });
    const textLayer = createHtmlElement(doc, "div", {
      className: "dsat-ws-text-layer",
    });
    applyLayout(textLayer, {
      position: "absolute",
      inset: "0",
      overflow: "hidden",
      lineHeight: "1",
      pointerEvents: "none",
      zIndex: "2",
    });
    textLayer.style.userSelect = "text";
    const mathLayer = createHtmlElement(doc, "div", {
      className: "dsat-ws-math-layer",
    });
    applyLayout(mathLayer, {
      position: "absolute",
      inset: "0",
      overflow: "hidden",
      pointerEvents: "none",
    });
    const editLayer = createHtmlElement(doc, "div", {
      className: "dsat-ws-edit-layer",
    });
    applyLayout(editLayer, {
      position: "absolute",
      inset: "0",
      pointerEvents: "none",
    });
    slot.targetCanvas = targetCanvas;
    slot.richLayer = richLayer;
    slot.textLayer = textLayer;
    slot.mathLayer = mathLayer;
    slot.editLayer = editLayer;
    slot.host.replaceChildren(
      targetCanvas,
      richLayer,
      mathLayer,
      textLayer,
      editLayer,
    );
  }

  function paintContinuousSlot(slot: ContinuousPageSlot): void {
    const page = document_?.pages[slot.index];
    if (destroyed || !page || !slot.mounted) {
      return;
    }
    if (
      !slot.sourceCanvas ||
      slot.sourceCanvas.width <= 0 ||
      slot.sourceCanvas.height <= 0 ||
      !slot.targetCanvas ||
      !slot.richLayer ||
      !slot.textLayer ||
      !slot.mathLayer ||
      slot.renderedScale <= 0
    ) {
      ensureContinuousSlotRendered(slot, continuousLayoutGeneration);
      return;
    }
    const scale = slot.renderedScale;
    const result = renderTranslatedPage({
      page,
      sourceCanvas: slot.sourceCanvas,
      canvas: slot.targetCanvas,
      scale,
      devicePixelRatio: computeAdaptiveRenderDpr(
        page.width * scale,
        page.height * scale,
        Zotero.getMainWindow()?.devicePixelRatio ?? 1,
        maxDevicePixelRatio,
      ),
      hiddenSegments,
      readerTheme,
      sourceRevision: slot.sourceRevision,
    });
    buildTranslatedTextLayer(doc, slot.textLayer, result.textItems);
    renderMathLayer(doc, slot.mathLayer, result.mathItems);
    const richBottom = renderRichTranslationLayer(
      doc,
      slot.richLayer,
      page,
      hiddenSegments,
      scale,
      readerTheme,
      slot.sourceCanvas,
      slot.sourceRevision,
    );
    const canvasCssHeight =
      Number.parseFloat(slot.targetCanvas.style.height) || 0;
    const baseHeight = Math.max(
      canvasCssHeight,
      Math.round(page.height * scale),
    );
    const prevMinHeight = slot.host.style.minHeight;
    if (richBottom > baseHeight + 4) {
      slot.host.style.minHeight = `${Math.ceil(richBottom + 8)}px`;
    } else {
      slot.host.style.minHeight = `${Math.round(baseHeight)}px`;
    }
    if (slot.host.style.minHeight !== prevMinHeight) {
      refreshContinuousGeometryCache();
    }
    if (slot.index === pageIndex) {
      lastTranslatedScale = scale;
      lastRendered = {
        pageIndex: slot.index,
        scale,
        fitScale: slot.fitScale,
        pageWidth: page.width,
        pageHeight: page.height,
      };
      buildEditLayer();
    }
  }

  function scheduleContinuousSlotRepaint(index: number): void {
    const slot = continuousSlots[index];
    if (destroyed || !slot) {
      return;
    }
    if (
      !slot.mounted ||
      !slot.sourceCanvas ||
      slot.sourceCanvas.width <= 0 ||
      slot.renderedScale <= 0
    ) {
      if (Math.abs(index - pageIndex) <= CONTINUOUS_WINDOW_RADIUS) {
        ensureContinuousSlotRendered(slot, continuousLayoutGeneration);
      }
      return;
    }
    if (slot.repaintTimer !== null) {
      return;
    }
    slot.repaintTimer = setTimeout(() => {
      slot.repaintTimer = null;
      paintContinuousSlot(slot);
    }, 60);
  }

  function ensureContinuousSlotRendered(
    slot: ContinuousPageSlot,
    generation: number,
  ): void {
    const targetW = Math.round(Math.max(120, sourceTargetWidth() * targetZoom));
    if (targetW <= 0) {
      return;
    }
    mountContinuousSlot(slot);
    if (
      slot.renderedWidth === targetW &&
      slot.renderedScale > 0 &&
      slot.sourceRevision > 0
    ) {
      paintContinuousSlot(slot);
      return;
    }
    void pdfWork
      .run(async () => {
        if (
          destroyed ||
          !slot.mounted ||
          !slot.sourceCanvas ||
          generation !== continuousLayoutGeneration
        ) {
          return;
        }
        const rendered = await renderPageToCanvas(
          attachmentID,
          slot.index,
          slot.sourceCanvas,
          targetW,
          maxDevicePixelRatio,
        );
        if (destroyed || !slot.mounted) {
          return;
        }
        if (generation !== continuousLayoutGeneration) {
          if (Math.abs(slot.index - pageIndex) <= CONTINUOUS_WINDOW_RADIUS) {
            ensureContinuousSlotRendered(slot, continuousLayoutGeneration);
          }
          return;
        }
        slot.renderedWidth = targetW;
        slot.renderedScale = rendered.scale;
        slot.fitScale = rendered.scale / Math.max(0.1, targetZoom);
        slot.sourceRevision++;
        paintContinuousSlot(slot);
      })
      .catch((error: unknown) => {
        logger.error(
          MODULE,
          `continuous render failed for page ${slot.index + 1}`,
          error,
        );
      });
  }

  function syncContinuousWindow(centerIndex: number): void {
    if (!continuousMode || !continuousSlots.length) {
      return;
    }
    const gen = continuousLayoutGeneration;
    for (const slot of continuousSlots) {
      if (Math.abs(slot.index - centerIndex) > CONTINUOUS_WINDOW_RADIUS) {
        unmountContinuousSlot(slot);
      }
    }
    // Render current page first, then next page, then previous page.
    const order = [centerIndex, centerIndex + 1, centerIndex - 1];
    for (const idx of order) {
      if (idx >= 0 && idx < continuousSlots.length) {
        ensureContinuousSlotRendered(continuousSlots[idx], gen);
      }
    }
  }

  function readContinuousScrollPosition(): WorkspaceScrollPosition {
    if (!continuousSlots.length) {
      return readScrollPosition(elements.targetBody);
    }
    if (cachedSlotTops.length !== continuousSlots.length) {
      refreshContinuousGeometryCache();
    }
    const coord = computeContinuousPageCoordinate(
      elements.targetBody.scrollTop,
      cachedSlotTops,
      cachedLastStride,
    );
    return {
      pageIndex: coord.pageIndex,
      pageOffsetRatio: coord.pageOffsetRatio,
      verticalRatio: scrollRatio(elements.targetBody),
      horizontalRatio: horizontalScrollRatio(elements.targetBody),
    };
  }

  function applyContinuousScrollPosition(
    targetPage: number,
    pageOffsetRatio: number,
    horizontalRatio: number,
  ): void {
    if (!continuousSlots.length) {
      pendingContinuousPage = targetPage;
      pendingContinuousOffset = pageOffsetRatio;
      pendingHorizontalRatio = horizontalRatio;
      return;
    }
    const clampedPage = Math.max(
      0,
      Math.min(continuousSlots.length - 1, Math.floor(targetPage)),
    );
    if (cachedSlotTops.length !== continuousSlots.length) {
      refreshContinuousGeometryCache();
    }
    const slotTop = cachedSlotTops[clampedPage] ?? 0;
    const nextTop = cachedSlotTops[clampedPage + 1];
    const stride =
      typeof nextTop === "number" && nextTop > slotTop
        ? nextTop - slotTop
        : cachedLastStride;
    const clampedOffset = Math.min(0.999, Math.max(0, pageOffsetRatio));
    const targetTop = slotTop + clampedOffset * stride;
    const maxLeft = Math.max(
      0,
      elements.targetBody.scrollWidth - elements.targetBody.clientWidth,
    );
    setScrollTop(elements.targetBody, targetTop);
    setScrollLeft(
      elements.targetBody,
      Math.min(1, Math.max(0, horizontalRatio)) * maxLeft,
    );
    if (clampedPage !== pageIndex) {
      pageIndex = clampedPage;
      updateToolbar();
      updateTranslateButton();
      updateProgress();
      scheduleContinuousWindowSync(pageIndex);
      scheduleBackgroundTranslation();
    }
  }

  function setTranslatedScrollPosition(
    position: WorkspaceScrollPosition,
  ): void {
    const verticalRatio = Math.min(1, Math.max(0, position.verticalRatio));
    const horizontalRatio = Math.min(1, Math.max(0, position.horizontalRatio));
    if (continuousMode) {
      const targetPage =
        typeof position.pageIndex === "number" ? position.pageIndex : pageIndex;
      const offsetRatio =
        typeof position.pageOffsetRatio === "number"
          ? position.pageOffsetRatio
          : verticalRatio;
      if (
        document_ &&
        continuousSlots.length > 0 &&
        elements.targetBody.contains(targetStack)
      ) {
        applyContinuousScrollPosition(targetPage, offsetRatio, horizontalRatio);
      } else {
        pendingContinuousPage = targetPage;
        pendingContinuousOffset = offsetRatio;
        pendingScrollRatio = verticalRatio;
        pendingHorizontalRatio = horizontalRatio;
        if (targetPage !== pageIndex) {
          pageIndex = Math.max(0, Math.floor(targetPage));
          updateToolbar();
        }
      }
      return;
    }
    if (
      document_?.pages[pageIndex] &&
      lastRendered?.pageIndex === pageIndex &&
      elements.targetBody.contains(elements.targetPage)
    ) {
      restoreScrollPosition(elements.targetBody, {
        verticalRatio,
        horizontalRatio,
      });
    } else {
      pendingScrollRatio = verticalRatio;
      pendingHorizontalRatio = horizontalRatio;
    }
  }

  function renderPage(options_: { immediateRender?: boolean } = {}): void {
    updateToolbar();
    const page = document_?.pages[pageIndex];
    const settings = getTranslationSettings();
    const hasTranslation =
      page?.segments.some(
        (segment) =>
          segment.status === "done" ||
          segment.status === "translating" ||
          segment.status === "failed" ||
          !!segment.targetText,
      ) ?? false;
    if (
      page &&
      options.deferExtraction &&
      !settings.autoTranslatePage &&
      !hasTranslation
    ) {
      elements.targetBody.replaceChildren(
        createHtmlElement(doc, "p", {
          className: "dsat-ws-message",
          text: getString("workspace-translation-not-loaded"),
        }),
      );
      updateTranslateButton();
      updateProgress();
      return;
    }

    if (continuousMode) {
      if (!page) {
        return;
      }
      ensureContinuousSlots();
      if (pendingContinuousPage !== null) {
        const p = pendingContinuousPage;
        const off = pendingContinuousOffset ?? 0;
        const hr = pendingHorizontalRatio;
        pendingContinuousPage = null;
        pendingContinuousOffset = null;
        pendingScrollRatio = null;
        pendingHorizontalRatio = 0;
        applyContinuousScrollPosition(p, off, hr);
      } else {
        const landing = pendingScrollRatio ?? 0;
        const hr = pendingHorizontalRatio;
        pendingScrollRatio = null;
        pendingHorizontalRatio = 0;
        applyContinuousScrollPosition(pageIndex, landing, hr);
      }
      syncContinuousWindow(pageIndex);
      updateTranslateButton();
      updateProgress();
      scheduleBackgroundTranslation();
      return;
    }

    // The source canvas is kept hidden in hybrid mode, but still supplies page
    // geometry and figure pixels to the translation renderer. Debounce during
    // rapid scrolling so main-thread pdf.js rasterization never stutters on
    // intermediate pages the reader is flying past.
    if (options_.immediateRender) {
      void requestPdfRender(pageIndex);
    } else {
      schedulePdfRender(pageIndex);
    }
    if (!page) {
      elements.targetBody.replaceChildren(elements.targetPage);
      return;
    }
    // A new page starts at its top; marked as a programmatic write so the sync
    // handler does not treat it as the reader scrolling.
    setScrollTop(elements.targetBody, 0);
    setScrollLeft(elements.targetBody, 0);
    setScrollTop(elements.sourceBody, 0);
    scheduleTranslatedPageRender();
    updateTranslateButton();
    updateProgress();
    scheduleBackgroundTranslation();
    logger.debug(
      MODULE,
      `rendered attachment ${attachmentID} page ${toDisplayPageLabel(page)} ` +
        `(${page.segments.length} segment(s))`,
    );
  }

  /**
   * The page on screen first, then its neighbours.
   *
   * Immediately cancels any stale `current`-page and `prefetch` tasks left
   * behind on pages the reader scrolled away from, then waits briefly (260ms)
   * before enqueuing the new page so rapid scrolling from the middle back to
   * page 1 never floods the queue with intermediate pages.
   */
  function scheduleBackgroundTranslation(): void {
    if (bgTranslateTimer !== null) {
      clearTimeout(bgTranslateTimer);
      bgTranslateTimer = null;
    }
    const page = document_?.pages[pageIndex];
    if (!page) {
      return;
    }
    const settings = getTranslationSettings();
    cancelPrefetch(attachmentID);
    cancelStaleCurrent(attachmentID, pageIndex);
    if (!settings.autoTranslatePage) {
      updateQueueStatus();
      return;
    }
    const targetPageIndex = pageIndex;
    updateQueueStatus();
    bgTranslateTimer = setTimeout(() => {
      bgTranslateTimer = null;
      if (destroyed || pageIndex !== targetPageIndex) {
        return;
      }
      const activePage = document_?.pages[targetPageIndex];
      if (!activePage || !getTranslationSettings().autoTranslatePage) {
        return;
      }
      if (activePage.status !== "done") {
        void enqueuePageTranslation(attachmentID, targetPageIndex, {
          priority: "current",
        }).catch((error: unknown) => {
          logger.debug(
            MODULE,
            `automatic translation of page ${targetPageIndex + 1} did not run: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
      }
      const latestSettings = getTranslationSettings();
      if (latestSettings.prefetchEnabled && latestSettings.prefetchRadius > 0) {
        cancelPrefetch(attachmentID);
        prefetchAround(
          attachmentID,
          targetPageIndex,
          latestSettings.prefetchRadius,
        );
      }
      updateQueueStatus();
    }, 260);
  }

  let lastQueueToastText = "";

  /** Routes background queue status to the bottom-right toast stack. */
  function updateQueueStatus(): void {
    const snapshot = queueSnapshot();
    const background = snapshot.byPriority.prefetch;
    const waiting = snapshot.pending - background;
    if (!snapshot.pending && !snapshot.running) {
      elements.queueLabel.textContent = "";
      elements.cancelBackgroundButton.hidden = true;
      lastQueueToastText = "";
      dismissToast("queue");
      return;
    }
    const parts: string[] = [];
    if (snapshot.running) {
      parts.push(
        getString("workspace-queue-running", {
          args: { count: snapshot.running },
        }),
      );
    }
    if (waiting > 0) {
      parts.push(
        getString("workspace-queue-waiting", { args: { count: waiting } }),
      );
    }
    if (background > 0) {
      parts.push(
        getString("workspace-queue-background", {
          args: { count: background },
        }),
      );
    }
    const text = parts.join(" · ");
    elements.queueLabel.textContent = text;
    elements.cancelBackgroundButton.hidden = background === 0;
    if (text && text !== lastQueueToastText) {
      lastQueueToastText = text;
      pushToast(text, "info", "queue");
    }
  }

  function updateTranslateButton(): void {
    const translating = isTranslating(attachmentID, pageIndex);
    setWorkspaceIcon(
      elements.translateButton,
      translating ? "stop" : "translate",
      getString(
        translating ? "workspace-cancel" : "workspace-translate-page-tooltip",
      ),
    );
    updateRetryButton();
  }

  /**
   * Keeps "retry failed segments" in step with the page: it exists only while
   * something is broken, and never competes with an in-flight run.
   */
  function updateRetryButton(): void {
    const page = document_?.pages[pageIndex];
    const failed = page
      ? page.segments.filter((segment) => segment.status === "failed").length
      : 0;
    elements.retryButton.hidden = failed === 0;
    elements.retryButton.disabled = isTranslating(attachmentID, pageIndex);
  }

  /**
   * The current page's translation progress, straight from the page model.
   *
   * Derived from segment states rather than accumulated in a callback, so it can
   * never report "15/10": `done` counts prose segments whose status is "done"
   * and `total` counts prose segments, full stop. It is recomputed whenever the
   * service reports a change - including translations started automatically or
   * by a prefetch - and shows only the page on screen, never the neighbours
   * being pre-translated in the background.
   */
  function updateProgress(): void {
    updateRetryButton();
    const page = document_?.pages[pageIndex];
    if (!page) {
      elements.progressLabel.textContent = "";
      return;
    }
    const prose = page.segments.filter(
      (segment) => segment.kind === "paragraph",
    );
    if (!prose.length) {
      elements.progressLabel.textContent = "";
      return;
    }
    const done = prose.filter((segment) => segment.status === "done").length;
    const failed = prose.filter(
      (segment) => segment.status === "failed",
    ).length;
    const translating = isTranslating(attachmentID, pageIndex);
    // Nothing to report for a page that has not started translating yet.
    if (!translating && done === 0 && failed === 0) {
      elements.progressLabel.textContent = "";
      return;
    }
    elements.progressLabel.textContent = failed
      ? getString("workspace-progress-failed", {
          args: { done, total: prose.length, failed },
        })
      : getString("workspace-progress", {
          args: { done, total: prose.length },
        });
  }

  async function onTranslateClicked(): Promise<void> {
    if (!isPluginEnabled()) {
      setStatus("DeepSeek 学术翻译已在设置中停用。", "error");
      return;
    }
    if (isTranslating(attachmentID, pageIndex)) {
      cancelPageTranslation(attachmentID, pageIndex);
      return;
    }
    await ensureLoaded();
    if (destroyed) {
      return;
    }
    const page = document_?.pages[pageIndex];
    if (!page) {
      return;
    }
    /** Callbacks must not touch the toolbar once the reader moved on. */
    const requestedPage = pageIndex;
    if (continuousMode) {
      ensureContinuousSlots();
      syncContinuousWindow(requestedPage);
    } else {
      await requestPdfRender(requestedPage);
    }
    if (destroyed || pageIndex !== requestedPage) {
      return;
    }
    updateTranslateButton();
    try {
      await translatePage(
        attachmentID,
        pageIndex,
        {
          onProgress: (progress) => {
            if (destroyed || pageIndex !== requestedPage) {
              return;
            }
            updateProgress();
            updateTranslateButton();
            if (progress.error) {
              setStatus(
                `${progress.error.message} [${progress.error.code}]`,
                "error",
              );
            }
          },
          onSegmentUpdated: (segment) => {
            if (!destroyed && segment.pageIndex === pageIndex) {
              scheduleTranslatedPageRender();
            }
          },
        },
        // The button means "translate this page": a page that already finished
        // (or finished wrongly) is redone from scratch, not topped up.
        { reset: true },
      );
    } catch (error) {
      if (!destroyed && pageIndex === requestedPage) {
        const code =
          error && typeof error === "object" && "code" in error
            ? String((error as { code: unknown }).code)
            : "unknown";
        const message = error instanceof Error ? error.message : String(error);
        setStatus(`${message} [${code}]`, "error");
        logger.error(
          MODULE,
          `translation of page ${pageIndex + 1} aborted: ${code}`,
        );
      }
    } finally {
      if (!destroyed) {
        updateTranslateButton();
        updateProgress();
        scheduleTranslatedPageRender();
      }
    }
  }

  /**
   * Redoes only the failed segments of the page.
   *
   * Deliberately without `reset: true`: the reader asked to fix the broken
   * paragraphs, not to pay for the whole page again.
   */
  async function onRetryFailedClicked(): Promise<void> {
    const page = document_?.pages[pageIndex];
    if (!page || isTranslating(attachmentID, pageIndex)) {
      return;
    }
    const requestedPage = pageIndex;
    updateTranslateButton();
    try {
      await retryFailedSegments(attachmentID, pageIndex, {
        onProgress: (progress) => {
          if (destroyed || pageIndex !== requestedPage) {
            return;
          }
          updateProgress();
          updateTranslateButton();
          if (progress.error) {
            setStatus(
              `${progress.error.message} [${progress.error.code}]`,
              "error",
            );
          }
        },
        onSegmentUpdated: (segment) => {
          if (!destroyed && segment.pageIndex === pageIndex) {
            scheduleTranslatedPageRender();
          }
        },
      });
    } catch (error) {
      if (!destroyed && pageIndex === requestedPage) {
        const code =
          error && typeof error === "object" && "code" in error
            ? String((error as { code: unknown }).code)
            : "unknown";
        const message = error instanceof Error ? error.message : String(error);
        setStatus(`${message} [${code}]`, "error");
      }
    } finally {
      if (!destroyed) {
        updateTranslateButton();
        updateProgress();
        scheduleTranslatedPageRender();
      }
    }
  }

  /**
   * Draws the translated page.
   *
   * Coalesced: while a page is being translated the segments change several
   * times a second, and redrawing the whole page for each one would waste the
   * time the reader is waiting for text.
   */
  let translatedPageTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleTranslatedPageRender(): void {
    if (destroyed) {
      return;
    }
    if (continuousMode && continuousSlots.length > 0) {
      scheduleContinuousSlotRepaint(pageIndex);
      return;
    }
    if (translatedPageTimer !== null) {
      return;
    }
    translatedPageTimer = setTimeout(() => {
      translatedPageTimer = null;
      renderTranslatedCanvas();
    }, 120);
  }

  function renderTranslatedCanvas(): void {
    const page = document_?.pages[pageIndex];
    if (destroyed || !page) {
      return;
    }
    if (!elements.targetBody.contains(elements.targetPage)) {
      elements.targetBody.replaceChildren(elements.targetPage);
    }
    const fitScale =
      lastRendered?.pageIndex === pageIndex ? lastRendered.fitScale : 0;
    if (!fitScale) {
      // Nothing to align to yet; the original page has not been rendered.
      return;
    }
    const scale = fitScale * targetZoom;
    const targetScrollPosition = readScrollPosition(elements.targetBody);
    const result = renderTranslatedPage({
      page,
      sourceCanvas: elements.sourceCanvas,
      canvas: elements.targetCanvas,
      scale,
      devicePixelRatio: computeAdaptiveRenderDpr(
        page.width * scale,
        page.height * scale,
        Zotero.getMainWindow()?.devicePixelRatio ?? 1,
        maxDevicePixelRatio,
      ),
      hiddenSegments,
      readerTheme,
      sourceRevision,
    });
    lastTranslatedScale = scale;
    elements.targetPage.style.transform = "";
    buildTranslatedTextLayer(doc, elements.targetTextLayer, result.textItems);
    renderMathLayer(doc, elements.targetMathLayer, result.mathItems);
    const richBottom = renderRichTranslationLayer(
      doc,
      elements.targetRichLayer,
      page,
      hiddenSegments,
      scale,
      readerTheme,
      elements.sourceCanvas,
      sourceRevision,
    );
    const canvasCssHeight =
      Number.parseFloat(elements.targetCanvas.style.height) || 0;
    if (richBottom > canvasCssHeight + 4) {
      elements.targetPage.style.minHeight = `${Math.ceil(richBottom + 8)}px`;
      elements.targetPage.style.background = readerTheme.background;
    } else {
      elements.targetPage.style.minHeight = "";
      elements.targetPage.style.background = "";
    }
    /**
     * The canvas changed height with this render (translations stretch or push
     * blocks), so the pane's pixel offset now points somewhere else. Keep the
     * reader where they were.
     */
    restoreScrollPosition(elements.targetBody, targetScrollPosition);
    if (pendingScrollRatio !== null) {
      restoreScrollPosition(elements.targetBody, {
        verticalRatio: pendingScrollRatio,
        horizontalRatio: pendingHorizontalRatio,
      });
      pendingScrollRatio = null;
      pendingHorizontalRatio = 0;
    }
    // Rebuilt with the canvas: a redraw follows every translation update and every
    // resize, and the overlay has to track the same scale the canvas was drawn at.
    buildEditLayer();
    logger.debug(
      MODULE,
      `translated page ${pageIndex + 1}: translated=${result.translatedBlocks} ` +
        `pending=${result.pendingBlocks}${result.overflowed ? " (overflowed)" : ""}`,
    );
  }

  /** Debounces rapid scroll-driven page flips before rasterizing on main thread. */
  function schedulePdfRender(index: number): void {
    lastRequestedPage = index;
    if (pdfRenderDebounceTimer !== null) {
      clearTimeout(pdfRenderDebounceTimer);
    }
    pdfRenderDebounceTimer = setTimeout(() => {
      pdfRenderDebounceTimer = null;
      if (!destroyed && lastRequestedPage === index) {
        void requestPdfRender(index);
      }
    }, 70);
  }

  /** Queues a render behind every other operation using the pdf.js document. */
  function requestPdfRender(index: number): Promise<void> {
    if (pdfRenderDebounceTimer !== null) {
      clearTimeout(pdfRenderDebounceTimer);
      pdfRenderDebounceTimer = null;
    }
    lastRequestedPage = index;
    return pdfWork
      .run(async () => {
        if (destroyed || lastRequestedPage !== index) {
          return;
        }
        await renderPdfPage(index);
      })
      .catch((error: unknown) => {
        logger.error(MODULE, "page render task failed", error);
      });
  }

  async function renderPdfPage(index: number, attempt = 0): Promise<void> {
    const zoom = sourceZoom;
    const width = sourceTargetWidth() * zoom;
    if (width <= 0) {
      // The pane may not be laid out yet (tab just created, window hidden).
      // Retry a few times instead of leaving the pane permanently blank.
      if (renderRetries < 5) {
        renderRetries++;
        setTimeout(() => {
          if (!destroyed) {
            requestPdfRender(index);
          }
        }, 300);
      }
      return;
    }
    renderRetries = 0;
    // The rendered page is about to change size; remember where the reader is.
    const sourceScrollRatio = scrollRatio(elements.sourceBody);
    try {
      const rendered = await renderPageToCanvas(
        attachmentID,
        index,
        elements.sourceCanvas,
        width,
        maxDevicePixelRatio,
      );
      if (destroyed || lastRequestedPage !== index) {
        return;
      }
      paintSourcePage(index, rendered, zoom);
      restoreScrollRatio(elements.sourceBody, sourceScrollRatio);
      // The translated page aligns to the original, and copies figure regions
      // out of it, so it can only be drawn once the original exists.
      scheduleTranslatedPageRender();
      logger.debug(
        MODULE,
        `pdf page ${index + 1} rendered at ${rendered.width}x${rendered.height}`,
      );
    } catch (error) {
      if (destroyed) {
        return;
      }
      if (lastRequestedPage !== index) {
        logger.debug(
          MODULE,
          `ignored stale render failure for page ${index + 1}`,
        );
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      logger.error(
        MODULE,
        `could not render page ${index + 1} (attempt ${attempt + 1}): ${message}`,
        error instanceof Error ? error.stack : "",
      );
      if (attempt === 0 && !destroyed && lastRequestedPage === index) {
        logger.warn(
          MODULE,
          `retrying page ${index + 1} after a transient render failure`,
        );
        await new Promise((resolve) => setTimeout(resolve, 120));
        if (!destroyed && lastRequestedPage === index) {
          await renderPdfPage(index, attempt + 1);
        }
        return;
      }
      showSourceMessage(getString("workspace-error-render"));
    }
  }

  function showSourceMessage(text: string): void {
    elements.sourceBody.replaceChildren(
      createHtmlElement(doc, "p", {
        className: "dsat-ws-message",
        text,
      }),
    );
  }

  /**
   * Width the rendered page should occupy.
   *
   * The pane's padding is subtracted, and so is a scrollbar allowance: on first
   * render the content is short enough that no scrollbar is shown, so
   * clientWidth is a scrollbar too wide, and after rendering the page grew a
   * vertical scrollbar and the canvas overflowed its pane by exactly that much.
   */
  function sourceTargetWidth(): number {
    const body = translationOnly ? elements.targetBody : elements.sourceBody;
    return body.clientWidth - 24 - 16;
  }

  /**
   * Puts a freshly rendered page on screen and rebuilds the layers over it.
   *
   * Both layers are rebuilt rather than patched: a resize changes the scale, and
   * with it the position of every rectangle in each of them.
   */
  function paintSourcePage(
    index: number,
    rendered: RenderedPage,
    zoom: number,
  ): void {
    if (!elements.sourceBody.contains(elements.sourcePage)) {
      elements.sourceBody.replaceChildren(elements.sourcePage);
    }
    elements.sourcePage.style.width = `${rendered.width}px`;
    elements.sourcePage.style.height = `${rendered.height}px`;
    elements.sourcePage.style.transform = "";
    lastRendered = {
      pageIndex: index,
      scale: rendered.scale,
      fitScale: rendered.scale / zoom,
      pageWidth:
        rendered.scale > 0 ? rendered.width / rendered.scale : rendered.width,
      pageHeight:
        rendered.scale > 0 ? rendered.height / rendered.scale : rendered.height,
    };
    sourceRevision++;
    if (!translationOnly) {
      void pdfWork.run(() => refreshTextLayer(index, rendered.scale));
      refreshAnnotationLayer(index, rendered.scale);
    }
  }

  /**
   * Builds the selectable text layer.
   *
   * Async because the runs come from pdf.js; guarded so a page that was flipped
   * away from while the runs were being read cannot install its layer on the
   * page that is now shown.
   */
  async function refreshTextLayer(index: number, scale: number): Promise<void> {
    try {
      const layout = await getPageTextLayout(attachmentID, index);
      if (destroyed || lastRendered?.pageIndex !== index) {
        return;
      }
      buildTextLayer(doc, elements.sourceTextLayer, layout.items, scale);
    } catch (error) {
      logger.debug(
        MODULE,
        `text layer unavailable for page ${index + 1}: ${errorMessage(error)}`,
      );
    }
  }

  /** Draws the library's annotations for the page over the text layer. */
  function refreshAnnotationLayer(index: number, scale: number): void {
    const rendered = lastRendered;
    if (
      destroyed ||
      translationOnly ||
      !rendered ||
      rendered.pageIndex !== index
    ) {
      return;
    }
    // Stored rects are bottom-left origin; the overlay is top-left origin.
    const annotations = annotationsSupported()
      ? listAnnotations(attachmentID)
          .filter((annotation) => annotation.pageIndex === index)
          .map((annotation) => ({
            ...annotation,
            rects: flipRectsVertically(annotation.rects, rendered.pageHeight),
          }))
      : [];
    buildAnnotationOverlay(
      doc,
      elements.sourceAnnotationLayer,
      annotations,
      index,
      scale,
    );
  }

  function showTargetMessage(text: string): void {
    elements.targetBody.replaceChildren(
      createHtmlElement(doc, "p", {
        className: "dsat-ws-message",
        text,
      }),
    );
  }

  function goToPage(next: number, landingScrollRatio?: number): void {
    const total = knownPageCount();
    const targetVertical =
      typeof landingScrollRatio === "number"
        ? Math.min(1, Math.max(0, landingScrollRatio))
        : null;
    if (!total) {
      pendingPageIndex = Math.max(0, Math.floor(next));
      pendingScrollRatio = targetVertical;
      pendingHorizontalRatio = 0;
      return;
    }
    const clamped = Math.max(0, Math.min(total - 1, next));
    if (!document_) {
      pageIndex = clamped;
      pendingPageIndex = clamped;
      pendingScrollRatio = targetVertical;
      pendingHorizontalRatio = 0;
      updateToolbar();
      return;
    }
    if (clamped === pageIndex) {
      return;
    }
    pageIndex = clamped;
    pendingScrollRatio = targetVertical;
    pendingHorizontalRatio = 0;
    if (continuousMode && continuousSlots.length > 0) {
      applyContinuousScrollPosition(clamped, targetVertical ?? 0, 0);
      syncContinuousWindow(clamped);
      updateToolbar();
      updateTranslateButton();
      updateProgress();
      scheduleBackgroundTranslation();
      return;
    }
    renderPage({ immediateRender: true });
  }

  /**
   * Flips pages from user scrolling/keyboard inside the translation pane and
   * notifies the paired native Reader so both panes stay continuously in sync.
   */
  function flipPageFromUser(delta: -1 | 1): boolean {
    const total = knownPageCount();
    if (!total) {
      return false;
    }
    const next = pageIndex + delta;
    if (next < 0 || next >= total) {
      return false;
    }
    const landingVerticalRatio = delta > 0 ? 0 : 1;
    const horizontalRatio = readScrollPosition(
      elements.targetBody,
    ).horizontalRatio;
    goToPage(next, landingVerticalRatio);
    pendingHorizontalRatio = horizontalRatio;
    options.onTranslationPageChange?.(next, {
      verticalRatio: landingVerticalRatio,
      horizontalRatio,
    });
    return true;
  }

  function renderDocument(): void {
    if (destroyed) {
      return;
    }
    if (!document_) {
      return;
    }
    const report = document_.extraction;
    if (report.warnings.length) {
      setStatus(getString("workspace-status-partial"), "info");
    } else if (report.blankPages.length) {
      setStatus(
        getString("workspace-status-blank-pages", {
          args: { count: report.blankPages.length },
        }),
      );
    } else {
      setStatus("");
    }
    renderPage({ immediateRender: true });
  }

  async function load(): Promise<void> {
    if (destroyed) {
      return;
    }
    setStatus(getString("workspace-extracting"));
    updateToolbar();

    /**
     * Paint the page before extracting the text.
     *
     * pdf.js runs on the main thread here (no Web Worker in the add-on sandbox),
     * so extracting an 11-page paper takes ~8 s of solid CPU. Starting that
     * first made the left pane look slow and, worse, the extractor and the
     * renderer used the same pdf.js page objects. Rendering first makes the page
     * appear in well under a second.
     */
    await requestPdfRender(pageIndex);

    try {
      document_ = await pdfWork.run(() => ensureDocument(attachmentID));
      if (destroyed) {
        return;
      }
      if (pendingPageIndex !== null) {
        pageIndex = pendingPageIndex;
        pendingPageIndex = null;
      }
      pageIndex = Math.max(0, Math.min(document_.pageCount - 1, pageIndex));
      renderDocument();
    } catch (error) {
      if (destroyed) {
        return;
      }
      renderExtractionError(error);
    }
  }

  function ensureLoaded(): Promise<void> {
    if (document_) {
      return Promise.resolve();
    }
    if (!loadPromise) {
      loadPromise = load().finally(() => {
        if (!document_) {
          loadPromise = null;
        }
      });
    }
    return loadPromise;
  }

  /**
   * Only the translation pane is affected: even when the text layer cannot be
   * read (scanned PDF), the rendered page on the left stays visible.
   */
  function renderExtractionError(error: unknown): void {
    const code =
      error instanceof ExtractionError ? error.code : ("unknown" as const);
    const message =
      error instanceof Error ? error.message : String(error ?? "unknown error");
    logger.error(MODULE, `extraction failed for ${attachmentID}: ${message}`);

    setStatus(getString("workspace-error-title"), "error");

    const isScanned = code === "no_text_layer";
    elements.targetBody.replaceChildren(
      createHtmlElement(doc, "div", {
        className: "dsat-ws-error",
        text: isScanned
          ? getString("workspace-error-scanned")
          : getString("workspace-error-body"),
      }),
    );
    elements.targetBody.append(
      createHtmlElement(doc, "p", {
        className: "dsat-ws-message dsat-ws-message-detail",
        text: message,
      }),
    );
    updateToolbar();
  }

  // --- edit mode ------------------------------------------------------------

  /**
   * Blocks the reader marked by hand.
   *
   * Held by segment id rather than on the page model: a mark is only a pending
   * decision until "done editing" bakes it into the segment's kind, and ids keep
   * the marks alive across the redraws that a running translation causes.
   */
  const editSelection = new Set<string>();
  /**
   * Translated blocks the reader asked to see in the original language again.
   *
   * View-only: the segment keeps its `targetText`, its status and its cache
   * entry, and the renderer simply leaves the block out so the background page
   * shows its own text. Clicking the block again puts the translation back.
   */
  const hiddenSegments = new Set<string>();
  let editMode = false;

  /** True when this segment is one the translator already receives. */
  function isTranslatableBlock(segment: SegmentRecord): boolean {
    return (
      segment.kind === "paragraph" ||
      (segment.kind === "reference" &&
        getTranslationSettings().translateReferences)
    );
  }

  /**
   * Draws the dashed block overlay over the translated page.
   *
   * Every block gets a rectangle, so the reader can see how the page was cut up.
   * A block already read as prose starts tinted; the rest - formulas, tables,
   * references - are the reason edit mode exists, so they darken on hover and a
   * click marks them for translation.
   */
  function buildEditLayer(): void {
    const activeSlot =
      continuousMode && continuousSlots.length > 0
        ? continuousSlots[pageIndex]
        : null;
    const layer = activeSlot?.editLayer ?? elements.targetEditLayer;
    layer.replaceChildren();
    const page = document_?.pages[pageIndex];
    const scale = activeSlot
      ? activeSlot.renderedScale
      : lastRendered?.pageIndex === pageIndex
        ? lastTranslatedScale
        : 0;
    if (!editMode || !page || !scale) {
      return;
    }
    for (const segment of page.segments) {
      const known = isTranslatableBlock(segment);
      const classes = ["dsat-ws-edit-block"];
      if (known) {
        classes.push("dsat-ws-edit-block-known");
        if (hiddenSegments.has(segment.segmentID)) {
          classes.push("dsat-ws-edit-block-hidden");
        }
      } else {
        classes.push("dsat-ws-edit-block-unknown");
      }
      const box = createHtmlElement(doc, "div", {
        className: classes.join(" "),
      });
      // Positioned exactly where the block sits on the page, in the same CSS
      // pixel space as the canvas underneath it. `position` is inline for the
      // same reason the workspace layout is: without the stylesheet these would
      // otherwise stack as empty blocks under the canvas.
      applyLayout(box, {
        position: "absolute",
        left: `${segment.rect.x * scale}px`,
        top: `${segment.rect.y * scale}px`,
        width: `${Math.max(4, segment.rect.width * scale)}px`,
        height: `${Math.max(4, segment.rect.height * scale)}px`,
      });
      box.dataset.segmentId = segment.segmentID;
      if (editSelection.has(segment.segmentID)) {
        box.classList.add("dsat-ws-edit-block-selected");
      }
      layer.append(box);
    }
  }

  function setEditMode(on: boolean): void {
    editMode = on;
    setWorkspaceIcon(
      elements.editButton,
      on ? "edit-active" : "edit",
      getString(on ? "workspace-edit-done-tooltip" : "workspace-edit-tooltip"),
      on,
    );
    elements.targetEditLayer.style.display = on ? "block" : "none";
    buildEditLayer();
  }

  /**
   * Marks and unmarks blocks.
   *
   * One delegated listener rather than one per rectangle: the layer is rebuilt on
   * every translation update, and a listener per box would pile up a discarded
   * element and its closure on each of them.
   */
  on(elements.targetEditLayer, "click", (event) => {
    const box = event.target as HTMLElement | null;
    const segmentID = box?.dataset?.segmentId;
    if (!segmentID) {
      return;
    }
    const segment = document_?.pages[pageIndex]?.segments.find(
      (candidate) => candidate.segmentID === segmentID,
    );
    if (segment && isTranslatableBlock(segment)) {
      // Already translated: the click swaps the block back to the original
      // language. Nothing is thrown away - only the drawing is skipped - so a
      // second click brings the translation back.
      if (hiddenSegments.has(segmentID)) {
        hiddenSegments.delete(segmentID);
      } else {
        hiddenSegments.add(segmentID);
      }
      scheduleTranslatedPageRender();
      return;
    }
    // Not read as prose: this click marks it, so "done editing" translates it.
    if (editSelection.has(segmentID)) {
      editSelection.delete(segmentID);
      box.classList.remove("dsat-ws-edit-block-selected");
    } else {
      editSelection.add(segmentID);
      box.classList.add("dsat-ws-edit-block-selected");
    }
  });

  /**
   * "Edit" -> "Done editing".
   *
   * Leaving edit mode applies the marks: a block the reader selected but the
   * classifier did not read as prose becomes an ordinary paragraph. That is the
   * shape the rest of the pipeline already understands - it joins the progress
   * count and is sent to the translator.
   */
  function onEditClicked(): void {
    if (!editMode) {
      setEditMode(true);
      setStatus(getString("workspace-edit-hint"));
      return;
    }
    const page = document_?.pages[pageIndex];
    let added = 0;
    if (page) {
      for (const segment of page.segments) {
        if (
          segment.kind === "paragraph" ||
          !editSelection.has(segment.segmentID)
        ) {
          continue;
        }
        segment.kind = "paragraph";
        added++;
      }
    }
    editSelection.clear();
    setEditMode(false);
    setStatus("");
    updateProgress();
    scheduleTranslatedPageRender();
    if (added > 0) {
      void translateEditedBlocks();
    }
  }

  /**
   * Translates the blocks that were just marked.
   *
   * A run already in flight cannot pick them up: its queue was built from the
   * page as it was before they were marked. Joining it and then starting again
   * costs one extra call and is the only way the new blocks get translated.
   */
  async function translateEditedBlocks(): Promise<void> {
    const requestedPage = pageIndex;
    updateTranslateButton();
    try {
      if (isTranslating(attachmentID, requestedPage)) {
        await translatePage(attachmentID, requestedPage);
      }
      await translatePage(attachmentID, requestedPage);
    } catch (error) {
      if (!destroyed && pageIndex === requestedPage) {
        const code =
          error && typeof error === "object" && "code" in error
            ? String((error as { code: unknown }).code)
            : "unknown";
        const message = error instanceof Error ? error.message : String(error);
        setStatus(`${message} [${code}]`, "error");
      }
    } finally {
      if (!destroyed) {
        updateTranslateButton();
        updateProgress();
        scheduleTranslatedPageRender();
      }
    }
  }

  // --- toolbar wiring -------------------------------------------------------

  on(elements.prevButton, "click", () => {
    goToPage(pageIndex - 1);
  });
  on(elements.nextButton, "click", () => {
    goToPage(pageIndex + 1);
  });
  on(elements.pageInput, "change", () => {
    const requested = Number.parseInt(elements.pageInput.value, 10);
    if (Number.isFinite(requested)) {
      goToPage(requested - 1);
    }
    updateToolbar();
  });
  on(elements.syncToggle, "change", () => {
    syncScroll = elements.syncToggle.checked;
    logger.debug(MODULE, `sync scroll ${syncScroll ? "on" : "off"}`);
    if (syncScroll) {
      // Line the panes up straight away instead of waiting for the first scroll.
      mirrorScroll(elements.sourceBody, elements.targetBody);
    }
  });
  on(elements.autoTranslateButton, "click", () => {
    const enabled =
      elements.autoTranslateButton.getAttribute("aria-pressed") !== "true";
    Zotero.Prefs.set(`${config.prefsPrefix}.translate.auto`, enabled, true);
    setWorkspaceIcon(
      elements.autoTranslateButton,
      enabled ? "auto-active" : "auto",
      getString("workspace-auto-translate-tooltip"),
      enabled,
    );
    if (enabled) {
      void ensureLoaded().then(() => {
        if (!destroyed) {
          scheduleBackgroundTranslation();
        }
      });
    } else {
      const cancelled = cancelPrefetch(attachmentID);
      logger.debug(MODULE, `automatic translation off; cancelled ${cancelled}`);
      updateQueueStatus();
    }
  });
  on(elements.translationOnlyButton, "click", () => {
    if (options.onToggleNativeReader) {
      const onlyTranslation = options.onToggleNativeReader();
      setWorkspaceIcon(
        elements.translationOnlyButton,
        onlyTranslation ? "only-active" : "only",
        getString(
          onlyTranslation
            ? "workspace-side-by-side-tooltip"
            : "workspace-only-translation-tooltip",
        ),
        onlyTranslation,
      );
      return;
    }
    translationOnly = !translationOnly;
    elements.sourcePane.style.display = translationOnly ? "none" : "flex";
    elements.syncLabel.style.display = translationOnly ? "none" : "flex";
    const targetHeader = elements.targetPane.querySelector(
      ".dsat-ws-pane-header",
    ) as HTMLElement | null;
    if (targetHeader) {
      targetHeader.style.display = translationOnly ? "none" : "";
    }
    setWorkspaceIcon(
      elements.translationOnlyButton,
      translationOnly ? "only-active" : "only",
      getString(
        translationOnly
          ? "workspace-side-by-side-tooltip"
          : "workspace-only-translation-tooltip",
      ),
      translationOnly,
    );
    requestPdfRender(pageIndex);
  });

  const scheduleZoomPreview = (): void => {
    if (zoomPreviewFrame !== null) {
      return;
    }
    const win = doc.defaultView;
    if (!win) {
      return;
    }
    zoomPreviewFrame = win.requestAnimationFrame(() => {
      zoomPreviewFrame = null;
      if (lastRendered?.pageIndex === pageIndex) {
        const sourceRatio =
          (lastRendered.fitScale * sourceZoom) / lastRendered.scale;
        elements.sourcePage.style.transformOrigin = "top center";
        elements.sourcePage.style.transform = `scale(${sourceRatio})`;
      }
      if (lastRendered?.pageIndex === pageIndex && lastTranslatedScale > 0) {
        const targetRatio =
          (lastRendered.fitScale * targetZoom) / lastTranslatedScale;
        elements.targetPage.style.transformOrigin = "top center";
        elements.targetPage.style.transform = `scale(${targetRatio})`;
      }
    });
  };

  const setZoom = (pane: "source" | "target", factor: number): void => {
    const clamp = (value: number) => Math.min(5, Math.max(0.1, value));
    const oldSourceZoom = sourceZoom;
    const oldTargetZoom = targetZoom;
    if (translationOnly) {
      const next = clamp(targetZoom * factor);
      targetZoom = next;
      // Keep the hidden source canvas matched to targetZoom so copied
      // equations, figures, and references stay tack-sharp when zoomed in.
      sourceZoom = next;
    } else if (syncScroll && !options.onTranslationZoom) {
      const next = clamp(
        (pane === "source" ? sourceZoom : targetZoom) * factor,
      );
      sourceZoom = next;
      targetZoom = next;
    } else if (pane === "source") {
      sourceZoom = clamp(sourceZoom * factor);
    } else {
      targetZoom = clamp(targetZoom * factor);
    }
    if (sourceZoom === oldSourceZoom && targetZoom === oldTargetZoom) {
      return;
    }
    if (pane === "target" && targetZoom !== oldTargetZoom) {
      options.onTranslationZoom?.(targetZoom / oldTargetZoom);
    }
    if (sourceZoom !== oldSourceZoom) {
      zoomSourceDirty = true;
    }
    if (targetZoom !== oldTargetZoom) {
      zoomTargetDirty = true;
    }
    scheduleZoomPreview();
    if (zoomCommitTimer !== null) {
      clearTimeout(zoomCommitTimer);
    }
    zoomCommitTimer = setTimeout(() => {
      zoomCommitTimer = null;
      const rerenderSource = zoomSourceDirty;
      const rerenderTarget = zoomTargetDirty;
      zoomSourceDirty = false;
      zoomTargetDirty = false;
      if (rerenderSource || (rerenderTarget && continuousMode)) {
        if (continuousMode && continuousSlots.length > 0) {
          const anchor = readContinuousScrollPosition();
          continuousLayoutGeneration++;
          ensureContinuousSlots();
          applyContinuousScrollPosition(
            anchor.pageIndex ?? pageIndex,
            anchor.pageOffsetRatio ?? 0,
            anchor.horizontalRatio,
          );
          syncContinuousWindow(pageIndex);
        } else {
          requestPdfRender(pageIndex);
        }
      } else if (rerenderTarget) {
        if (targetZoom > sourceZoom) {
          requestPdfRender(pageIndex);
        } else {
          scheduleTranslatedPageRender();
        }
      }
    }, 100);
  };
  let edgeWheelAccum = 0;
  let edgeWheelDirection = 0;
  let lastEdgeWheelAt = 0;
  let lastPageFlipAt = 0;
  const EDGE_FLIP_THRESHOLD = 90;
  const EDGE_FLIP_COOLDOWN_MS = 280;
  const EDGE_ACCUM_RESET_MS = 450;

  const onZoomWheel =
    (pane: "source" | "target") =>
    (event: Event): void => {
      const wheel = event as WheelEvent;
      activePane = pane;
      pointerInside = true;
      const body =
        pane === "source" ? elements.sourceBody : elements.targetBody;
      const delta =
        wheel.deltaMode === WHEEL_DELTA_LINE
          ? wheel.deltaY * 16
          : wheel.deltaMode === WHEEL_DELTA_PAGE
            ? wheel.deltaY * Math.max(1, body.clientHeight)
            : wheel.deltaY;
      if (wheel.ctrlKey || wheel.metaKey) {
        wheel.preventDefault();
        wheel.stopPropagation();
        setZoom(pane, Math.exp(-delta * 0.0025));
        return;
      }
      if (Math.abs(delta) < 1) {
        return;
      }
      // In continuous multi-page mode, targetBody scrolls naturally across all
      // pages without artificial boundary jump-cuts.
      if (continuousMode && pane === "target" && continuousSlots.length > 0) {
        return;
      }
      const atBottom =
        body.scrollTop + body.clientHeight >= body.scrollHeight - 2;
      const atTop = body.scrollTop <= 2;
      const dir = delta > 0 ? 1 : -1;
      const atBoundary = (dir > 0 && atBottom) || (dir < 0 && atTop);
      if (!atBoundary) {
        edgeWheelAccum = 0;
        edgeWheelDirection = 0;
        return;
      }
      const now = Date.now();
      if (now - lastPageFlipAt < EDGE_FLIP_COOLDOWN_MS) {
        wheel.preventDefault();
        return;
      }
      if (
        dir !== edgeWheelDirection ||
        now - lastEdgeWheelAt > EDGE_ACCUM_RESET_MS
      ) {
        edgeWheelAccum = 0;
        edgeWheelDirection = dir;
      }
      lastEdgeWheelAt = now;
      edgeWheelAccum += Math.abs(delta);
      if (edgeWheelAccum >= EDGE_FLIP_THRESHOLD) {
        edgeWheelAccum = 0;
        if (flipPageFromUser(dir)) {
          lastPageFlipAt = now;
          wheel.preventDefault();
        }
      }
    };
  const sourceWheel = onZoomWheel("source");
  const targetWheel = onZoomWheel("target");
  elements.sourceBody.addEventListener("wheel", sourceWheel, {
    passive: false,
  });
  elements.targetBody.addEventListener("wheel", targetWheel, {
    passive: false,
  });
  disposers.push(() => {
    elements.sourceBody.removeEventListener("wheel", sourceWheel);
    elements.targetBody.removeEventListener("wheel", targetWheel);
    if (zoomCommitTimer !== null) {
      clearTimeout(zoomCommitTimer);
    }
    if (zoomPreviewFrame !== null) {
      doc.defaultView?.cancelAnimationFrame(zoomPreviewFrame);
      zoomPreviewFrame = null;
    }
  });
  on(elements.fitPageButton, "click", () => {
    const previousTargetZoom = targetZoom;
    if (zoomCommitTimer !== null) {
      clearTimeout(zoomCommitTimer);
      zoomCommitTimer = null;
    }
    zoomSourceDirty = false;
    zoomTargetDirty = false;
    sourceZoom = 1;
    targetZoom = 1;
    elements.sourcePage.style.transform = "";
    elements.targetPage.style.transform = "";
    if (previousTargetZoom !== targetZoom) {
      options.onTranslationZoom?.(targetZoom / previousTargetZoom);
    }
    if (continuousMode && continuousSlots.length > 0) {
      const anchor = readContinuousScrollPosition();
      continuousLayoutGeneration++;
      ensureContinuousSlots();
      applyContinuousScrollPosition(
        anchor.pageIndex ?? pageIndex,
        anchor.pageOffsetRatio ?? 0,
        anchor.horizontalRatio,
      );
      syncContinuousWindow(pageIndex);
    } else {
      requestPdfRender(pageIndex);
    }
  });
  on(elements.syncZoomButton, "click", () => {
    if (!options.onToggleSynchronizedZoom) {
      return;
    }
    const enabled = options.onToggleSynchronizedZoom();
    setWorkspaceIcon(
      elements.syncZoomButton,
      enabled ? "zoom-sync-active" : "zoom-sync",
      getString("workspace-sync-zoom-tooltip"),
      enabled,
    );
  });

  // --- source picker and source test ---------------------------------------
  const fillSourceSelect = (): void => {
    const selected = getTranslationSettings().providerId;
    elements.sourceSelect.replaceChildren();
    for (const id of [
      "auto",
      "deepseek",
      "google",
      "bing",
      "lingva",
      "youdao",
      "huoshan",
      "haici",
      "cnki",
      "iciba",
      "deeplx",
      "mymemory",
      "mtranserver",
      "libretranslate",
    ]) {
      const option = createHtmlElement(doc, "option", {
        attrs: { value: id },
        text: isProviderId(id)
          ? providerLabel(id)
          : getString("pref-provider-auto"),
      });
      if (id === selected) {
        option.selected = true;
      }
      elements.sourceSelect.append(option);
    }
  };
  fillSourceSelect();
  on(elements.sourceSelect, "change", () => {
    Zotero.Prefs.set(
      `${config.prefsPrefix}.translate.provider`,
      elements.sourceSelect.value,
      true,
    );
    setStatus(
      getString("workspace-source-set", {
        args: {
          label: isProviderId(elements.sourceSelect.value)
            ? providerLabel(elements.sourceSelect.value)
            : getString("pref-provider-auto"),
        },
      }),
    );
  });
  on(elements.translateButton, "click", () => {
    void onTranslateClicked();
  });
  on(elements.retryButton, "click", () => {
    void onRetryFailedClicked();
  });
  on(elements.editButton, "click", () => {
    onEditClicked();
  });

  // --- selection and annotations -------------------------------------------

  /**
   * Page context for a selection: the window and the render it belongs to, or
   * null when nothing is drawn. Centralised because every selection and
   * annotation path needs the same three checks.
   */
  function currentPageContext(): {
    win: Window;
    rendered: NonNullable<typeof lastRendered>;
  } | null {
    const win = doc.defaultView;
    const rendered = lastRendered;
    if (
      !win ||
      !rendered ||
      rendered.pageIndex !== pageIndex ||
      rendered.scale <= 0
    ) {
      return null;
    }
    return { win, rendered };
  }

  /** Returns the toolbar to its default state: two buttons, no note editor. */
  function resetAnnotateToolbar(): void {
    elements.annotateHighlightButton.style.display = "";
    elements.annotateNoteButton.style.display = "";
    elements.noteInput.style.display = "none";
    elements.noteInput.value = "";
    elements.noteSaveButton.style.display = "none";
    pendingSelection = null;
  }

  function hideAnnotateToolbar(): void {
    elements.annotateToolbar.style.display = "none";
    resetAnnotateToolbar();
  }

  /**
   * Shows the floating toolbar over a selection on the page, hides it otherwise.
   *
   * A selection anywhere else in Zotero is ignored, so the toolbar cannot appear
   * over the library while the reader is looking at something unrelated.
   */
  function updateAnnotateToolbar(): void {
    // While a note is being written the toolbar belongs to the editor and must
    // not be rebuilt under the reader's cursor.
    if (pendingSelection) {
      return;
    }
    const context = currentPageContext();
    if (!context || !annotationsSupported()) {
      hideAnnotateToolbar();
      return;
    }
    const { win, rendered } = context;
    const rects = selectionRects(
      win,
      elements.sourcePage,
      rendered.scale,
      rendered.pageWidth,
      rendered.pageHeight,
    );
    const anchor = selectionAnchor(win, elements.sourcePage);
    if (!rects.length || !anchor) {
      hideAnnotateToolbar();
      return;
    }
    resetAnnotateToolbar();
    elements.annotateToolbar.style.display = "flex";
    const width = elements.annotateToolbar.getBoundingClientRect().width;
    const maxLeft = Math.max(2, elements.sourcePage.clientWidth - width - 2);
    elements.annotateToolbar.style.left = `${Math.min(Math.max(2, anchor.left), maxLeft)}px`;
    elements.annotateToolbar.style.top = `${Math.max(2, anchor.top - 34)}px`;
  }

  /** Non-null while the inline note editor is open for a captured selection. */
  let pendingSelection: {
    rects: number[][];
    text: string;
    pageLabel: string;
  } | null = null;

  /**
   * Selection geometry converted into the space annotations are stored in.
   *
   * The DOM reports boxes in viewport pixels - top-left origin, y down - while
   * Zotero stores rectangles in PDF points with a bottom-left origin. Skipping
   * the flip makes every annotation land mirrored on the page.
   */
  function selectionInStoredSpace(
    win: Window,
    rendered: NonNullable<typeof lastRendered>,
  ): number[][] {
    const viewport = selectionRects(
      win,
      elements.sourcePage,
      rendered.scale,
      rendered.pageWidth,
      rendered.pageHeight,
    );
    return flipRectsVertically(viewport, rendered.pageHeight);
  }

  function currentPageLabel(): string {
    const page = document_?.pages[pageIndex];
    return page ? toDisplayPageLabel(page) : String(pageIndex + 1);
  }

  /** Shared tail of both creation paths: report, clear the selection, redraw. */
  function finishAnnotation(
    created: boolean,
    context: { win: Window; rendered: NonNullable<typeof lastRendered> },
  ): void {
    if (destroyed) {
      return;
    }
    setStatus(
      getString(
        created ? "workspace-annotation-added" : "workspace-annotation-failed",
      ),
      created ? "info" : "error",
    );
    context.win.getSelection()?.removeAllRanges();
    hideAnnotateToolbar();
    if (created) {
      refreshAnnotationLayer(pageIndex, context.rendered.scale);
    }
  }

  /** Creates a highlight for the current selection. */
  async function addHighlight(): Promise<void> {
    const context = currentPageContext();
    if (!context) {
      return;
    }
    const { win, rendered } = context;
    const rects = selectionInStoredSpace(win, rendered);
    if (!rects.length) {
      hideAnnotateToolbar();
      return;
    }
    const created = await createHighlight({
      attachmentID,
      pageIndex,
      pageLabel: currentPageLabel(),
      rects,
      text: selectedText(win),
    });
    finishAnnotation(created, context);
  }

  /**
   * Opens the inline note editor.
   *
   * The selection is captured up front, because moving focus into the text field
   * collapses it - reading the selection later would find nothing.
   */
  function startNote(): void {
    const context = currentPageContext();
    if (!context) {
      return;
    }
    const rects = selectionInStoredSpace(context.win, context.rendered);
    if (!rects.length) {
      hideAnnotateToolbar();
      return;
    }
    pendingSelection = {
      rects,
      text: selectedText(context.win),
      pageLabel: currentPageLabel(),
    };
    elements.noteInput.value = "";
    elements.annotateHighlightButton.style.display = "none";
    elements.annotateNoteButton.style.display = "none";
    elements.noteInput.style.display = "inline-block";
    elements.noteSaveButton.style.display = "inline-block";
    elements.noteInput.focus();
  }

  /** Saves the note that is being written. */
  async function saveNote(): Promise<void> {
    const context = currentPageContext();
    const pending = pendingSelection;
    const comment = elements.noteInput.value.trim();
    if (!context || !pending || !comment) {
      hideAnnotateToolbar();
      return;
    }
    const created = await createNote({
      attachmentID,
      pageIndex,
      pageLabel: pending.pageLabel,
      rects: pending.rects,
      text: pending.text,
      comment,
    });
    finishAnnotation(created, context);
  }

  const onSelectionChanged = (): void => {
    /**
     * Read on the next tick: at `mouseup` the DOM has not finished updating the
     * range, and `getClientRects()` would return the previous selection's boxes.
     */
    setTimeout(() => {
      if (!destroyed) {
        updateAnnotateToolbar();
      }
    }, 0);
  };
  /**
   * On the page, not on the window.
   *
   * A selection can only be made in the text layer, which is inside
   * `sourcePage`. Listening on the main-window document instead ran the
   * selection handler for every mouse-up and key-up anywhere in Zotero - one
   * deferred callback per keystroke in the search box, the item pane, every
   * other tab - for as long as a workspace stayed open.
   */
  on(elements.sourcePage, "mouseup", onSelectionChanged);
  on(elements.sourcePage, "keyup", onSelectionChanged);
  // Clicking away from an open note editor closes it. Left on the window on
  // purpose (the click lands outside the workspace), and it does nothing until
  // a note is actually being written.
  on(doc, "mousedown", (event) => {
    const target = event.target as Node | null;
    if (
      pendingSelection &&
      !(target && elements.annotateToolbar.contains(target))
    ) {
      hideAnnotateToolbar();
    }
  });
  // Pressing a toolbar button must not drop the selection it is about to act on;
  // the note field is the exception, since it has to receive focus.
  on(elements.annotateToolbar, "mousedown", (event) => {
    if (event.target !== elements.noteInput) {
      event.preventDefault();
    }
  });
  on(elements.annotateHighlightButton, "click", () => {
    void addHighlight();
  });
  on(elements.annotateNoteButton, "click", () => {
    startNote();
  });
  on(elements.noteSaveButton, "click", () => {
    void saveNote();
  });
  on(elements.noteInput, "keydown", (event) => {
    const key = (event as KeyboardEvent).key;
    if (key === "Enter") {
      event.preventDefault();
      void saveNote();
    } else if (key === "Escape") {
      event.preventDefault();
      hideAnnotateToolbar();
    }
  });

  /**
   * Annotations changed in Zotero's own reader must show up here too. The
   * library is the shared source of truth, so a notification about an item is
   * enough - no coupling to the native reader's internal objects is needed.
   * Coalesced, because editing a note fires a notification per keystroke.
   */
  if (options.presentation !== "translation-only") {
    let annotationRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleAnnotationRefresh = (): void => {
      if (destroyed || annotationRefreshTimer !== null) {
        return;
      }
      annotationRefreshTimer = setTimeout(() => {
        annotationRefreshTimer = null;
        const rendered = lastRendered;
        if (!destroyed && rendered) {
          refreshAnnotationLayer(rendered.pageIndex, rendered.scale);
        }
      }, 250);
    };
    const annotationObserver = {
      notify: (
        event: string,
        type: string,
        ids: Array<string | number>,
      ): void => {
        if (destroyed || type !== "item") {
          return;
        }
        const relevant = ids.some((id) =>
          isAnnotationOf(Number(id), attachmentID),
        );
        // A deleted item can no longer be attributed to an attachment, so a
        // deletion or a move to the trash always refreshes.
        if (relevant || event === "delete" || event === "trash") {
          scheduleAnnotationRefresh();
        }
      },
    };
    const observerID = Zotero.Notifier.registerObserver(
      annotationObserver,
      ["item"],
      /**
       * Per attachment, not per plugin: Zotero's `unregisterObserver` removes
       * *every* observer registered under an id, so a shared id meant closing
       * one workspace silently stopped annotation syncing in all the others.
       */
      `${config.addonRef}-annotations-${attachmentID}`,
    );
    disposers.push(() => {
      if (annotationRefreshTimer !== null) {
        clearTimeout(annotationRefreshTimer);
      }
      Zotero.Notifier.unregisterObserver(observerID);
    });
  }

  /**
   * Background prefetches are visible and interruptible on their own: the
   * "stop pre-translation" button appears exactly while such work exists, and
   * the page on screen is cancelled through the translate button, which turns
   * into its cancel control while the page is running.
   */
  on(elements.cancelBackgroundButton, "click", () => {
    const cancelled = cancelPrefetch(attachmentID);
    logger.debug(MODULE, `background translation cancelled (${cancelled})`);
    updateQueueStatus();
  });
  // The queue reports its own changes; redrawing the status line from the
  // service's view of the world keeps the two in step even when work was
  // scheduled from somewhere else (the item pane, a prefetch chain).
  disposers.push(
    onQueueChanged(() => {
      if (!destroyed) {
        updateQueueStatus();
        updateTranslateButton();
        updateProgress();
      }
    }),
  );
  // Keep workspace toolbar controls (AUTO button, source selector) in live sync
  // with changes made from the Zotero sidebar or the Preferences window.
  if (typeof Zotero.Prefs?.registerObserver === "function") {
    const syncAutoButton = (): void => {
      if (destroyed) {
        return;
      }
      const enabled = getTranslationSettings().autoTranslatePage;
      setWorkspaceIcon(
        elements.autoTranslateButton,
        enabled ? "auto-active" : "auto",
        getString("workspace-auto-translate-tooltip"),
        enabled,
      );
      scheduleBackgroundTranslation();
    };
    const syncPrefetch = (): void => {
      if (!destroyed) {
        scheduleBackgroundTranslation();
      }
    };
    const syncProviderSelect = (): void => {
      if (destroyed) {
        return;
      }
      const selected = getTranslationSettings().providerId;
      if (elements.sourceSelect.value !== selected) {
        elements.sourceSelect.value = selected;
      }
    };
    const observers: Array<[string, () => void]> = [
      [`${config.prefsPrefix}.translate.auto`, syncAutoButton],
      [`${config.prefsPrefix}.prefetch.enabled`, syncPrefetch],
      [`${config.prefsPrefix}.translate.provider`, syncProviderSelect],
    ];
    for (const [key, handler] of observers) {
      const symbol = Zotero.Prefs.registerObserver(key, handler, true);
      disposers.push(() => {
        try {
          Zotero.Prefs.unregisterObserver(symbol);
        } catch {
          /* ignore during shutdown */
        }
      });
    }
  }
  // The service is the source of truth for translation state, so the view
  // follows it rather than only the click handler that started the work.
  disposers.push(
    onPageUpdated((updatedAttachmentID, updatedPageIndex) => {
      if (destroyed || updatedAttachmentID !== attachmentID) {
        return;
      }
      if (continuousMode && continuousSlots.length > 0) {
        if (continuousSlots[updatedPageIndex]?.mounted) {
          scheduleContinuousSlotRepaint(updatedPageIndex);
        }
        if (updatedPageIndex === pageIndex) {
          updateProgress();
          updateTranslateButton();
        }
        return;
      }
      if (updatedPageIndex === pageIndex) {
        scheduleTranslatedPageRender();
        updateProgress();
        updateTranslateButton();
      }
    }),
  );

  /**
   * Scroll events are fired for programmatic writes too, and *after* the write
   * returns - so a boolean "syncing" flag is already clear again when the event
   * arrives. The two panes then mirrored each other's echo: the page shivered up
   * and down and kept drifting on its own. Each pane therefore remembers the
   * offset we last wrote to it, and events that match it are ignored.
   */
  const onSourceScroll = () => {
    if (!syncScroll || isOwnScroll(elements.sourceBody)) {
      return;
    }
    mirrorScroll(elements.sourceBody, elements.targetBody);
  };
  const onTargetScroll = () => {
    if (isOwnScroll(elements.targetBody)) {
      return;
    }
    if (continuousMode && continuousSlots.length > 0) {
      const pos = readContinuousScrollPosition();
      if (typeof pos.pageIndex === "number" && pos.pageIndex !== pageIndex) {
        pageIndex = pos.pageIndex;
        updateToolbar();
        updateTranslateButton();
        updateProgress();
        // Debounce heavy pdf.js rasterization while scrolling so the main
        // thread stays completely free for silky 60fps compositor scrolling.
        scheduleContinuousWindowSync(pageIndex);
        scheduleBackgroundTranslation();
      }
      pendingTargetScrollPos = pos;
      if (targetScrollSyncFrame === null) {
        const win = doc.defaultView;
        if (win?.requestAnimationFrame) {
          targetScrollSyncFrame = win.requestAnimationFrame(() => {
            targetScrollSyncFrame = null;
            const latest = pendingTargetScrollPos;
            pendingTargetScrollPos = null;
            if (!destroyed && latest) {
              options.onTranslationScroll?.(latest);
            }
          });
        } else {
          pendingTargetScrollPos = null;
          options.onTranslationScroll?.(pos);
        }
      }
      return;
    }
    options.onTranslationScroll?.(readScrollPosition(elements.targetBody));
    if (!syncScroll || options.onTranslationScroll) {
      return;
    }
    mirrorScroll(elements.targetBody, elements.sourceBody);
  };
  on(elements.sourceBody, "scroll", onSourceScroll);
  on(elements.targetBody, "scroll", onTargetScroll);
  on(elements.sourceBody, "mouseenter", () => {
    if (!translationOnly) {
      activePane = "source";
    }
  });
  on(elements.targetBody, "mouseenter", () => {
    activePane = "target";
  });
  on(elements.root, "mouseenter", () => {
    pointerInside = true;
  });
  on(elements.root, "mouseleave", () => {
    pointerInside = false;
  });
  on(elements.sourceBody, "pointerdown", () => {
    activePane = "source";
    pointerInside = true;
    elements.sourceBody.focus({ preventScroll: true });
  });
  on(elements.targetBody, "pointerdown", () => {
    activePane = "target";
    pointerInside = true;
    elements.targetBody.focus({ preventScroll: true });
  });

  function clearCrossHighlights(): void {
    const existing = elements.targetBody.querySelectorAll(
      ".dsat-ws-cross-highlight",
    );
    for (const el of Array.from(existing) as Element[]) {
      el.remove();
    }
  }

  function setCrossHighlight(target: CrossHighlightTarget | null): void {
    clearCrossHighlights();
    if (!target || !document_ || destroyed) {
      return;
    }
    const page = document_.pages[target.pageIndex];
    if (!page || page.width <= 0 || page.height <= 0) {
      return;
    }
    const host =
      continuousMode && continuousSlots[target.pageIndex]
        ? continuousSlots[target.pageIndex].host
        : target.pageIndex === pageIndex
          ? elements.targetPage
          : null;
    if (!host) {
      return;
    }
    const scale =
      continuousMode && continuousSlots[target.pageIndex]
        ? continuousSlots[target.pageIndex].renderedScale
        : lastTranslatedScale;
    if (!scale || scale <= 0) {
      return;
    }
    const selX0 = target.nx0 * page.width;
    const selX1 = target.nx1 * page.width;
    const selY0 = target.ny0 * page.height;
    const selY1 = target.ny1 * page.height;

    const selH = Math.max(1, selY1 - selY0);
    const minOverlapY = Math.max(2, Math.min(selH * 0.35, 8));

    const matched = page.segments.filter((seg) => {
      if (!hasVisibleTranslation(seg, hiddenSegments)) {
        return false;
      }
      const r = seg.rect;
      const overlapX = Math.min(r.x + r.width, selX1) - Math.max(r.x, selX0);
      const overlapY = Math.min(r.y + r.height, selY1) - Math.max(r.y, selY0);
      return overlapX > 2 && overlapY > minOverlapY;
    });

    const hostRect = host.getBoundingClientRect();
    const hostOriginLeft = hostRect.left + (host.clientLeft || 0);
    const hostOriginTop = hostRect.top + (host.clientTop || 0);
    let drewAnyExact = false;

    // Pass 1: exact sentence-level DOM Range rects when left selection text is available.
    if (target.selectedText?.trim()) {
      for (const seg of matched) {
        const zhSource = seg.renderText ?? seg.targetText;
        if (!zhSource) {
          continue;
        }
        const blockEl = host.querySelector<HTMLElement>(
          `.dsat-ws-rich-block[data-segment-id="${CSS.escape(seg.segmentID)}"]`,
        );
        if (!blockEl) {
          continue;
        }
        const enSents = splitEnglishSentences(seg.sourceText);
        const zhSents = splitChineseSentences(zhSource);
        const approxRatio = Math.max(
          0,
          Math.min(
            1,
            ((selY0 + selY1) * 0.5 - seg.rect.y) / Math.max(1, seg.rect.height),
          ),
        );
        const mappedZh = mapSelectedSentences(
          target.selectedText,
          enSents,
          zhSents,
          null,
          approxRatio,
        );
        const rawRects: DOMRect[] = [];
        for (const zhSent of mappedZh) {
          rawRects.push(...findDomTextClientRects(blockEl, zhSent.text));
        }
        for (const cr of mergeLineRects(rawRects)) {
          const overlay = createHtmlElement(doc, "div", {
            className: "dsat-ws-cross-highlight",
          });
          applyLayout(overlay, {
            position: "absolute",
            left: `${Math.max(0, cr.left - hostOriginLeft - 1)}px`,
            top: `${Math.max(0, cr.top - hostOriginTop - 1)}px`,
            width: `${cr.width + 2}px`,
            height: `${cr.height + 2}px`,
            pointerEvents: "none",
            zIndex: "4",
          });
          host.append(overlay);
          drewAnyExact = true;
        }
      }
    }

    if (drewAnyExact) {
      return;
    }

    // Pass 2: fallback vertical-slice highlight only when no exact sentence matched.
    for (const seg of matched) {
      const r = seg.rect;
      const segH = Math.max(1, r.height);
      const ratioStart = Math.max(0, Math.min(0.95, (selY0 - r.y) / segH));
      const ratioEnd = Math.max(
        ratioStart + 0.08,
        Math.min(1, (selY1 - r.y) / segH),
      );
      const blockEl = host.querySelector<HTMLElement>(
        `.dsat-ws-rich-block[data-segment-id="${CSS.escape(seg.segmentID)}"]`,
      );

      let left: number;
      let width: number;
      let top: number;
      let height: number;
      if (blockEl) {
        left = blockEl.offsetLeft;
        width = blockEl.offsetWidth;
        const bh = Math.max(10, blockEl.offsetHeight);
        top = blockEl.offsetTop + bh * ratioStart;
        height = Math.max(12, bh * (ratioEnd - ratioStart));
      } else {
        left = r.x * scale;
        width = r.width * scale;
        const bh = Math.max(10, r.height * scale);
        top = r.y * scale + bh * ratioStart;
        height = Math.max(12, bh * (ratioEnd - ratioStart));
      }
      const overlay = createHtmlElement(doc, "div", {
        className: "dsat-ws-cross-highlight",
      });
      applyLayout(overlay, {
        position: "absolute",
        left: `${Math.max(0, left - 2)}px`,
        top: `${Math.max(0, top - 1)}px`,
        width: `${width + 4}px`,
        height: `${height + 2}px`,
        pointerEvents: "none",
        zIndex: "4",
      });
      host.append(overlay);
    }
  }

  elements.targetBody.addEventListener("mouseup", () => {
    clearCrossHighlights();
    const sel = doc.defaultView?.getSelection?.();
    if (!sel || sel.isCollapsed || !sel.rangeCount || !document_) {
      options.onTranslatedSelectionChange?.([]);
      return;
    }
    const range = sel.getRangeAt(0);
    const rangeRect = range.getBoundingClientRect();
    if (rangeRect.width < 2 && rangeRect.height < 2) {
      options.onTranslatedSelectionChange?.([]);
      return;
    }
    const minOverlapY = Math.max(2, Math.min(rangeRect.height * 0.35, 8));
    const blocks = elements.targetBody.querySelectorAll<HTMLElement>(
      ".dsat-ws-rich-block[data-segment-id]",
    );
    const exactTargets: CrossHighlightTarget[] = [];
    const fallbackTargets: CrossHighlightTarget[] = [];
    for (const block of Array.from(blocks) as HTMLElement[]) {
      const bRect = block.getBoundingClientRect();
      const ox =
        Math.min(bRect.right, rangeRect.right) -
        Math.max(bRect.left, rangeRect.left);
      const oy =
        Math.min(bRect.bottom, rangeRect.bottom) -
        Math.max(bRect.top, rangeRect.top);
      if (ox <= 2 || oy <= minOverlapY) {
        continue;
      }
      const segId = block.getAttribute("data-segment-id");
      if (!segId) {
        continue;
      }
      let foundSeg: SegmentRecord | null = null;
      let foundPage: PageRecord | null = null;
      for (const p of document_.pages) {
        const hit = p.segments.find((s) => s.segmentID === segId);
        if (hit) {
          foundSeg = hit;
          foundPage = p;
          break;
        }
      }
      if (
        !foundSeg ||
        !foundPage ||
        foundPage.width <= 0 ||
        foundPage.height <= 0
      ) {
        continue;
      }
      const bh = Math.max(1, bRect.height);
      const ratioStart = Math.max(
        0,
        Math.min(0.95, (rangeRect.top - bRect.top) / bh),
      );
      const ratioEnd = Math.max(
        ratioStart + 0.08,
        Math.min(1, (rangeRect.bottom - bRect.top) / bh),
      );
      const r = foundSeg.rect;
      const selStr = sel.toString();
      const offsets = getDomSelectionOffsets(block, range);
      const zhSents = splitChineseSentences(
        foundSeg.renderText ?? foundSeg.targetText ?? block.textContent ?? "",
      );
      const enSents = splitEnglishSentences(foundSeg.sourceText);
      const mappedEn = mapSelectedSentences(selStr, zhSents, enSents, offsets);
      let fallbackStart = ratioStart;
      let fallbackEnd = ratioEnd;
      if (mappedEn.length > 0 && foundSeg.sourceText.length > 0) {
        const srcLen = Math.max(1, foundSeg.sourceText.length);
        fallbackStart = Math.max(0, Math.min(0.95, mappedEn[0].start / srcLen));
        fallbackEnd = Math.max(
          fallbackStart + 0.08,
          Math.min(1, mappedEn[mappedEn.length - 1].end / srcLen),
        );
      }
      const item: CrossHighlightTarget = {
        pageIndex: foundPage.pageIndex,
        nx0: Math.max(0, r.x / foundPage.width),
        nx1: Math.min(1, (r.x + r.width) / foundPage.width),
        ny0: Math.max(0, (r.y + r.height * fallbackStart) / foundPage.height),
        ny1: Math.min(1, (r.y + r.height * fallbackEnd) / foundPage.height),
        segNx0: Math.max(0, r.x / foundPage.width),
        segNy0: Math.max(0, r.y / foundPage.height),
        segNx1: Math.min(1, (r.x + r.width) / foundPage.width),
        segNy1: Math.min(1, (r.y + r.height) / foundPage.height),
        matchedTexts: mappedEn.map((s) => s.text),
      };
      if (mappedEn.length > 0) {
        exactTargets.push(item);
      } else {
        fallbackTargets.push(item);
      }
    }
    options.onTranslatedSelectionChange?.(
      exactTargets.length > 0 ? exactTargets : fallbackTargets,
    );
  });
  // Re-render at the new width so the page keeps fitting its pane.
  // ResizeObserver is not part of the add-on sandbox's global scope, so the
  // window's resize event is used instead.
  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  let lastObservedTargetWidth = 0;
  const scheduleResizeRender = () => {
    if (destroyed) {
      return;
    }
    if (resizeTimer !== null) {
      clearTimeout(resizeTimer);
    }
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      if (continuousMode && continuousSlots.length > 0) {
        const anchor = readContinuousScrollPosition();
        continuousLayoutGeneration++;
        ensureContinuousSlots();
        applyContinuousScrollPosition(
          anchor.pageIndex ?? pageIndex,
          anchor.pageOffsetRatio ?? 0,
          anchor.horizontalRatio,
        );
        syncContinuousWindow(pageIndex);
      } else {
        requestPdfRender(pageIndex);
      }
    }, 80);
  };
  const viewWindow = doc.defaultView;
  const PaneResizeObserver = (
    viewWindow as unknown as {
      ResizeObserver?: new (cb: () => void) => {
        observe(el: Element): void;
        disconnect(): void;
      };
    } | null
  )?.ResizeObserver;
  if (PaneResizeObserver) {
    const bodyResizeObserver = new PaneResizeObserver(() => {
      const w = elements.targetBody.clientWidth;
      if (w > 40 && Math.abs(w - lastObservedTargetWidth) >= 4) {
        lastObservedTargetWidth = w;
        scheduleResizeRender();
      }
    });
    bodyResizeObserver.observe(elements.targetBody);
    disposers.push(() => bodyResizeObserver.disconnect());
  }
  const onWorkspaceKeyDown = (event: KeyboardEvent): void => {
    if (!elements.root.getClientRects().length) {
      return;
    }
    if (
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey ||
      ![
        "ArrowUp",
        "ArrowDown",
        "ArrowLeft",
        "ArrowRight",
        "PageUp",
        "PageDown",
      ].includes(event.key)
    ) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (
      target?.closest?.(
        "input, textarea, select, button, [contenteditable]:not([contenteditable='false'])",
      )
    ) {
      return;
    }
    const active = doc.activeElement;
    if (
      !pointerInside &&
      !elements.root.matches(":hover") &&
      !elements.root.contains(active)
    ) {
      return;
    }

    const body =
      translationOnly || activePane === "target"
        ? elements.targetBody
        : elements.sourceBody;
    if (event.key === "PageUp" || event.key === "PageDown") {
      event.preventDefault();
      const atBottom =
        body.scrollTop + body.clientHeight >= body.scrollHeight - 2;
      const atTop = body.scrollTop <= 2;
      if (event.key === "PageDown" && atBottom) {
        flipPageFromUser(1);
      } else if (event.key === "PageUp" && atTop) {
        flipPageFromUser(-1);
      } else {
        const step = Math.max(120, body.clientHeight * 0.88);
        body.scrollBy({
          top: event.key === "PageUp" ? -step : step,
          behavior: "smooth",
        });
      }
      return;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const atBottom =
        body.scrollTop + body.clientHeight >= body.scrollHeight - 2;
      const atTop = body.scrollTop <= 2;
      if (event.key === "ArrowDown" && atBottom) {
        flipPageFromUser(1);
        return;
      }
      if (event.key === "ArrowUp" && atTop) {
        flipPageFromUser(-1);
        return;
      }
      const step = Math.max(48, body.clientHeight * 0.12);
      body.scrollBy({
        top: event.key === "ArrowUp" ? -step : step,
        behavior: "smooth",
      });
      return;
    }

    const horizontal = body.scrollWidth - body.clientWidth;
    if (horizontal > 2) {
      event.preventDefault();
      const step = Math.max(64, body.clientWidth * 0.2);
      body.scrollBy({
        left: event.key === "ArrowLeft" ? -step : step,
        behavior: "smooth",
      });
    } else if (!externalPageNavigation || pageNavigationVisible) {
      event.preventDefault();
      goToPage(pageIndex + (event.key === "ArrowLeft" ? -1 : 1));
    }
  };
  // Capture before Zotero's tab shortcuts see the arrow key and consume it.
  doc.addEventListener("keydown", onWorkspaceKeyDown, true);
  viewWindow?.addEventListener("resize", scheduleResizeRender);
  disposers.push(() => {
    if (resizeTimer !== null) {
      clearTimeout(resizeTimer);
    }
    doc.removeEventListener("keydown", onWorkspaceKeyDown, true);
    viewWindow?.removeEventListener("resize", scheduleResizeRender);
  });

  if (translationOnly) {
    elements.sourcePane.style.display = "none";
    elements.syncLabel.style.display = "none";
    const targetHeader = elements.targetPane.querySelector(
      ".dsat-ws-pane-header",
    ) as HTMLElement | null;
    if (targetHeader) {
      targetHeader.style.display = "none";
    }
    elements.translationOnlyButton.style.display = options.onToggleNativeReader
      ? ""
      : "none";
  }
  if (externalPageNavigation) {
    elements.pageLabel.style.display = "none";
  }
  elements.syncZoomButton.style.display = options.onToggleSynchronizedZoom
    ? ""
    : "none";
  setPageNavigationVisible(pageNavigationVisible);

  if (options.deferExtraction) {
    updateToolbar();
    showTargetMessage(getString("workspace-translation-not-loaded"));
    if (getTranslationSettings().autoTranslatePage) {
      setTimeout(() => {
        if (!destroyed) {
          void ensureLoaded();
        }
      }, 750);
    }
  } else {
    void ensureLoaded();
  }

  return {
    attachmentID,
    destroy(): void {
      destroyed = true;
      if (pdfRenderDebounceTimer !== null) {
        clearTimeout(pdfRenderDebounceTimer);
        pdfRenderDebounceTimer = null;
      }
      if (bgTranslateTimer !== null) {
        clearTimeout(bgTranslateTimer);
        bgTranslateTimer = null;
      }
      if (translatedPageTimer !== null) {
        clearTimeout(translatedPageTimer);
        translatedPageTimer = null;
      }
      if (continuousWindowTimer !== null) {
        clearTimeout(continuousWindowTimer);
        continuousWindowTimer = null;
      }
      if (targetScrollSyncFrame !== null) {
        doc.defaultView?.cancelAnimationFrame(targetScrollSyncFrame);
        targetScrollSyncFrame = null;
      }
      for (const slot of continuousSlots) {
        unmountContinuousSlot(slot);
      }
      continuousSlots.length = 0;
      for (const dispose of disposers) {
        dispose();
      }
      disposers.length = 0;
      container.replaceChildren();
      logger.debug(MODULE, `workspace view for ${attachmentID} destroyed`);
    },
    ensureLoaded,
    goToPage,
    currentPageIndex(): number {
      return pageIndex;
    },
    currentScrollPosition(): WorkspaceScrollPosition {
      if (continuousMode && continuousSlots.length > 0) {
        return readContinuousScrollPosition();
      }
      return readScrollPosition(elements.targetBody);
    },
    setPageNavigationVisible,
    setScrollPosition(position: WorkspaceScrollPosition): void {
      if (!destroyed) {
        setTranslatedScrollPosition(position);
      }
    },
    setScrollRatio(ratio: number): void {
      if (!destroyed) {
        setTranslatedScrollPosition({
          verticalRatio: ratio,
          horizontalRatio: 0,
        });
      }
    },
    zoomBy(factor: number): void {
      if (!destroyed) {
        setZoom("target", factor);
      }
    },
    setReaderTheme(next: ReaderThemePalette): void {
      if (
        destroyed ||
        (next.background === readerTheme.background &&
          next.foreground === readerTheme.foreground &&
          next.invertImages === readerTheme.invertImages)
      ) {
        return;
      }
      readerTheme = { ...next };
      colorScheme = colorSchemeForTheme(readerTheme);
      applyReaderTheme(doc, readerTheme);
      if (continuousMode && continuousSlots.length > 0) {
        for (const slot of continuousSlots) {
          slot.host.style.background = readerTheme.background;
          if (slot.mounted) {
            scheduleContinuousSlotRepaint(slot.index);
          }
        }
      } else {
        scheduleTranslatedPageRender();
      }
    },
    setCrossHighlight,
  };
}

function buildSkeleton(
  container: Element,
  doc: Document,
  attachmentID: number,
): ViewElements {
  const root = createHtmlElement(doc, "div", { className: "dsat-workspace" });
  applyLayout(root, {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: "0",
  });

  const toolbar = createHtmlElement(doc, "div", {
    className: "dsat-ws-toolbar",
  });
  applyLayout(toolbar, {
    display: "flex",
    flex: "0 0 auto",
    flexWrap: "nowrap",
    alignItems: "center",
    gap: "3px",
    padding: "4px 6px",
    overflowX: "hidden",
  });
  const prevButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-nav",
    text: "<",
    attrs: {
      title: getString("workspace-prev"),
      "aria-label": getString("workspace-prev"),
    },
  });
  const nextButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-nav",
    text: ">",
    attrs: {
      title: getString("workspace-next"),
      "aria-label": getString("workspace-next"),
    },
  });
  const pageInput = createHtmlElement(doc, "input", {
    className: "dsat-ws-page-input",
    attrs: { type: "number", min: "1", value: "1" },
  });
  const pageLabel = createHtmlElement(doc, "span", {
    className: "dsat-ws-status",
  });
  const translateButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-translate dsat-ws-icon-button",
  });
  const retryButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-retry",
    text: getString("workspace-retry-failed"),
  });
  retryButton.hidden = true;
  const editButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-edit dsat-ws-icon-button",
  });
  const translationOnlyButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-translation-only dsat-ws-icon-button",
  });
  const progressLabel = createHtmlElement(doc, "span", {
    className: "dsat-ws-progress",
  });
  progressLabel.hidden = true;
  const autoTranslateButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-auto-translate dsat-ws-icon-button",
  });
  const autoTranslateEnabled = getTranslationSettings().autoTranslatePage;
  setWorkspaceIcon(
    autoTranslateButton,
    autoTranslateEnabled ? "auto-active" : "auto",
    getString("workspace-auto-translate-tooltip"),
    autoTranslateEnabled,
  );
  const syncLabel = createHtmlElement(doc, "label", {
    className: "dsat-ws-sync",
  });
  const syncToggle = createHtmlElement(doc, "input", {
    className: "dsat-ws-sync-input",
    attrs: { type: "checkbox" },
  });
  syncToggle.checked = true;
  syncLabel.append(
    syncToggle,
    createHtmlElement(doc, "span", {
      text: getString("workspace-sync-scroll"),
    }),
  );
  const fitPageButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-fit dsat-ws-icon-button",
  });
  const syncZoomButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-sync-zoom dsat-ws-icon-button",
  });
  setWorkspaceIcon(
    translateButton,
    "translate",
    getString("workspace-translate-page-tooltip"),
  );
  setWorkspaceIcon(
    editButton,
    "edit",
    getString("workspace-edit-tooltip"),
    false,
  );
  setWorkspaceIcon(
    translationOnlyButton,
    "only",
    getString("workspace-only-translation-tooltip"),
    false,
  );
  setWorkspaceIcon(
    fitPageButton,
    "fit",
    getString("workspace-fit-page-tooltip"),
  );
  setWorkspaceIcon(
    syncZoomButton,
    "zoom-sync",
    getString("workspace-sync-zoom-tooltip"),
    false,
  );
  const status = createHtmlElement(doc, "span", {
    className: "dsat-ws-status dsat-ws-status-right",
  });
  status.hidden = true;
  const spacer = createHtmlElement(doc, "span", {
    className: "dsat-ws-spacer",
  });
  applyLayout(spacer, {
    flex: "1 1 auto",
    minWidth: "4px",
  });
  // Background work is visible and interruptible: a prefetch is a courtesy, not
  // something the reader should have to guess about or wait for.
  const queueLabel = createHtmlElement(doc, "span", {
    className: "dsat-ws-queue",
  });
  queueLabel.hidden = true;
  const toastStack = createHtmlElement(doc, "div", {
    className: "dsat-ws-toast-stack",
  });
  const cancelBackgroundButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-cancel-background",
    text: getString("workspace-cancel-background"),
  });
  cancelBackgroundButton.hidden = true;

  /**
   * The source picker, inside the workspace.
   *
   * Zotero's own item pane belongs to the library and reader tabs; a plugin tab
   * has no sidebar of its own (see docs/verification/phase-4.md), so the few
   * controls a reader needs while translating live in this toolbar. Testing the
   * sources stays in the item pane and the preferences - a probe result is not
   * something to re-read mid-page.
   */
  const sourceSelect = createHtmlElement(doc, "select", {
    className: "dsat-ws-source",
  });
  const exportButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-settings dsat-ws-export",
    attrs: {
      type: "button",
      title: getString("workspace-export-pdf-tooltip"),
      "aria-label": getString("workspace-export-pdf-tooltip"),
    },
  });
  setWorkspaceIcon(
    exportButton,
    "export",
    getString("workspace-export-pdf-tooltip"),
  );
  const showExportToast = (
    text: string,
    kind: "info" | "error" = "info",
  ): void => {
    status.textContent = text;
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    let el = toastStack.querySelector<HTMLElement>(
      '[data-dsat-toast="export"]',
    );
    if (!el) {
      el = createHtmlElement(doc, "div", {
        className: "dsat-ws-toast dsat-ws-toast-visible",
        attrs: { "data-dsat-toast": "export" },
      });
      toastStack.append(el);
    }
    el.textContent = trimmed;
    el.classList.toggle("dsat-ws-toast-error", kind === "error");
    const prevTimer = Number(el.dataset.timerId ?? "0");
    if (prevTimer) {
      clearTimeout(prevTimer);
    }
    const timer = setTimeout(
      () => {
        el?.classList.remove("dsat-ws-toast-visible");
        setTimeout(() => el?.remove(), 240);
      },
      kind === "error" ? 5000 : 3200,
    );
    el.dataset.timerId = String(timer);
  };
  exportButton.addEventListener("click", () => {
    const currentDoc = getDocument(attachmentID);
    const win = Zotero.getMainWindow() ?? doc.defaultView;
    if (!currentDoc || !win) {
      showExportToast("请先等待文档加载完成后再导出 PDF。", "error");
      return;
    }
    const p = Services.prompt;
    const flags =
      (p.BUTTON_POS_0 ?? 1) * (p.BUTTON_TITLE_IS_STRING ?? 127) +
      (p.BUTTON_POS_1 ?? 256) * (p.BUTTON_TITLE_CANCEL ?? 2) +
      (p.BUTTON_POS_2 ?? 65536) * (p.BUTTON_TITLE_IS_STRING ?? 127);
    const choice = p.confirmEx(
      win as unknown as Parameters<typeof p.confirmEx>[0],
      "导出原生矢量 PDF",
      "请选择导出模式（将保留原 PDF 公式与图表为原生矢量）：",
      flags,
      "纯中文矢量版",
      "",
      "双语对照矢量版",
      "",
      { value: false },
    );
    if (choice === 1) {
      return;
    }
    const mode = choice === 2 ? "dual" : "mono";
    exportButton.disabled = true;
    showExportToast("正在导出原生矢量 PDF…");
    void exportDocumentToPdfFile(
      win,
      attachmentID,
      currentDoc,
      mode,
      (done, total) => {
        showExportToast(`正在导出矢量 PDF（${done}/${total} 页）…`);
      },
    )
      .then((saved) => {
        if (!saved) {
          status.textContent = "";
          return;
        }
        const kb = Math.round(saved.result.bytes.length / 1024);
        showExportToast(
          `导出完成（${saved.result.exportedPages} 页，${kb} KB）`,
        );
      })
      .catch((error: unknown) => {
        const msg = error instanceof Error ? error.message : String(error);
        logger.error(MODULE, "export vector PDF failed", error);
        showExportToast(`导出失败：${msg}`, "error");
      })
      .finally(() => {
        exportButton.disabled = false;
      });
  });

  const prefsButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-settings dsat-ws-prefs",
    attrs: {
      type: "button",
      title: getString("workspace-open-preferences-tooltip"),
      "aria-label": getString("workspace-open-preferences-tooltip"),
    },
  });
  setWorkspaceIcon(
    prefsButton,
    "settings",
    getString("workspace-open-preferences-tooltip"),
  );
  prefsButton.addEventListener("click", () => {
    openPluginPreferences(doc);
  });

  const settingsButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-settings",
    attrs: {
      type: "button",
      title: getString("sidebar-toggle-tooltip"),
      "aria-label": getString("sidebar-toggle-tooltip"),
    },
  });
  setWorkspaceIcon(settingsButton, "log", getString("sidebar-toggle-tooltip"));
  settingsButton.addEventListener("click", () => {
    void showZoteroSidebar(doc).then((shown) => {
      if (!shown) {
        showLogDialog(attachmentID);
      }
    });
  });

  toolbar.append(
    prevButton,
    pageInput,
    pageLabel,
    nextButton,
    translateButton,
    retryButton,
    editButton,
    translationOnlyButton,
    progressLabel,
    autoTranslateButton,
    syncLabel,
    fitPageButton,
    syncZoomButton,
    sourceSelect,
    cancelBackgroundButton,
    queueLabel,
    status,
    spacer,
    exportButton,
    prefsButton,
    settingsButton,
  );

  const panes = createHtmlElement(doc, "div", { className: "dsat-ws-panes" });
  applyLayout(panes, { display: "flex", flex: "1 1 auto", minHeight: "0" });
  const sourceBody = createHtmlElement(doc, "div", {
    className: "dsat-ws-pane-body dsat-ws-pane-body-pdf",
  });
  const targetBody = createHtmlElement(doc, "div", {
    className: "dsat-ws-pane-body",
  });
  for (const body of [sourceBody, targetBody]) {
    applyLayout(body, {
      flex: "1 1 auto",
      minHeight: "0",
      overflow: "auto",
      padding: "10px 12px",
      outline: "none",
    });
    body.tabIndex = 0;
  }
  /**
   * The original page is a canvas with two transparent layers over it: the
   * selectable text and the library's annotations. All three share one
   * positioning context so a CSS pixel means the same thing in each of them.
   */
  const sourcePage = createHtmlElement(doc, "div", {
    className: "dsat-ws-page",
  });
  applyLayout(sourcePage, {
    position: "relative",
    margin: "0 auto",
    background: "#ffffff",
    lineHeight: "0",
    willChange: "transform",
  });
  const sourceCanvas = createHtmlElement(doc, "canvas", {
    className: "dsat-ws-page-canvas",
  });
  applyLayout(sourceCanvas, {
    display: "block",
  });
  const sourceAnnotationLayer = createHtmlElement(doc, "div", {
    className: "dsat-ws-annotation-layer",
  });
  applyLayout(sourceAnnotationLayer, {
    position: "absolute",
    inset: "0",
    overflow: "hidden",
    pointerEvents: "none",
  });
  const sourceTextLayer = createHtmlElement(doc, "div", {
    className: "dsat-ws-text-layer",
  });
  applyLayout(sourceTextLayer, {
    position: "absolute",
    inset: "0",
    overflow: "hidden",
    lineHeight: "1",
  });
  sourceTextLayer.style.userSelect = "text";
  const annotateToolbar = createHtmlElement(doc, "div", {
    className: "dsat-ws-annotate-toolbar",
  });
  applyLayout(annotateToolbar, {
    position: "absolute",
    display: "none",
    alignItems: "center",
    gap: "4px",
    zIndex: "5",
  });
  const annotateHighlightButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-annotate",
    text: getString("workspace-annotate-highlight"),
  });
  const annotateNoteButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-annotate",
    text: getString("workspace-annotate-note"),
  });
  const noteInput = createHtmlElement(doc, "input", {
    className: "dsat-ws-note-input",
  });
  noteInput.type = "text";
  noteInput.placeholder = getString("workspace-annotate-note-placeholder");
  applyLayout(noteInput, { display: "none" });
  const noteSaveButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-annotate",
    text: getString("workspace-annotate-save"),
  });
  applyLayout(noteSaveButton, { display: "none" });
  annotateToolbar.append(
    annotateHighlightButton,
    annotateNoteButton,
    noteInput,
    noteSaveButton,
  );
  sourcePage.append(
    sourceCanvas,
    sourceAnnotationLayer,
    sourceTextLayer,
    annotateToolbar,
  );
  sourceBody.append(sourcePage);
  // The translated page is drawn onto its own canvas so the two pages can be
  // compared at the same scale.
  const targetCanvas = createHtmlElement(doc, "canvas", {
    className: "dsat-ws-page-canvas dsat-ws-translated-canvas",
  });
  applyLayout(targetCanvas, {
    display: "block",
    margin: "0 auto",
    background: "#ffffff",
  });
  const targetRichLayer = createHtmlElement(doc, "div", {
    className: "dsat-ws-rich-layer",
  });
  applyLayout(targetRichLayer, {
    position: "absolute",
    inset: "0",
    zIndex: "2",
    contain: "layout style",
  });
  /**
   * The translated page is wrapped so the edit overlay has a positioning context
   * that is exactly the canvas: the wrapper shrinks to the canvas (`fit-content`)
   * and centres itself, so a CSS pixel in a block rectangle is a CSS pixel on the
   * canvas.
   */
  const targetPage = createHtmlElement(doc, "div", {
    className: "dsat-ws-translated-page",
  });
  applyLayout(targetPage, {
    position: "relative",
    width: "fit-content",
    margin: "0 auto",
    lineHeight: "0",
    willChange: "transform",
  });
  const targetTextLayer = createHtmlElement(doc, "div", {
    className: "dsat-ws-target-text-layer",
  });
  applyLayout(targetTextLayer, {
    position: "absolute",
    inset: "0",
    overflow: "hidden",
    lineHeight: "1",
    pointerEvents: "none",
    zIndex: "2",
  });
  const targetMathLayer = createHtmlElement(doc, "div", {
    className: "dsat-ws-math-layer",
  });
  applyLayout(targetMathLayer, {
    position: "absolute",
    inset: "0",
    overflow: "hidden",
    pointerEvents: "none",
  });
  const targetEditLayer = createHtmlElement(doc, "div", {
    className: "dsat-ws-edit-layer",
  });
  applyLayout(targetEditLayer, {
    position: "absolute",
    inset: "0",
    overflow: "hidden",
    display: "none",
    zIndex: "5",
  });
  targetPage.append(
    targetCanvas,
    targetRichLayer,
    targetMathLayer,
    targetTextLayer,
    targetEditLayer,
  );
  targetBody.append(targetPage);

  const sourcePane = buildPane(doc, "source", sourceBody);
  const targetPane = buildPane(doc, "target", targetBody);
  panes.append(sourcePane, targetPane);

  root.append(toolbar, panes, toastStack);
  container.append(root);

  return {
    root,
    toolbar,
    pageLabel,
    pageInput,
    prevButton,
    nextButton,
    autoTranslateButton,
    translationOnlyButton,
    syncLabel,
    syncToggle,
    fitPageButton,
    syncZoomButton,
    translateButton,
    retryButton,
    editButton,
    progressLabel,
    queueLabel,
    cancelBackgroundButton,
    sourceSelect,
    status,
    toastStack,
    sourceBody,
    sourcePane,
    sourcePage,
    sourceCanvas,
    sourceTextLayer,
    sourceAnnotationLayer,
    annotateToolbar,
    annotateHighlightButton,
    annotateNoteButton,
    noteInput,
    noteSaveButton,
    targetBody,
    targetPane,
    targetCanvas,
    targetRichLayer,
    targetPage,
    targetTextLayer,
    targetMathLayer,
    targetEditLayer,
  };
}

const MATHML_NS = "http://www.w3.org/1998/Math/MathML";
const MATHML_ELEMENTS = new Set([
  "math",
  "mrow",
  "mi",
  "mo",
  "mn",
  "mtext",
  "msup",
  "msub",
  "msubsup",
  "mmultiscripts",
  "mprescripts",
  "none",
  "mfrac",
  "msqrt",
  "mroot",
  "munder",
  "mover",
  "munderover",
  "mtable",
  "mtr",
  "mtd",
  "mstyle",
  "semantics",
  "annotation",
]);
const MATHML_ATTRIBUTES = new Set([
  "display",
  "displaystyle",
  "scriptlevel",
  "mathvariant",
  "stretchy",
  "fence",
  "separator",
  "lspace",
  "rspace",
  "columnalign",
  "rowalign",
  "columnspan",
  "rowspan",
  "linethickness",
  "accent",
  "accentunder",
  "maxsize",
  "minsize",
  "movablelimits",
  "largeop",
  "symmetric",
  "form",
  "notation",
  "encoding",
]);

function renderMathLayer(
  doc: Document,
  layer: HTMLElement,
  items: readonly TranslatedMathItem[],
): void {
  layer.replaceChildren();
  for (const item of items) {
    const math = sanitizeMathML(doc, item.mathml);
    if (!math) {
      continue;
    }
    const wrapper = createHtmlElement(doc, "span", {
      className: "dsat-ws-math",
    });
    wrapper.style.position = "absolute";
    wrapper.style.left = `${item.left}px`;
    wrapper.style.top = `${item.top}px`;
    wrapper.style.width = `${item.width}px`;
    wrapper.style.height = `${item.height}px`;
    wrapper.style.display = "flex";
    wrapper.style.alignItems = "center";
    wrapper.style.overflow = "hidden";
    wrapper.style.background = "#ffffff";
    wrapper.style.pointerEvents = "none";
    wrapper.style.transformOrigin = "left top";
    wrapper.style.fontSize = `${item.fontSize}px`;
    wrapper.append(math);
    layer.append(wrapper);
    const naturalWidth = wrapper.scrollWidth;
    const naturalHeight = wrapper.scrollHeight;
    if (naturalWidth > item.width || naturalHeight > item.height) {
      const scale = Math.min(
        1,
        item.width / Math.max(1, naturalWidth),
        item.height / Math.max(1, naturalHeight),
      );
      wrapper.style.transform = `scale(${scale})`;
      wrapper.style.transformOrigin = "left center";
    }
  }
}

/**
 * Formula-aware translations are complete rich-text paragraphs, not canvas
 * strings. They are laid out by the browser with KaTeX handling inline math,
 * then block positions advance by measured height so following paragraphs do
 * not paint over them.
 */
export function renderRichTranslationLayer(
  doc: Document,
  layer: HTMLElement,
  page: PageRecord,
  hiddenSegments: ReadonlySet<string>,
  scale: number,
  readerTheme: ReaderThemePalette = {
    background: "#FFFFFF",
    foreground: "#000000",
  },
  sourceCanvas: HTMLCanvasElement | null = null,
  sourceRevision = 0,
): number {
  layer.replaceChildren();
  const placed: PlacedBlockBox[] = [];
  const fixedRegions = collectFixedLayoutRegions(page, hiddenSegments);
  let maxBottom = 0;
  for (const segment of page.segments) {
    const richText = segment.renderText;
    if (
      !segment.richTextMode ||
      !richText ||
      !hasVisibleTranslation(segment, hiddenSegments)
    ) {
      continue;
    }
    const block = createHtmlElement(doc, "div", {
      className: "dsat-ws-rich-block",
      attrs: { "data-segment-id": segment.segmentID },
    });
    const left = segment.rect.x * scale;
    const width = Math.max(24, segment.rect.width * scale);
    const right = left + width;
    const sourceTop = segment.rect.y * scale;
    const sourceBottom = sourceTop + segment.rect.height * scale;
    const proposedTop = proposeBlockTop(left, right, sourceTop, placed);
    const followingFixedTop = nextFixedTop(segment, fixedRegions, scale);
    const blockBackground = sampleBlockBackground(
      sourceCanvas,
      page,
      segment.rect,
      readerTheme,
      sourceRevision,
    );
    const inkColor = sampleBlockForeground(
      sourceCanvas,
      page,
      segment.rect,
      readerTheme,
      sourceRevision,
    );
    const leadInEnd =
      segment.leadInBold && !segment.bold ? findLeadInBoundary(richText) : 0;
    const hasInlineMath = /\$|\\\(|\\\[/.test(richText);
    const isMultiLineBody =
      !segment.bold &&
      width >= 140 &&
      segment.rect.height >= segment.fontSize * 2.1;
    const useJustify = isMultiLineBody && !hasInlineMath && leadInEnd === 0;
    applyLayout(block, {
      position: "absolute",
      left: `${left}px`,
      top: `${proposedTop}px`,
      width: `${width}px`,
      padding: "0px 1px",
      boxSizing: "border-box",
      background: blockBackground,
      color: inkColor,
      fontFamily:
        '"PingFang SC", "Noto Sans CJK SC", "Source Han Sans SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif',
      fontSize: `${Math.max(6, segment.fontSize * scale)}px`,
      fontWeight: segment.bold ? "700" : "400",
      lineHeight: "1.48",
      textAlign: useJustify ? "justify" : "left",
      overflowWrap: "break-word",
      wordBreak: "normal",
      whiteSpace: "normal",
      textIndent: `${Math.max(0, segment.indent * scale)}px`,
      textRendering: "optimizeLegibility",
      pointerEvents: "auto",
      userSelect: "text",
      cursor: "text",
    });
    block.style.setProperty("-webkit-font-smoothing", "antialiased");
    if (useJustify) {
      block.style.setProperty("text-justify", "inter-ideograph");
    }
    if (leadInEnd > 0) {
      const strong = createHtmlElement(doc, "strong", {
        className: "dsat-ws-leadin",
      });
      strong.style.fontWeight = "700";
      strong.style.marginRight = "0.28em";
      appendRichText(
        doc,
        strong,
        richText.slice(0, leadInEnd).trimEnd(),
        segment.attachmentID,
      );
      block.append(strong);
      appendRichText(
        doc,
        block,
        richText.slice(leadInEnd).trimStart(),
        segment.attachmentID,
      );
    } else {
      appendRichText(doc, block, richText, segment.attachmentID);
    }
    layer.append(block);
    fitRichBlock(
      block,
      segment,
      scale,
      followingFixedTop === null
        ? undefined
        : Math.max(6, followingFixedTop - proposedTop - 1.5),
    );
    const height = block.getBoundingClientRect().height;
    const top = finalizeBlockTop(
      proposedTop,
      height,
      segment,
      fixedRegions,
      placed,
      scale,
    );
    block.style.top = `${top}px`;
    const bottom = top + height;
    maxBottom = Math.max(maxBottom, bottom);
    placed.push({
      left,
      right,
      top,
      bottom,
      sourceTop,
      sourceBottom,
    });
  }
  return maxBottom;
}

/** Shrinks a rich paragraph only when it cannot fit its source rectangle. */
function fitRichBlock(
  block: HTMLElement,
  segment: SegmentRecord,
  scale: number,
  availableHeight?: number,
): void {
  const targetHeight = Math.max(8, segment.rect.height * scale);
  const baseFont = Math.max(6, segment.fontSize * scale);
  const oneLineHeight = baseFont * 1.48 + 2;
  const fitHeight =
    availableHeight === undefined
      ? Math.max(targetHeight, oneLineHeight)
      : Math.min(Math.max(targetHeight, oneLineHeight), availableHeight);
  const fitTolerance = availableHeight === undefined ? 1.02 : 1;

  let measuredHeight = block.getBoundingClientRect().height;
  // Keep line-height uniform across paragraphs on the same page (1.48–1.58)
  // rather than stretching sparse blocks to 1.72 or nudging font sizes unevenly.
  if (
    !segment.bold &&
    measuredHeight > oneLineHeight * 1.8 &&
    measuredHeight < fitHeight * 0.84 &&
    targetHeight >= baseFont * 4.5
  ) {
    const ratio = fitHeight / Math.max(1, measuredHeight);
    const expandedLeading = Math.min(
      1.58,
      Math.max(1.48, 1.48 * Math.min(ratio, 1.07)),
    );
    block.style.lineHeight = expandedLeading.toFixed(2);
    measuredHeight = block.getBoundingClientRect().height;
    if (measuredHeight > fitHeight * fitTolerance) {
      block.style.lineHeight = "1.48";
      measuredHeight = block.getBoundingClientRect().height;
    }
  }

  // Tighten line-height gently before shrinking font size so CJK prose and
  // inline KaTeX formulas keep breathing room without lines colliding.
  if (measuredHeight > fitHeight * fitTolerance) {
    block.style.lineHeight = "1.40";
    measuredHeight = block.getBoundingClientRect().height;
  }
  if (measuredHeight > fitHeight * fitTolerance) {
    block.style.lineHeight = "1.32";
    measuredHeight = block.getBoundingClientRect().height;
  }
  if (
    availableHeight !== undefined &&
    measuredHeight > fitHeight * fitTolerance
  ) {
    block.style.lineHeight = "1.22";
    measuredHeight = block.getBoundingClientRect().height;
  }
  if (
    availableHeight !== undefined &&
    targetHeight <= baseFont * 1.8 &&
    measuredHeight > fitHeight * fitTolerance
  ) {
    block.style.lineHeight = "1.10";
    measuredHeight = block.getBoundingClientRect().height;
  }

  let fontSize = baseFont;
  const minFontRatio =
    availableHeight !== undefined && targetHeight <= baseFont * 1.8
      ? 0.72
      : availableHeight !== undefined
        ? 0.78
        : 0.86;
  for (let attempt = 0; attempt < 12; attempt++) {
    if (measuredHeight <= fitHeight * fitTolerance) {
      break;
    }
    const next = Math.max(baseFont * minFontRatio, fontSize * 0.93);
    if (next >= fontSize) {
      break;
    }
    fontSize = next;
    block.style.fontSize = `${fontSize}px`;
    measuredHeight = block.getBoundingClientRect().height;
  }
}

const KATEX_MACROS: Record<string, string> = {
  "\\bm": "\\boldsymbol{#1}",
  "\\R": "\\mathbb{R}",
  "\\N": "\\mathbb{N}",
  "\\Z": "\\mathbb{Z}",
  "\\C": "\\mathbb{C}",
  "\\E": "\\mathbb{E}",
  "\\argmax": "\\operatorname*{arg\\,max}",
  "\\argmin": "\\operatorname*{arg\\,min}",
  "\\dd": "\\mathrm{d}",
};

const UNICODE_TO_KATEX: ReadonlyArray<[RegExp, string]> = [
  [/\u2212/g, "-"],
  [/\u00d7/g, "\\times "],
  [/\u00f7/g, "\\div "],
  [/\u00b1/g, "\\pm "],
  [/\u00b7/g, "\\cdot "],
  [/\u2264/g, "\\le "],
  [/\u2265/g, "\\ge "],
  [/\u2260/g, "\\ne "],
  [/\u2248/g, "\\approx "],
  [/\u2261/g, "\\equiv "],
  [/\u2208/g, "\\in "],
  [/\u2209/g, "\\notin "],
  [/\u221e/g, "\\infty "],
  [/\u2211/g, "\\sum "],
  [/\u220f/g, "\\prod "],
  [/\u222b/g, "\\int "],
  [/\u221a/g, "\\sqrt "],
  [/\u2202/g, "\\partial "],
  [/\u2207/g, "\\nabla "],
  [/\u2192/g, "\\to "],
  [/\u2190/g, "\\leftarrow "],
  [/\u2194/g, "\\leftrightarrow "],
  [/\u21d2/g, "\\Rightarrow "],
  [/\u2200/g, "\\forall "],
  [/\u2203/g, "\\exists "],
  [/\u222a/g, "\\cup "],
  [/\u2229/g, "\\cap "],
  [/\u2282/g, "\\subset "],
  [/\u2286/g, "\\subseteq "],
  [/\u211d/g, "\\mathbb{R}"],
  [/\u2115/g, "\\mathbb{N}"],
  [/\u2124/g, "\\mathbb{Z}"],
  [/\u2102/g, "\\mathbb{C}"],
  [/\u2113/g, "\\ell "],
  [/\u03b1/g, "\\alpha "],
  [/\u03b2/g, "\\beta "],
  [/\u03b3/g, "\\gamma "],
  [/\u03b4/g, "\\delta "],
  [/\u03b5/g, "\\varepsilon "],
  [/\u03b6/g, "\\zeta "],
  [/\u03b7/g, "\\eta "],
  [/\u03b8/g, "\\theta "],
  [/\u03b9/g, "\\iota "],
  [/\u03ba/g, "\\kappa "],
  [/\u03bb/g, "\\lambda "],
  [/\u03bc/g, "\\mu "],
  [/\u03bd/g, "\\nu "],
  [/\u03be/g, "\\xi "],
  [/\u03c0/g, "\\pi "],
  [/\u03c1/g, "\\rho "],
  [/\u03c3/g, "\\sigma "],
  [/\u03c4/g, "\\tau "],
  [/\u03c5/g, "\\upsilon "],
  [/\u03c6/g, "\\phi "],
  [/\u03c7/g, "\\chi "],
  [/\u03c8/g, "\\psi "],
  [/\u03c9/g, "\\omega "],
  [/\u0393/g, "\\Gamma "],
  [/\u0394/g, "\\Delta "],
  [/\u0398/g, "\\Theta "],
  [/\u039b/g, "\\Lambda "],
  [/\u039e/g, "\\Xi "],
  [/\u03a0/g, "\\Pi "],
  [/\u03a3/g, "\\Sigma "],
  [/\u03a6/g, "\\Phi "],
  [/\u03a8/g, "\\Psi "],
  [/\u03a9/g, "\\Omega "],
];

const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/;

function normalizeFormulaForKatex(rawFormula: string): string {
  let formula = /\\\\[A-Za-z]/.test(rawFormula)
    ? rawFormula.replace(/\\\\/g, "\\")
    : rawFormula;
  for (const [pattern, replacement] of UNICODE_TO_KATEX) {
    formula = formula.replace(pattern, replacement);
  }
  return formula.trim();
}

function renderKatexFormula(formula: string, display: boolean): string | null {
  const baseOptions = {
    displayMode: display,
    strict: "ignore" as const,
    trust: false,
    output: "htmlAndMathml" as const,
    macros: { ...KATEX_MACROS },
  };
  try {
    return katex.renderToString(formula, {
      ...baseOptions,
      throwOnError: true,
    });
  } catch {
    // Repair common LLM delimiter slips (unmatched \left/\right) and retry.
    const repaired = formula
      .replace(/\\left(?![([|.{}\\])/g, "")
      .replace(/\\right(?![)\]|.{}\\])/g, "");
    try {
      return katex.renderToString(repaired, {
        ...baseOptions,
        throwOnError: true,
      });
    } catch {
      return null;
    }
  }
}

/**
 * Renders mixed prose and inline/display KaTeX math into `root`.
 *
 * Preserves escaped currency `\$`, ignores non-math prose spans between stray
 * dollar signs, normalizes Unicode math symbols inside formulas, and falls back
 * to readable plain text instead of raw broken LaTeX on malformed expressions.
 */
export function appendRichText(
  doc: Document,
  root: HTMLElement,
  text: string,
  attachmentID: number,
): void {
  const ESCAPED_DOLLAR = "\uE000";
  const safeText = text.replace(/\\\$/g, ESCAPED_DOLLAR);
  const pattern =
    /(\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|\$(?!\s)[^$\n]+?(?<!\s)\$)/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(safeText))) {
    const token = match[0];
    const isSingleDollar =
      token.startsWith("$") && !token.startsWith("$$") && token.endsWith("$");
    const display =
      (token.startsWith("$$") && token.endsWith("$$")) ||
      (token.startsWith("\\[") && token.endsWith("\\]"));
    const rawFormula = display
      ? token.slice(2, -2)
      : token.slice(
          token.startsWith("\\(") ? 2 : 1,
          -(token.endsWith("\\)") ? 2 : 1),
        );

    // Guard against currency ranges ("$5 million and $10 million") or stray `$`
    // accidentally spanning CJK prose.
    if (
      isSingleDollar &&
      ((CJK_CHAR.test(rawFormula) &&
        !/\\(?:text|mathrm|operatorname)\{/.test(rawFormula)) ||
        (/^\d+(?:[.,]\d+)?\s+[A-Za-z]/.test(rawFormula) &&
          !/[=<>^_\\]/.test(rawFormula)))
    ) {
      continue;
    }

    if (match.index > cursor) {
      let beforeText = safeText
        .slice(cursor, match.index)
        .replaceAll(ESCAPED_DOLLAR, "$");
      if (!display) {
        if (cursor > 0) {
          beforeText = beforeText.replace(
            /^\s+([\u4e00-\u9fff，。、；：！？）)】》」』,.;:!?])/,
            "$1",
          );
        }
        beforeText = beforeText.replace(
          /([\u4e00-\u9fff，。、；：！？（(【《「『])\s+$/,
          "$1",
        );
      }
      if (beforeText) {
        appendTextWithCitations(doc, root, beforeText);
      }
    }

    const formula = normalizeFormulaForKatex(
      rawFormula.replaceAll(ESCAPED_DOLLAR, "\\$"),
    );
    const html = formula ? renderKatexFormula(formula, display) : null;
    if (html) {
      const wrapper = createHtmlElement(doc, "span", {
        className: "dsat-ws-katex",
      });
      wrapper.style.lineHeight = "1";
      wrapper.innerHTML = html;
      root.append(wrapper);
    } else {
      const fallback = stripLatexMarkup(
        rawFormula.replaceAll(ESCAPED_DOLLAR, "$"),
      );
      logger.warn(
        "workspace",
        `KaTeX formula render failed, using plain fallback: ${rawFormula.slice(0, 80)}`,
      );
      appendViewLog(
        "info",
        `公式已降级为纯文本显示：${fallback.slice(0, 60)}`,
        attachmentID,
      );
      root.append(doc.createTextNode(fallback));
    }
    cursor = match.index + token.length;
  }
  if (cursor < safeText.length) {
    let tailText = safeText.slice(cursor).replaceAll(ESCAPED_DOLLAR, "$");
    if (cursor > 0) {
      tailText = tailText.replace(
        /^\s+([\u4e00-\u9fff，。、；：！？）)】》」』,.;:!?])/,
        "$1",
      );
    }
    if (tailText) {
      appendTextWithCitations(doc, root, tailText);
    }
  }
}

/**
 * Renders plain prose while converting superscript citation markers (`[^42]`,
 * `[^12–16]`) into clean raised `<sup>` elements matching academic journals.
 */
function appendTextWithCitations(
  doc: Document,
  root: HTMLElement,
  text: string,
): void {
  const citeRe = /\[\^([\d,\-\u2013\u2014\s]+)\]/g;
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = citeRe.exec(text))) {
    if (m.index > pos) {
      root.append(doc.createTextNode(text.slice(pos, m.index)));
    }
    const sup = createHtmlElement(doc, "sup", {
      className: "dsat-ws-cite",
      text: m[1].trim(),
    });
    root.append(sup);
    pos = m.index + m[0].length;
  }
  if (pos < text.length) {
    root.append(doc.createTextNode(text.slice(pos)));
  }
}

function sanitizeMathML(doc: Document, source: string): Element | null {
  const Parser = doc.defaultView?.DOMParser;
  if (!Parser) {
    return null;
  }
  const parsed = new Parser().parseFromString(source, "application/xml");
  if (parsed.querySelector("parsererror")) {
    return null;
  }
  return copyMathNode(doc, parsed.documentElement);
}

function copyMathNode(doc: Document, source: Element): Element | null {
  const localName = source.localName.toLowerCase();
  if (!MATHML_ELEMENTS.has(localName)) {
    return null;
  }
  const result = doc.createElementNS(MATHML_NS, localName);
  for (const attribute of Array.from(source.attributes)) {
    if (MATHML_ATTRIBUTES.has(attribute.localName.toLowerCase())) {
      result.setAttribute(attribute.localName, attribute.value);
    }
  }
  for (const child of Array.from(source.childNodes)) {
    if (!child) {
      continue;
    }
    if (child.nodeType === 3) {
      result.append(doc.createTextNode(child.textContent ?? ""));
    } else if (child.nodeType === 1) {
      const copy = copyMathNode(doc, child as Element);
      if (copy) {
        result.append(copy);
      }
    }
  }
  return result;
}

function buildPane(
  doc: Document,
  kind: "source" | "target",
  body: HTMLElement,
): HTMLElement {
  const pane = createHtmlElement(doc, "div", {
    className: `dsat-ws-pane dsat-ws-pane-${kind}`,
  });
  applyLayout(pane, {
    display: "flex",
    flexDirection: "column",
    flex: "1 1 50%",
    minWidth: "0",
    minHeight: "0",
  });
  if (kind === "source") {
    applyLayout(pane, {
      borderRight: "1px solid var(--fill-quinary, #d7d7d7)",
    });
  }
  const header = createHtmlElement(doc, "div", {
    className: "dsat-ws-pane-header",
    text: getString(
      kind === "source" ? "workspace-pane-source" : "workspace-pane-target",
    ),
  });
  applyLayout(header, {
    flex: "0 0 auto",
    padding: "4px 12px",
    fontWeight: "600",
  });
  pane.append(header, body);
  return pane;
}
function mirrorScroll(from: HTMLElement, to: HTMLElement): void {
  const fromRange = Math.max(1, from.scrollHeight - from.clientHeight);
  const toRange = Math.max(0, to.scrollHeight - to.clientHeight);
  const ratio = from.scrollTop / fromRange;
  setScrollTop(to, ratio * toRange);
}

/**
 * Offsets written by the plugin, per pane.
 *
 * `scrollTop = x` fires a scroll event asynchronously and there is no way to mark
 * that write as ours on the event itself, so the value is remembered instead and
 * the event handler recognises its own echo. A WeakMap keeps this per workspace
 * without leaking a closed tab's elements.
 */
const programmaticScroll = new WeakMap<
  HTMLElement,
  { top: number; left: number; until: number }
>();

/** Scrolls a pane, recording the offset so the echo is not mistaken for input. */
function setScrollTop(element: HTMLElement, value: number): void {
  const max = Math.max(0, element.scrollHeight - element.clientHeight);
  const clamped = Math.min(Math.max(0, Math.round(value)), max);
  const until = Date.now() + 55;
  if (Math.abs(element.scrollTop - clamped) < 1) {
    // Nothing to do: writing the same offset again is what makes a pane quiver.
    programmaticScroll.set(element, {
      top: element.scrollTop,
      left: element.scrollLeft,
      until,
    });
    return;
  }
  programmaticScroll.set(element, {
    top: clamped,
    left: element.scrollLeft,
    until,
  });
  element.scrollTop = clamped;
}

function setScrollLeft(element: HTMLElement, value: number): void {
  const max = Math.max(0, element.scrollWidth - element.clientWidth);
  const clamped = Math.min(Math.max(0, Math.round(value)), max);
  const until = Date.now() + 55;
  if (Math.abs(element.scrollLeft - clamped) < 1) {
    programmaticScroll.set(element, {
      top: element.scrollTop,
      left: element.scrollLeft,
      until,
    });
    return;
  }
  programmaticScroll.set(element, {
    top: element.scrollTop,
    left: clamped,
    until,
  });
  element.scrollLeft = clamped;
}

function setScrollPosition(
  element: HTMLElement,
  position: WorkspaceScrollPosition,
): void {
  const topMax = Math.max(0, element.scrollHeight - element.clientHeight);
  const leftMax = Math.max(0, element.scrollWidth - element.clientWidth);
  const top = Math.min(
    topMax,
    Math.max(0, Math.round(position.verticalRatio * topMax)),
  );
  const left = Math.min(
    leftMax,
    Math.max(0, Math.round(position.horizontalRatio * leftMax)),
  );
  const until = Date.now() + 55;
  if (
    Math.abs(element.scrollTop - top) < 1 &&
    Math.abs(element.scrollLeft - left) < 1
  ) {
    programmaticScroll.set(element, {
      top: element.scrollTop,
      left: element.scrollLeft,
      until,
    });
    return;
  }
  programmaticScroll.set(element, { top, left, until });
  element.scrollTop = top;
  element.scrollLeft = left;
}

/** True when the pane's current offset is one this code wrote. */
function isOwnScroll(element: HTMLElement): boolean {
  const expected = programmaticScroll.get(element);
  if (!expected) {
    return false;
  }
  if (Date.now() <= expected.until) {
    return true;
  }
  return (
    Math.abs(element.scrollTop - expected.top) < 3 &&
    Math.abs(element.scrollLeft - expected.left) < 3
  );
}

/** Where the pane is scrolled, as a share of its scrollable height. */
function scrollRatio(element: HTMLElement): number {
  const range = element.scrollHeight - element.clientHeight;
  return range > 0 ? element.scrollTop / range : 0;
}

function horizontalScrollRatio(element: HTMLElement): number {
  const range = element.scrollWidth - element.clientWidth;
  return range > 0 ? element.scrollLeft / range : 0;
}

function readScrollPosition(element: HTMLElement): WorkspaceScrollPosition {
  return {
    verticalRatio: scrollRatio(element),
    horizontalRatio: horizontalScrollRatio(element),
  };
}

function restoreScrollPosition(
  element: HTMLElement,
  position: WorkspaceScrollPosition,
): void {
  const verticalRange = element.scrollHeight - element.clientHeight;
  const horizontalRange = element.scrollWidth - element.clientWidth;
  if (verticalRange > 0 || horizontalRange > 0) {
    setScrollPosition(element, position);
  }
}

/**
 * Puts a pane back where it was, as a share of its height.
 *
 * The translated canvas is redrawn on every progress update and grows or shrinks
 * as blocks move; without this the pane's offset stays a fixed pixel number
 * while the content moves under it, which looks like the page jumping while a
 * translation is running.
 */
function restoreScrollRatio(element: HTMLElement, ratio: number): void {
  const range = element.scrollHeight - element.clientHeight;
  if (range > 0) {
    setScrollTop(element, ratio * range);
  }
}

function defaultReaderTheme(doc: Document): ReaderThemePalette {
  const root = doc.documentElement as HTMLElement | null;
  const explicit = root?.dataset.colorScheme;
  const mainRoot = Zotero.getMainWindow()?.document.documentElement as
    | HTMLElement
    | null
    | undefined;
  const main = mainRoot?.dataset.colorScheme;
  const dark =
    explicit === "dark" ||
    main === "dark" ||
    doc.defaultView?.matchMedia("(prefers-color-scheme: dark)")?.matches ===
      true;
  return dark
    ? { background: "#2E3440", foreground: "#D8DEE9" }
    : { background: "#FFFFFF", foreground: "#000000" };
}

function colorSchemeForTheme(theme: ReaderThemePalette): "light" | "dark" {
  const background = parseHexColor(theme.background);
  const foreground = parseHexColor(theme.foreground);
  if (!background || !foreground) {
    return "light";
  }
  const luminance = ([r, g, b]: [number, number, number]): number =>
    0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance(background) < luminance(foreground) ? "dark" : "light";
}

function applyReaderTheme(doc: Document, theme: ReaderThemePalette): void {
  const root = doc.documentElement as HTMLElement | null;
  if (root) {
    root.dataset.colorScheme = colorSchemeForTheme(theme);
    root.style.setProperty("--reader-page-background", theme.background);
    root.style.setProperty("--reader-page-foreground", theme.foreground);
  }
}

function parseHexColor(value: string): [number, number, number] | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(value.trim());
  if (!match) {
    return null;
  }
  const numeric = Number.parseInt(match[1], 16);
  return [(numeric >> 16) & 255, (numeric >> 8) & 255, numeric & 255];
}

/** True when the item is an annotation child of the given attachment. */
function isAnnotationOf(itemID: number, attachmentID: number): boolean {
  const item = Zotero.Items.get(itemID);
  return !!item && item.isAnnotation() && item.parentID === attachmentID;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
