import { ExtractionError } from "../adapters/pdf-extractor";
import {
  annotationsSupported,
  createHighlight,
  createNote,
  flipRectsVertically,
  listAnnotations,
} from "../adapters/annotations";
import {
  getPageTextLayout,
  renderPageToCanvas,
  type RenderedPage,
} from "../adapters/pdf-renderer";
import { isProviderId, providerLabel } from "../adapters/provider-registry";
import { config } from "../../package.json";
import { ensureDocument, getDocument } from "../core/document-service";
import { logger } from "../core/logger";
import { getTranslationSettings } from "../core/settings";
import {
  cancelPrefetch,
  cancelPageTranslation,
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
import type { AttachmentDocument, PageRecord } from "../core/types";
import { createHtmlElement } from "../utils/dom";
import { getString } from "../utils/locale";
import {
  buildAnnotationOverlay,
  buildTextLayer,
  selectedText,
  selectionAnchor,
  selectionRects,
} from "./text-layer";
import { renderTranslatedPage } from "./translated-page";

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

export interface WorkspaceView {
  readonly attachmentID: number;
  destroy(): void;
  goToPage(pageIndex: number): void;
}

interface ViewElements {
  root: HTMLElement;
  toolbar: HTMLElement;
  pageLabel: HTMLElement;
  pageInput: HTMLInputElement;
  prevButton: HTMLButtonElement;
  nextButton: HTMLButtonElement;
  syncToggle: HTMLInputElement;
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
  /** Current page's translation progress, e.g. "3/12 segments translated". */
  progressLabel: HTMLElement;
  /** One-line queue status next to the toolbar. */
  queueLabel: HTMLElement;
  cancelBackgroundButton: HTMLButtonElement;
  /** Translation source, so the controls are reachable inside the workspace. */
  sourceSelect: HTMLSelectElement;
  status: HTMLElement;
  /** Scroll container holding the rendered PDF page. */
  sourceBody: HTMLElement;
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
  targetCanvas: HTMLCanvasElement;
}

export function createWorkspaceView(
  container: Element,
  attachmentID: number,
  doc: Document,
): WorkspaceView {
  // `tab-content` provides no layout of its own, so make it fill the deck.
  const styled = container as HTMLElement;
  applyLayout(styled, {
    display: "block",
    flex: "1",
    minHeight: "0",
    overflow: "hidden",
  });
  container.replaceChildren();

  const elements = buildSkeleton(container, doc);
  const disposers: Array<() => void> = [];

  let document_: AttachmentDocument | null = getDocument(attachmentID);
  let pageIndex = 0;
  let syncScroll = false;
  let destroyed = false;
  // Renders are serialised: only one pdf.js render may be in flight, and only
  // the most recently requested page is drawn, so fast page flipping cannot
  // end with an older page on screen.
  let renderChain: Promise<void> = Promise.resolve();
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

  function setStatus(text: string, kind: "info" | "error" = "info"): void {
    elements.status.textContent = text;
    elements.status.classList.toggle("dsat-ws-status-error", kind === "error");
  }

  function updateToolbar(): void {
    const total = document_?.pageCount ?? 0;
    elements.pageInput.value = String(toPhysicalPageNumber(pageIndex));
    elements.pageInput.max = String(Math.max(total, 1));
    elements.pageInput.disabled = total === 0;
    elements.pageLabel.textContent = getString("workspace-page-of", {
      args: { total },
    });
    elements.prevButton.disabled = pageIndex <= 0;
    elements.nextButton.disabled = total === 0 || pageIndex >= total - 1;
  }

  function renderPage(): void {
    updateToolbar();
    // The left pane renders the real PDF page and does not need the extracted
    // text, so it is driven independently of the extraction pipeline.
    requestPdfRender(pageIndex);

    const page = document_?.pages[pageIndex];
    if (!page) {
      elements.targetBody.replaceChildren(elements.targetCanvas);
      return;
    }
    // A new page starts at its top; marked as a programmatic write so the sync
    // handler does not treat it as the reader scrolling.
    setScrollTop(elements.targetBody, 0);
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
   * Requirement 6.1: entering a page uses the cache if it can, and otherwise puts
   * the page at the head of the queue; while it is being translated the pages
   * around it are pre-translated at the lowest priority (requirement 6.2, radius
   * configurable, default two each way). Everything goes through the global queue,
   * so a prefetch never delays the page the reader is looking at.
   */
  function scheduleBackgroundTranslation(): void {
    const page = document_?.pages[pageIndex];
    if (!page) {
      return;
    }
    const settings = getTranslationSettings();
    if (settings.autoTranslatePage && page.status !== "done") {
      void enqueuePageTranslation(attachmentID, pageIndex, {
        priority: "current",
      }).catch((error: unknown) => {
        logger.debug(
          MODULE,
          `automatic translation of page ${pageIndex + 1} did not run: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    }
    if (settings.prefetchEnabled && settings.prefetchRadius > 0) {
      /**
       * Drop the previous page's prefetches first (requirement 6.2: switching
       * pages re-prioritises the work). Without this, flipping through a paper
       * queues every page it passed and the queue becomes a backlog of work the
       * reader has already moved past.
       */
      cancelPrefetch(attachmentID);
      prefetchAround(attachmentID, pageIndex, settings.prefetchRadius);
    }
    updateQueueStatus();
  }

  /** One line under the toolbar: what the background is doing right now. */
  function updateQueueStatus(): void {
    const snapshot = queueSnapshot();
    const background = snapshot.byPriority.prefetch;
    const waiting = snapshot.pending - background;
    if (!snapshot.pending && !snapshot.running) {
      elements.queueLabel.textContent = "";
      elements.cancelBackgroundButton.hidden = true;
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
    elements.queueLabel.textContent = parts.join(" · ");
    elements.cancelBackgroundButton.hidden = background === 0;
  }

  function updateTranslateButton(): void {
    const translating = isTranslating(attachmentID, pageIndex);
    elements.translateButton.textContent = translating
      ? getString("workspace-cancel")
      : getString("workspace-translate-page");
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
    if (isTranslating(attachmentID, pageIndex)) {
      cancelPageTranslation(attachmentID, pageIndex);
      return;
    }
    const page = document_?.pages[pageIndex];
    if (!page) {
      return;
    }
    /** Callbacks must not touch the toolbar once the reader moved on. */
    const requestedPage = pageIndex;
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
    if (!elements.targetBody.contains(elements.targetCanvas)) {
      elements.targetBody.replaceChildren(elements.targetCanvas);
    }
    const scale =
      lastRendered?.pageIndex === pageIndex ? lastRendered.scale : 0;
    if (!scale) {
      // Nothing to align to yet; the original page has not been rendered.
      return;
    }
    const targetScrollRatio = scrollRatio(elements.targetBody);
    const result = renderTranslatedPage({
      page,
      sourceCanvas: elements.sourceCanvas,
      canvas: elements.targetCanvas,
      scale,
      devicePixelRatio: Zotero.getMainWindow()?.devicePixelRatio ?? 1,
    });
    /**
     * The canvas changed height with this render (translations stretch or push
     * blocks), so the pane's pixel offset now points somewhere else. Keep the
     * reader where they were.
     */
    restoreScrollRatio(elements.targetBody, targetScrollRatio);
    logger.debug(
      MODULE,
      `translated page ${pageIndex + 1}: translated=${result.translatedBlocks} ` +
        `pending=${result.pendingBlocks}${result.overflowed ? " (overflowed)" : ""}`,
    );
  }

  /** Queues a render, keeping at most one pdf.js render in flight. */
  function requestPdfRender(index: number): void {
    lastRequestedPage = index;
    renderChain = renderChain
      .then(async () => {
        if (destroyed || lastRequestedPage !== index) {
          return;
        }
        await renderPdfPage(index);
      })
      .catch((error: unknown) => {
        logger.error(MODULE, "page render task failed", error);
      });
  }

  async function renderPdfPage(index: number): Promise<void> {
    const width = sourceTargetWidth();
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
      );
      if (destroyed || lastRequestedPage !== index) {
        return;
      }
      paintSourcePage(index, rendered);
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
      const message = error instanceof Error ? error.message : String(error);
      logger.error(
        MODULE,
        `could not render page ${index + 1}: ${message}`,
        error instanceof Error ? error.stack : "",
      );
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
    return elements.sourceBody.clientWidth - 24 - 16;
  }

  /** Paints one page and, once it exists, the translated overlay on top. */
  async function renderPageNow(index: number): Promise<void> {
    const rendered = await renderPageToCanvas(
      attachmentID,
      index,
      elements.sourceCanvas,
      sourceTargetWidth(),
    );
    if (destroyed || lastRequestedPage !== index) {
      return;
    }
    paintSourcePage(index, rendered);
    scheduleTranslatedPageRender();
  }

  /**
   * Puts a freshly rendered page on screen and rebuilds the layers over it.
   *
   * Both layers are rebuilt rather than patched: a resize changes the scale, and
   * with it the position of every rectangle in each of them.
   */
  function paintSourcePage(index: number, rendered: RenderedPage): void {
    if (!elements.sourceBody.contains(elements.sourcePage)) {
      elements.sourceBody.replaceChildren(elements.sourcePage);
    }
    elements.sourcePage.style.width = `${rendered.width}px`;
    elements.sourcePage.style.height = `${rendered.height}px`;
    lastRendered = {
      pageIndex: index,
      scale: rendered.scale,
      pageWidth: rendered.scale > 0 ? rendered.width / rendered.scale : rendered.width,
      pageHeight:
        rendered.scale > 0 ? rendered.height / rendered.scale : rendered.height,
    };
    void refreshTextLayer(index, rendered.scale);
    refreshAnnotationLayer(index, rendered.scale);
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
    if (destroyed || !rendered || rendered.pageIndex !== index) {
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

  function goToPage(next: number): void {
    const total = document_?.pageCount ?? 0;
    if (!total) {
      return;
    }
    const clamped = Math.max(0, Math.min(total - 1, next));
    if (clamped === pageIndex) {
      return;
    }
    pageIndex = clamped;
    renderPage();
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
      setStatus(getString("workspace-status-ready"));
    }
    renderPage();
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
    try {
      await renderPageNow(pageIndex);
    } catch (error) {
      if (!destroyed) {
        logger.error(
          MODULE,
          `could not render page ${pageIndex + 1}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        showSourceMessage(getString("workspace-error-render"));
      }
    }

    try {
      document_ = await ensureDocument(attachmentID);
      if (destroyed) {
        return;
      }
      renderDocument();
    } catch (error) {
      if (destroyed) {
        return;
      }
      renderExtractionError(error);
    }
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
    if (!win || !rendered || rendered.pageIndex !== pageIndex || rendered.scale <= 0) {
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
    if (pendingSelection && !(target && elements.annotateToolbar.contains(target))) {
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
    notify: (event: string, type: string, ids: Array<string | number>): void => {
      if (destroyed || type !== "item") {
        return;
      }
      const relevant = ids.some((id) => isAnnotationOf(Number(id), attachmentID));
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
     * *every* observer registered under an id, so a shared id meant closing one
     * workspace silently stopped annotation syncing in all the others.
     */
    `${config.addonRef}-annotations-${attachmentID}`,
  );
  disposers.push(() => {
    if (annotationRefreshTimer !== null) {
      clearTimeout(annotationRefreshTimer);
    }
    Zotero.Notifier.unregisterObserver(observerID);
  });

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
  // The service is the source of truth for translation state, so the view
  // follows it rather than only the click handler that started the work.
  disposers.push(
    onPageUpdated((updatedAttachmentID, updatedPageIndex) => {
      if (
        !destroyed &&
        updatedAttachmentID === attachmentID &&
        updatedPageIndex === pageIndex
      ) {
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
    if (!syncScroll || isOwnScroll(elements.targetBody)) {
      return;
    }
    mirrorScroll(elements.targetBody, elements.sourceBody);
  };
  on(elements.sourceBody, "scroll", onSourceScroll);
  on(elements.targetBody, "scroll", onTargetScroll);

  // Re-render at the new width so the page keeps fitting its pane.
  // ResizeObserver is not part of the add-on sandbox's global scope, so the
  // window's resize event is used instead.
  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleResizeRender = () => {
    if (destroyed) {
      return;
    }
    if (resizeTimer !== null) {
      clearTimeout(resizeTimer);
    }
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      requestPdfRender(pageIndex);
    }, 250);
  };
  const viewWindow = doc.defaultView;
  viewWindow?.addEventListener("resize", scheduleResizeRender);
  disposers.push(() => {
    if (resizeTimer !== null) {
      clearTimeout(resizeTimer);
    }
    viewWindow?.removeEventListener("resize", scheduleResizeRender);
  });

  void load();

  return {
    attachmentID,
    destroy(): void {
      destroyed = true;
      for (const dispose of disposers) {
        dispose();
      }
      disposers.length = 0;
      container.replaceChildren();
      logger.debug(MODULE, `workspace view for ${attachmentID} destroyed`);
    },
    goToPage,
  };
}

function buildSkeleton(container: Element, doc: Document): ViewElements {
  const root = createHtmlElement(doc, "div", { className: "dsat-workspace" });
  applyLayout(root, {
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
    alignItems: "center",
    gap: "8px",
    padding: "6px 10px",
  });
  const prevButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-nav",
    text: getString("workspace-prev"),
  });
  const nextButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-nav",
    text: getString("workspace-next"),
  });
  const pageInput = createHtmlElement(doc, "input", {
    className: "dsat-ws-page-input",
    attrs: { type: "number", min: "1", value: "1" },
  });
  const pageLabel = createHtmlElement(doc, "span", {
    className: "dsat-ws-status",
  });
  const translateButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-translate",
    text: getString("workspace-translate-page"),
  });
  const retryButton = createHtmlElement(doc, "button", {
    className: "dsat-ws-retry",
    text: getString("workspace-retry-failed"),
  });
  retryButton.hidden = true;
  const progressLabel = createHtmlElement(doc, "span", {
    className: "dsat-ws-progress",
  });
  const syncLabel = createHtmlElement(doc, "label", {
    className: "dsat-ws-sync",
  });
  const syncToggle = createHtmlElement(doc, "input", {
    className: "dsat-ws-sync-input",
    attrs: { type: "checkbox" },
  });
  syncLabel.append(
    syncToggle,
    createHtmlElement(doc, "span", {
      text: getString("workspace-sync-scroll"),
    }),
  );
  const status = createHtmlElement(doc, "span", {
    className: "dsat-ws-status dsat-ws-status-right",
  });
  applyLayout(status, { marginLeft: "auto" });
  // Background work is visible and interruptible: a prefetch is a courtesy, not
  // something the reader should have to guess about or wait for.
  const queueLabel = createHtmlElement(doc, "span", {
    className: "dsat-ws-queue",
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

  toolbar.append(
    prevButton,
    nextButton,
    pageInput,
    pageLabel,
    translateButton,
    retryButton,
    progressLabel,
    syncLabel,
    sourceSelect,
    cancelBackgroundButton,
    queueLabel,
    status,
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
    });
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
  targetBody.append(targetCanvas);

  panes.append(
    buildPane(doc, "source", sourceBody),
    buildPane(doc, "target", targetBody),
  );

  root.append(toolbar, panes);
  container.append(root);

  return {
    root,
    toolbar,
    pageLabel,
    pageInput,
    prevButton,
    nextButton,
    syncToggle,
    translateButton,
    retryButton,
    progressLabel,
    queueLabel,
    cancelBackgroundButton,
    sourceSelect,
    status,
    sourceBody,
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
    targetCanvas,
  };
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
const programmaticScroll = new WeakMap<HTMLElement, number>();

/** Scrolls a pane, recording the offset so the echo is not mistaken for input. */
function setScrollTop(element: HTMLElement, value: number): void {
  const max = Math.max(0, element.scrollHeight - element.clientHeight);
  const clamped = Math.min(Math.max(0, Math.round(value)), max);
  if (Math.abs(element.scrollTop - clamped) < 1) {
    // Nothing to do: writing the same offset again is what makes a pane quiver.
    programmaticScroll.set(element, element.scrollTop);
    return;
  }
  programmaticScroll.set(element, clamped);
  element.scrollTop = clamped;
}

/** True when the pane's current offset is one this code wrote. */
function isOwnScroll(element: HTMLElement): boolean {
  const expected = programmaticScroll.get(element);
  return expected !== undefined && Math.abs(element.scrollTop - expected) < 1.5;
}

/** Where the pane is scrolled, as a share of its scrollable height. */
function scrollRatio(element: HTMLElement): number {
  const range = element.scrollHeight - element.clientHeight;
  return range > 0 ? element.scrollTop / range : 0;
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

/** True when the item is an annotation child of the given attachment. */
function isAnnotationOf(itemID: number, attachmentID: number): boolean {
  const item = Zotero.Items.get(itemID);
  return !!item && item.isAnnotation() && item.parentID === attachmentID;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
