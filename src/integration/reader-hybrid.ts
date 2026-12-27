import { config } from "../../package.json";
import {
  clampReaderSplit,
  getReaderSplit,
  normalizedPageScrollRatio,
  normalizedHorizontalRatio,
  normalizedScrollRatio,
  readerPageNumberToIndex,
  type ReaderPageSnapshot,
  type ReaderThemePalette,
} from "../core/reader-layout";
import { findDomTextClientRects, mergeLineRects } from "../core/sentence-align";
import { logger } from "../core/logger";
import {
  createWorkspaceView,
  type CrossHighlightTarget,
  type WorkspaceScrollPosition,
  type WorkspaceView,
} from "../ui/workspace-view";

const MODULE = "reader-hybrid";
const READER_PANE_URL = `chrome://${config.addonRef}/content/reader-pane.html`;
const SPLITTER_ID_PREFIX = `${config.addonRef}-reader-splitter-`;
const BROWSER_ID_PREFIX = `${config.addonRef}-reader-pane-`;

interface ResourceCleanup {
  destroy(): void;
}

interface HybridPane extends ResourceCleanup {
  reader: _ZoteroTypes.ReaderInstance;
  attachmentID: number;
  tabID: string;
  browser: XUL.Element & { contentWindow?: Window };
  splitter: XUL.Element;
  view: WorkspaceView;
}

type PaneStateListener = (
  attachmentID: number,
  tabID: string,
  open: boolean,
) => void;

const panes = new Map<string, HybridPane>();
const listeners = new Set<PaneStateListener>();

export function isHybridReaderSupported(
  reader?: _ZoteroTypes.ReaderInstance | null,
): boolean {
  if (!Zotero.Reader || typeof Zotero.Reader.open !== "function") {
    return false;
  }
  if (!reader) {
    return true;
  }
  return (
    reader.type === "pdf" &&
    typeof reader.tabID === "string" &&
    !!reader.tabID &&
    !!reader._tabContainer &&
    !!reader._iframe
  );
}

export function hasHybridWorkspace(attachmentID: number): boolean {
  return [...panes.values()].some((pane) => pane.attachmentID === attachmentID);
}

export function hasHybridPane(reader: _ZoteroTypes.ReaderInstance): boolean {
  return panes.has(reader.tabID);
}

export function listOpenReaders(): _ZoteroTypes.ReaderInstance[] {
  return [...(Zotero.Reader._readers ?? [])];
}

export function getReaderToolbarHost(
  reader: _ZoteroTypes.ReaderInstance,
): { doc: Document; host: Element } | null {
  const doc = reader._iframeWindow?.document;
  const host = doc?.querySelector(".toolbar .end .custom-sections");
  return doc && host ? { doc, host } : null;
}

export function getReaderColorScheme(
  reader: _ZoteroTypes.ReaderInstance,
): "light" | "dark" {
  return colorSchemeForTheme(getReaderTheme(reader));
}

function getReaderTheme(
  reader: _ZoteroTypes.ReaderInstance,
): ReaderThemePalette {
  const internal = reader._internalReader;
  const primary = internal?._state?.primary !== false;
  const view = (primary ? internal?._primaryView : internal?._secondaryView) as
    | _ZoteroTypes.Reader.PDFView
    | undefined;
  const activeWindow = (view?._iframeWindow ?? reader._iframeWindow) as
    | (Window & { theme?: Partial<ReaderThemePalette> | null })
    | undefined;
  const nativeTheme = activeWindow?.theme;
  if (
    nativeTheme &&
    typeof nativeTheme.background === "string" &&
    typeof nativeTheme.foreground === "string"
  ) {
    return {
      background: nativeTheme.background,
      foreground: nativeTheme.foreground,
      invertImages: nativeTheme.invertImages === true,
    };
  }
  const root = activeWindow?.document.documentElement as
    | HTMLElement
    | null
    | undefined;
  const rootStyle =
    activeWindow && root ? activeWindow.getComputedStyle(root) : null;
  const background =
    rootStyle?.getPropertyValue("--background-color").trim() ||
    (root?.dataset.colorScheme === "dark" ? "#2E3440" : "#FFFFFF");
  return {
    background,
    foreground: root?.dataset.colorScheme === "dark" ? "#D8DEE9" : "#000000",
  };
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

function parseHexColor(value: string): [number, number, number] | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(value.trim());
  if (!match) {
    return null;
  }
  const numeric = Number.parseInt(match[1], 16);
  return [(numeric >> 16) & 255, (numeric >> 8) & 255, numeric & 255];
}

export function onHybridPaneState(listener: PaneStateListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Opens or focuses the native Reader, then attaches the translated page as a
 * sibling browser in its tab container.
 */
export async function openHybridWorkspace(
  attachmentID: number,
): Promise<boolean> {
  const existing = findPaneForAttachment(attachmentID);
  if (existing) {
    focusReaderTab(existing.reader);
    return true;
  }

  const reader = await findOrOpenReader(attachmentID);
  if (!reader || !isHybridReaderSupported(reader)) {
    logger.warn(
      MODULE,
      `native Reader hybrid layout is unavailable for ${attachmentID}`,
    );
    return false;
  }
  return attachHybridPane(reader);
}

export async function toggleHybridPaneForReader(
  reader: _ZoteroTypes.ReaderInstance,
): Promise<boolean> {
  if (panes.has(reader.tabID)) {
    closeHybridPane(reader.tabID);
    return false;
  }
  return attachHybridPane(reader);
}

export function closeHybridWorkspace(attachmentID: number): boolean {
  const pane = findPaneForAttachment(attachmentID);
  if (!pane) {
    return false;
  }
  closeHybridPane(pane.tabID);
  return true;
}

export function closeAllHybridWorkspaces(): void {
  for (const tabID of [...panes.keys()]) {
    closeHybridPane(tabID);
  }
}

export function closeHybridWorkspacesForWindow(win: Window): void {
  for (const pane of [...panes.values()]) {
    if (pane.reader._tabContainer?.ownerDocument?.defaultView === win) {
      closeHybridPane(pane.tabID);
    }
  }
}

async function attachHybridPane(
  reader: _ZoteroTypes.ReaderInstance,
): Promise<boolean> {
  if (!isHybridReaderSupported(reader)) {
    return false;
  }
  if (panes.has(reader.tabID)) {
    return true;
  }

  const attachmentID = reader.itemID ?? reader._item?.id;
  if (typeof attachmentID !== "number") {
    logger.warn(MODULE, `Reader ${reader.tabID} has no attachment item id`);
    return false;
  }

  let rollback = (): void => {};
  try {
    await waitForReader(reader);
    const container = reader._tabContainer as unknown as HTMLElement;
    const doc = container.ownerDocument;
    const nativeBrowser = reader._iframe as unknown as HTMLElement;
    const nativePopupset = (reader as unknown as { _popupset?: HTMLElement })
      ._popupset;
    if (!doc || !nativeBrowser) {
      return false;
    }

    const browser = doc.createXULElement("browser") as XUL.Element & {
      contentWindow?: Window;
    };
    const splitter = doc.createXULElement("splitter") as XUL.Element;
    browser.id = `${BROWSER_ID_PREFIX}${reader.tabID}`;
    browser.setAttribute("type", "content");
    browser.setAttribute("class", "dsat-reader-hybrid-browser");
    browser.setAttribute(
      "style",
      "min-width:220px;min-height:0;border:0;background:var(--material-background,#fff);",
    );
    splitter.id = `${SPLITTER_ID_PREFIX}${reader.tabID}`;
    splitter.setAttribute("class", "dsat-reader-hybrid-splitter");
    splitter.setAttribute(
      "style",
      "flex:0 0 5px;width:5px;min-width:5px;cursor:col-resize;background:var(--material-panedivider,#aaa);",
    );

    const original = {
      container: container.style.cssText,
      reader: nativeBrowser.style.cssText,
      popupset: nativePopupset?.style.cssText ?? "",
    };
    rollback = (): void => {
      browser.remove();
      splitter.remove();
      container.style.cssText = original.container;
      nativeBrowser.style.cssText = original.reader;
      if (nativePopupset) {
        nativePopupset.style.cssText = original.popupset;
      }
    };
    container.style.cssText +=
      ";display:flex;flex-direction:row;align-items:stretch;gap:0;min-height:0;overflow:hidden;";
    nativeBrowser.style.setProperty("flex", "1 1 0", "important");
    nativeBrowser.style.setProperty("width", "auto", "important");
    nativeBrowser.style.setProperty("max-width", "none", "important");
    nativeBrowser.style.setProperty("min-width", "320px", "important");
    nativeBrowser.style.minHeight = "0";
    if (nativePopupset) {
      nativePopupset.style.setProperty("position", "absolute", "important");
      nativePopupset.style.setProperty("inset", "0 auto auto 0", "important");
      nativePopupset.style.setProperty("width", "0", "important");
      nativePopupset.style.setProperty("height", "0", "important");
      nativePopupset.style.setProperty("overflow", "visible", "important");
      nativePopupset.style.setProperty("flex", "0 0 0", "important");
    }

    let splitPercent = getReaderSplit();
    const applySplit = (value: number): number => {
      splitPercent = clampReaderSplit(value);
      const totalWidth = container.clientWidth;
      if (totalWidth > 0) {
        const translationWidth = Math.round((totalWidth * splitPercent) / 100);
        browser.style.flex = "0 0 auto";
        browser.style.width = `${translationWidth}px`;
      } else {
        browser.style.flex = `0 0 ${splitPercent}%`;
        browser.style.width = "auto";
      }
      return splitPercent;
    };
    applySplit(splitPercent);

    const loaded = waitForBrowserDocument(browser);
    browser.setAttribute("src", READER_PANE_URL);
    container.append(splitter, browser);
    const paneDocument = await loaded;
    const body = paneDocument.body;
    if (!body) {
      throw new Error("The translation pane has no body element");
    }
    const nativeReaderDocument = reader._iframeWindow?.document;
    const nativeToolbarStyle = nativeReaderDocument?.createElement("style");
    if (nativeReaderDocument?.head && nativeToolbarStyle) {
      nativeToolbarStyle.id = `${config.addonRef}-hybrid-native-toolbar`;
      nativeToolbarStyle.textContent = `
        #numPages { display: none !important; }
        .toolbar .start,
        .toolbar .center,
        .toolbar .end { gap: 2px !important; }
        .toolbar .toolbar-button {
          min-width: 24px !important;
          margin-inline: 0 !important;
        }
      `;
      nativeReaderDocument.getElementById(nativeToolbarStyle.id)?.remove();
      nativeReaderDocument.head.append(nativeToolbarStyle);
    }

    const initialSnapshot = readReaderSnapshot(reader);
    let onlyTranslation = false;
    let synchronizedZoom = false;
    let suppressZoomEcho = false;
    let lastNativeScale = readNativeScale(reader);
    let translationView: WorkspaceView | null = null;
    let suppressReaderEcho = false;
    let suppressReaderEchoTimer: ReturnType<typeof setTimeout> | null = null;
    let nativeSyncSerial = 0;
    let nativeSyncFrame: number | null = null;
    let nativeSyncUsesRAF = false;
    let pendingNativePosition: {
      pageIndex: number;
      position: WorkspaceScrollPosition;
    } | null = null;
    const armSuppressReaderEcho = (ms: number): void => {
      suppressReaderEcho = true;
      if (suppressReaderEchoTimer !== null) {
        clearTimeout(suppressReaderEchoTimer);
      }
      suppressReaderEchoTimer = setTimeout(() => {
        suppressReaderEchoTimer = null;
        suppressReaderEcho = false;
      }, ms);
    };
    const flushNativeSync = (): void => {
      nativeSyncFrame = null;
      const pending = pendingNativePosition;
      pendingNativePosition = null;
      if (!pending || onlyTranslation) {
        return;
      }
      const serial = ++nativeSyncSerial;
      armSuppressReaderEcho(65);
      void setNativeReaderPosition(reader, pending.pageIndex, pending.position)
        .catch((error: unknown) => {
          logger.debug(
            MODULE,
            `could not follow translated scroll position: ${errorMessage(error)}`,
          );
        })
        .finally(() => {
          if (nativeSyncSerial === serial) {
            armSuppressReaderEcho(55);
          }
        });
    };
    const scheduleNativeSync = (): void => {
      if (nativeSyncFrame !== null) {
        return;
      }
      const win = paneDocument.defaultView;
      if (win?.requestAnimationFrame) {
        nativeSyncUsesRAF = true;
        nativeSyncFrame = win.requestAnimationFrame(flushNativeSync);
      } else {
        nativeSyncUsesRAF = false;
        nativeSyncFrame = setTimeout(flushNativeSync, 16) as unknown as number;
      }
    };
    const toggleNativeReader = (): boolean => {
      onlyTranslation = !onlyTranslation;
      nativeBrowser.style.display = onlyTranslation ? "none" : "";
      splitter.style.display = onlyTranslation ? "none" : "";
      if (onlyTranslation) {
        browser.style.flex = "1 1 100%";
        browser.style.width = "auto";
        translationView?.setPageNavigationVisible(true);
        browser.contentWindow?.focus();
        void translationView?.ensureLoaded().catch((error: unknown) => {
          logger.debug(
            MODULE,
            `could not load translation-only view: ${errorMessage(error)}`,
          );
        });
      } else {
        applySplit(splitPercent);
        translationView?.setPageNavigationVisible(false);
        const currentPage = translationView?.currentPageIndex();
        if (typeof currentPage === "number") {
          const position = translationView?.currentScrollPosition() ?? {
            verticalRatio: 0,
            horizontalRatio: 0,
          };
          const serial = ++nativeSyncSerial;
          suppressReaderEcho = true;
          void setNativeReaderPosition(reader, currentPage, position)
            .catch((error: unknown) => {
              logger.debug(
                MODULE,
                `could not return native Reader to page ${currentPage + 1}: ${errorMessage(error)}`,
              );
            })
            .finally(() => {
              setTimeout(() => {
                if (nativeSyncSerial === serial) {
                  suppressReaderEcho = false;
                }
              }, 80);
            });
        }
      }
      return onlyTranslation;
    };
    const view = createWorkspaceView(body, attachmentID, paneDocument, {
      presentation: "translation-only",
      initialPageIndex: initialSnapshot.pageIndex,
      externalPageNavigation: true,
      deferExtraction: true,
      totalPages: initialSnapshot.pageCount,
      onToggleNativeReader: toggleNativeReader,
      onToggleSynchronizedZoom: () => {
        synchronizedZoom = !synchronizedZoom;
        lastNativeScale = readNativeScale(reader);
        return synchronizedZoom;
      },
      readerTheme: getReaderTheme(reader),
      maxDevicePixelRatio: 2.5,
      onTranslationScroll: (position) => {
        if (onlyTranslation) {
          return;
        }
        const currentPage =
          typeof position.pageIndex === "number"
            ? position.pageIndex
            : translationView?.currentPageIndex();
        if (typeof currentPage !== "number") {
          return;
        }
        pendingNativePosition = { pageIndex: currentPage, position };
        scheduleNativeSync();
      },
      onTranslationPageChange: (nextPageIndex, position) => {
        if (onlyTranslation) {
          return;
        }
        pendingNativePosition = { pageIndex: nextPageIndex, position };
        scheduleNativeSync();
      },
      onTranslationZoom: (factor) => {
        if (!synchronizedZoom || suppressZoomEcho) {
          return;
        }
        const currentPage = translationView?.currentPageIndex();
        const position = translationView?.currentScrollPosition();
        if (typeof currentPage !== "number" || !position) {
          return;
        }
        suppressZoomEcho = true;
        setNativeReaderScale(reader, factor);
        lastNativeScale = readNativeScale(reader);
        void setNativeReaderPosition(reader, currentPage, position).finally(
          () => {
            setTimeout(() => {
              suppressZoomEcho = false;
            }, 80);
          },
        );
      },
      onTranslatedSelectionChange: (targets) => {
        if (!onlyTranslation) {
          renderNativeCrossHighlights(reader, targets);
        }
      },
    });
    translationView = view;
    const previousRollback = rollback;
    rollback = (): void => {
      view.destroy();
      nativeToolbarStyle?.remove();
      previousRollback();
    };
    view.setScrollPosition({
      pageIndex: initialSnapshot.pageIndex,
      pageOffsetRatio: initialSnapshot.pageOffsetRatio,
      verticalRatio: initialSnapshot.scrollRatio,
      horizontalRatio: initialSnapshot.horizontalRatio,
    });
    const applyTheme = (): void => {
      view.setReaderTheme(getReaderTheme(reader));
    };
    const themeCleanup = observeReaderTheme(reader, applyTheme);
    const zoomCleanup = observeReaderZoom(reader, (eventScale) => {
      const scale = eventScale > 0 ? eventScale : readNativeScale(reader);
      const ratio =
        lastNativeScale > 0 && scale > 0 ? scale / lastNativeScale : 1;
      lastNativeScale = scale;
      if (
        !synchronizedZoom ||
        suppressZoomEcho ||
        Math.abs(ratio - 1) < 0.001
      ) {
        return;
      }
      suppressZoomEcho = true;
      view.zoomBy(ratio);
      setTimeout(() => {
        suppressZoomEcho = false;
      }, 80);
    });
    const selectionCleanup = observeReaderSelection(reader, (target) => {
      if (onlyTranslation) {
        return;
      }
      clearNativeCrossHighlights(reader);
      view.setCrossHighlight(target);
    });
    const rollbackTheme = rollback;
    rollback = (): void => {
      clearNativeCrossHighlights(reader);
      selectionCleanup.destroy();
      themeCleanup.destroy();
      zoomCleanup.destroy();
      rollbackTheme();
    };

    let destroyed = false;
    const pageObserver = observeReaderPages(reader, (snapshot) => {
      if (destroyed || onlyTranslation || suppressReaderEcho) {
        return;
      }
      const pane = panes.get(reader.tabID);
      if (!pane) {
        return;
      }
      if (typeof snapshot.pageOffsetRatio === "number") {
        pane.view.setScrollPosition({
          pageIndex: snapshot.pageIndex,
          pageOffsetRatio: snapshot.pageOffsetRatio,
          verticalRatio: snapshot.scrollRatio,
          horizontalRatio: snapshot.horizontalRatio,
        });
      } else {
        pane.view.goToPage(snapshot.pageIndex);
        pane.view.setScrollPosition({
          verticalRatio: snapshot.scrollRatio,
          horizontalRatio: snapshot.horizontalRatio,
        });
      }
    });
    const rollbackView = rollback;
    rollback = (): void => {
      pageObserver.destroy();
      if (nativeSyncFrame !== null) {
        if (nativeSyncUsesRAF) {
          paneDocument.defaultView?.cancelAnimationFrame(nativeSyncFrame);
        } else {
          clearTimeout(nativeSyncFrame);
        }
        nativeSyncFrame = null;
      }
      if (suppressReaderEchoTimer !== null) {
        clearTimeout(suppressReaderEchoTimer);
        suppressReaderEchoTimer = null;
      }
      rollbackView();
    };
    const splitCleanup = wireSplitter(
      reader.tabID,
      container,
      splitter,
      applySplit,
      () => splitPercent,
    );
    const rollbackObserver = rollback;
    rollback = (): void => {
      splitCleanup.destroy();
      rollbackObserver();
    };
    const notifierID = Zotero.Notifier.registerObserver(
      {
        notify: (event, type, ids) => {
          if (
            type === "tab" &&
            event === "close" &&
            ids.map(String).includes(reader.tabID)
          ) {
            closeHybridPane(reader.tabID);
          }
        },
      },
      ["tab"],
      `${config.addonRef}-hybrid-${reader.tabID}`,
    );
    const rollbackSplitter = rollback;
    rollback = (): void => {
      try {
        Zotero.Notifier.unregisterObserver(notifierID);
      } catch {
        /* the notifier may already be gone during shutdown */
      }
      rollbackSplitter();
    };

    const pane: HybridPane = {
      reader,
      attachmentID,
      tabID: reader.tabID,
      browser,
      splitter,
      view,
      destroy(): void {
        if (destroyed) {
          return;
        }
        destroyed = true;
        pageObserver.destroy();
        zoomCleanup.destroy();
        themeCleanup.destroy();
        splitCleanup.destroy();
        view.destroy();
        nativeToolbarStyle?.remove();
        try {
          Zotero.Notifier.unregisterObserver(notifierID);
        } catch {
          /* the notifier may already be gone during shutdown */
        }
        browser.remove();
        splitter.remove();
        container.style.cssText = original.container;
        nativeBrowser.style.cssText = original.reader;
        if (nativePopupset) {
          nativePopupset.style.cssText = original.popupset;
        }
      },
    };
    panes.set(reader.tabID, pane);
    rollback = (): void => {};
    notifyPaneState(pane, true);
    logger.info(
      MODULE,
      `attached translation pane to Reader ${reader.tabID} at ${splitPercent}%`,
    );
    return true;
  } catch (error) {
    rollback();
    logger.error(
      MODULE,
      `failed to attach translation pane to Reader ${reader.tabID}: ${errorMessage(error)}`,
      error instanceof Error ? error.stack : "",
    );
    return false;
  }
}

function closeHybridPane(tabID: string): void {
  const pane = panes.get(tabID);
  if (!pane) {
    return;
  }
  panes.delete(tabID);
  pane.destroy();
  notifyPaneState(pane, false);
  logger.info(MODULE, `detached translation pane from Reader ${tabID}`);
}

function notifyPaneState(pane: HybridPane, open: boolean): void {
  for (const listener of listeners) {
    try {
      listener(pane.attachmentID, pane.tabID, open);
    } catch {
      /* a toolbar listener must not break pane lifecycle */
    }
  }
}

function findPaneForAttachment(attachmentID: number): HybridPane | null {
  for (const pane of panes.values()) {
    if (pane.attachmentID === attachmentID) {
      return pane;
    }
  }
  return null;
}

async function findOrOpenReader(
  attachmentID: number,
): Promise<_ZoteroTypes.ReaderInstance | null> {
  const existing = (Zotero.Reader._readers ?? []).find(
    (reader) => reader.itemID === attachmentID,
  );
  if (existing) {
    if (!isHybridReaderSupported(existing)) {
      return null;
    }
    focusReaderTab(existing);
    return existing;
  }

  await Zotero.Reader.open(attachmentID);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const reader = (Zotero.Reader._readers ?? []).find(
      (candidate) =>
        candidate.itemID === attachmentID && isHybridReaderSupported(candidate),
    );
    if (reader) {
      return reader;
    }
    await delay(50);
  }
  return null;
}

function focusReaderTab(reader: _ZoteroTypes.ReaderInstance): void {
  const win = reader._tabContainer?.ownerDocument
    ?.defaultView as unknown as DsatMainWindowLike | null;
  if (!win?.Zotero_Tabs) {
    reader.focus();
    return;
  }
  try {
    win.Zotero_Tabs.select(reader.tabID);
  } catch {
    reader.focus();
  }
}

async function waitForReader(
  reader: _ZoteroTypes.ReaderInstance,
): Promise<void> {
  await reader._initPromise;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (reader._iframeWindow?.document) {
      const primary = reader._internalReader?._primaryView;
      const initialized = primary?.initializedPromise;
      if (!initialized) {
        return;
      }
      await Promise.race([initialized, delay(250)]);
      return;
    }
    await delay(50);
  }
  throw new Error("The native Reader iframe did not become available");
}

/**
 * Computes an element's true vertical top position in `container`'s scroll
 * coordinate space. Unlike `el.offsetTop`, this stays exact even when pdf.js
 * wraps `.page` inside `.spread` or `#viewer` containers with padding/borders.
 */
function getElementScrollTop(container: HTMLElement, el: HTMLElement): number {
  return (
    el.getBoundingClientRect().top -
    container.getBoundingClientRect().top +
    container.scrollTop
  );
}

async function setNativeReaderPosition(
  reader: _ZoteroTypes.ReaderInstance,
  pageIndex: number,
  position: WorkspaceScrollPosition,
): Promise<void> {
  const internal = reader._internalReader;
  if (!internal) {
    return;
  }
  let app = getActivePdfApplication(reader);
  const existingPageEl = app?.pdfViewer?.getPageView?.(pageIndex)?.div as
    | HTMLElement
    | null
    | undefined;
  const hasContinuousCoord = typeof position.pageOffsetRatio === "number";
  if (
    !hasContinuousCoord ||
    !existingPageEl ||
    existingPageEl.clientHeight <= 0
  ) {
    const currentPage = readerPageNumberToIndex(
      app?.pdfViewer?.currentPageNumber,
    );
    if (currentPage !== pageIndex) {
      await reader.navigate({ pageIndex });
    }
  }

  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    app = getActivePdfApplication(reader);
    const container = app?.pdfViewer?.container;
    const pageView = app?.pdfViewer?.getPageView?.(pageIndex);
    const pageElement = pageView?.div as HTMLElement | null | undefined;
    if (container && pageElement && pageElement.clientHeight > 0) {
      const horizontalRange = Math.max(
        0,
        container.scrollWidth - container.clientWidth,
      );
      const pageTop = getElementScrollTop(container, pageElement);
      if (typeof position.pageOffsetRatio === "number") {
        const nextPageEl = app?.pdfViewer?.getPageView?.(pageIndex + 1)?.div as
          | HTMLElement
          | null
          | undefined;
        const nextTop =
          nextPageEl && nextPageEl.clientHeight > 0
            ? getElementScrollTop(container, nextPageEl)
            : -1;
        const stride =
          nextTop > pageTop ? nextTop - pageTop : pageElement.clientHeight + 9;
        const clampedOffset = Math.min(
          0.999,
          Math.max(0, position.pageOffsetRatio),
        );
        container.scrollTop = Math.round(pageTop + clampedOffset * stride);
      } else {
        const verticalRange = Math.max(
          0,
          pageElement.clientHeight - container.clientHeight,
        );
        container.scrollTop =
          pageTop +
          Math.min(1, Math.max(0, position.verticalRatio)) * verticalRange;
      }
      container.scrollLeft =
        Math.min(1, Math.max(0, position.horizontalRatio)) * horizontalRange;
      return;
    }
    await delay(16);
  }
}

function readNativeScale(reader: _ZoteroTypes.ReaderInstance): number {
  const scale = getActivePdfApplication(reader)?.pdfViewer?.currentScale;
  return typeof scale === "number" && Number.isFinite(scale) ? scale : 1;
}

function setNativeReaderScale(
  reader: _ZoteroTypes.ReaderInstance,
  factor: number,
): void {
  const viewer = getActivePdfApplication(reader)?.pdfViewer;
  if (!viewer || !Number.isFinite(factor) || factor <= 0) {
    return;
  }
  const next = Math.min(10, Math.max(0.1, viewer.currentScale * factor));
  viewer.currentScale = next;
}

function observeReaderZoom(
  reader: _ZoteroTypes.ReaderInstance,
  listener: (scale: number) => void,
): ResourceCleanup {
  const subscriptions: Array<() => void> = [];
  for (const primary of [true, false]) {
    const view = (
      primary
        ? reader._internalReader?._primaryView
        : reader._internalReader?._secondaryView
    ) as _ZoteroTypes.Reader.PDFView | undefined;
    const eventBus = view?._iframeWindow?.PDFViewerApplication?.eventBus;
    if (!eventBus) {
      continue;
    }
    const onScaleChanging = (event: { scale?: unknown }): void => {
      const activePrimary = reader._internalReader?._state?.primary !== false;
      if (activePrimary !== primary) {
        return;
      }
      const scale = Number(event.scale);
      listener(Number.isFinite(scale) && scale > 0 ? scale : 0);
    };
    eventBus.on("scalechanging", onScaleChanging);
    subscriptions.push(() => eventBus.off("scalechanging", onScaleChanging));
  }
  return {
    destroy(): void {
      for (const unsubscribe of subscriptions) {
        unsubscribe();
      }
    },
  };
}

function clearNativeCrossHighlights(reader: _ZoteroTypes.ReaderInstance): void {
  for (const primary of [true, false]) {
    const view = (
      primary
        ? reader._internalReader?._primaryView
        : reader._internalReader?._secondaryView
    ) as _ZoteroTypes.Reader.PDFView | undefined;
    const doc = view?._iframeWindow?.document;
    if (!doc) {
      continue;
    }
    const nodes = doc.querySelectorAll(".dsat-native-cross-highlight");
    for (const node of Array.from(nodes) as Element[]) {
      node.remove();
    }
  }
}

/**
 * Returns `pageEl`'s padding box in viewport coordinates.
 * pdf.js `.page` elements carry a transparent border (typically 9px), and
 * absolutely-positioned overlays inside `.page` resolve `%` coordinates against
 * the padding box rather than the border box returned by `getBoundingClientRect()`.
 */
function getPageContentBox(pageEl: HTMLElement): {
  left: number;
  top: number;
  width: number;
  height: number;
} {
  const rect = pageEl.getBoundingClientRect();
  const borderLeft = pageEl.clientLeft || 0;
  const borderTop = pageEl.clientTop || 0;
  const width = pageEl.clientWidth > 0 ? pageEl.clientWidth : rect.width;
  const height = pageEl.clientHeight > 0 ? pageEl.clientHeight : rect.height;
  return {
    left: rect.left + borderLeft,
    top: rect.top + borderTop,
    width,
    height,
  };
}

function renderNativeCrossHighlights(
  reader: _ZoteroTypes.ReaderInstance,
  targets: readonly CrossHighlightTarget[],
): void {
  clearNativeCrossHighlights(reader);
  if (!targets.length) {
    return;
  }
  const app = getActivePdfApplication(reader);
  if (!app?.pdfViewer) {
    return;
  }
  for (const target of targets) {
    const pageView = app.pdfViewer.getPageView?.(target.pageIndex);
    const pageEl = pageView?.div as HTMLElement | null | undefined;
    const doc = pageEl?.ownerDocument;
    if (!pageEl || !doc) {
      continue;
    }
    let drewExact = false;
    const textLayer = pageEl.querySelector(".textLayer") ?? pageEl;
    const contentBox = getPageContentBox(pageEl);
    if (
      textLayer &&
      contentBox.width > 0 &&
      contentBox.height > 0 &&
      target.matchedTexts?.length
    ) {
      const bx0 = target.segNx0 ?? target.nx0;
      const by0 = target.segNy0 ?? target.ny0;
      const bx1 = target.segNx1 ?? target.nx1;
      const by1 = target.segNy1 ?? target.ny1;
      const preferredBounds = {
        left: contentBox.left + bx0 * contentBox.width,
        top: contentBox.top + by0 * contentBox.height,
        right: contentBox.left + bx1 * contentBox.width,
        bottom: contentBox.top + by1 * contentBox.height,
      };
      const rawRects: DOMRect[] = [];
      for (const sentenceText of target.matchedTexts) {
        rawRects.push(
          ...findDomTextClientRects(textLayer, sentenceText, preferredBounds),
        );
      }
      for (const cr of mergeLineRects(rawRects)) {
        const overlay = doc.createElement("div");
        overlay.className = "dsat-native-cross-highlight";
        Object.assign(overlay.style, {
          position: "absolute",
          left: `${(((cr.left - contentBox.left) / contentBox.width) * 100).toFixed(3)}%`,
          top: `${(((cr.top - contentBox.top) / contentBox.height) * 100).toFixed(3)}%`,
          width: `${((cr.width / contentBox.width) * 100).toFixed(3)}%`,
          height: `${((cr.height / contentBox.height) * 100).toFixed(3)}%`,
          background: "rgba(255, 208, 40, 0.34)",
          borderRadius: "2px",
          pointerEvents: "none",
          zIndex: "4",
        });
        pageEl.append(overlay);
        drewExact = true;
      }
    }
    if (drewExact) {
      continue;
    }
    const overlay = doc.createElement("div");
    overlay.className = "dsat-native-cross-highlight";
    Object.assign(overlay.style, {
      position: "absolute",
      left: `${(target.nx0 * 100).toFixed(3)}%`,
      top: `${(target.ny0 * 100).toFixed(3)}%`,
      width: `${((target.nx1 - target.nx0) * 100).toFixed(3)}%`,
      height: `${((target.ny1 - target.ny0) * 100).toFixed(3)}%`,
      background: "rgba(255, 208, 40, 0.34)",
      borderRadius: "3px",
      pointerEvents: "none",
      zIndex: "4",
    });
    pageEl.append(overlay);
  }
}

function observeReaderSelection(
  reader: _ZoteroTypes.ReaderInstance,
  listener: (target: CrossHighlightTarget | null) => void,
): ResourceCleanup {
  const cleanups: Array<() => void> = [];
  for (const primary of [true, false]) {
    const view = (
      primary
        ? reader._internalReader?._primaryView
        : reader._internalReader?._secondaryView
    ) as _ZoteroTypes.Reader.PDFView | undefined;
    const win = view?._iframeWindow;
    const doc = win?.document;
    if (!win || !doc) {
      continue;
    }
    const onMouseUp = (): void => {
      const sel = win.getSelection?.();
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        listener(null);
        return;
      }
      const range = sel.getRangeAt(0);
      const rRect = range.getBoundingClientRect();
      if (rRect.width < 2 && rRect.height < 2) {
        listener(null);
        return;
      }
      const node =
        range.startContainer.nodeType === 1
          ? (range.startContainer as Element)
          : range.startContainer.parentElement;
      const pageEl = node?.closest?.(".page[data-page-number]") as
        | HTMLElement
        | null
        | undefined;
      if (!pageEl) {
        listener(null);
        return;
      }
      const pageNumber = Number(pageEl.getAttribute("data-page-number"));
      if (!Number.isFinite(pageNumber) || pageNumber < 1) {
        listener(null);
        return;
      }
      const pRect = getPageContentBox(pageEl);
      if (pRect.width <= 0 || pRect.height <= 0) {
        listener(null);
        return;
      }
      listener({
        pageIndex: pageNumber - 1,
        nx0: Math.max(0, Math.min(1, (rRect.left - pRect.left) / pRect.width)),
        nx1: Math.max(0, Math.min(1, (rRect.right - pRect.left) / pRect.width)),
        ny0: Math.max(0, Math.min(1, (rRect.top - pRect.top) / pRect.height)),
        ny1: Math.max(
          0,
          Math.min(1, (rRect.bottom - pRect.top) / pRect.height),
        ),
        selectedText: sel.toString(),
      });
    };
    doc.addEventListener("mouseup", onMouseUp, true);
    cleanups.push(() => doc.removeEventListener("mouseup", onMouseUp, true));
  }
  return {
    destroy(): void {
      for (const fn of cleanups) {
        fn();
      }
    },
  };
}

function getActivePdfApplication(
  reader: _ZoteroTypes.ReaderInstance,
): _ZoteroTypes.Reader.PDFViewerApplication | undefined {
  const internal = reader._internalReader;
  if (!internal) {
    return undefined;
  }
  const primary = internal._state?.primary !== false;
  const view = (primary ? internal._primaryView : internal._secondaryView) as
    | _ZoteroTypes.Reader.PDFView
    | undefined;
  return view?._iframeWindow?.PDFViewerApplication;
}

function observeReaderTheme(
  reader: _ZoteroTypes.ReaderInstance,
  listener: () => void,
): ResourceCleanup {
  const win = reader._iframeWindow;
  const doc = win?.document;
  const Observer = win?.MutationObserver;
  const media = win?.matchMedia?.("(prefers-color-scheme: dark)");
  let lastSignature = "";
  const update = (): void => {
    const theme = getReaderTheme(reader);
    const scheme =
      (doc?.documentElement as HTMLElement | null)?.getAttribute(
        "data-color-scheme",
      ) ?? "";
    const signature = [
      theme.background,
      theme.foreground,
      String(theme.invertImages ?? false),
      scheme,
    ].join("|");
    if (signature !== lastSignature) {
      lastSignature = signature;
      listener();
    }
  };
  const observer = Observer ? new Observer(update) : null;
  const root = doc?.documentElement;
  if (observer && root) {
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["data-color-scheme"],
    });
  }
  media?.addEventListener?.("change", update);
  const timer = setInterval(update, 750);
  update();
  return {
    destroy(): void {
      observer?.disconnect();
      media?.removeEventListener?.("change", update);
      clearInterval(timer);
    },
  };
}

function waitForBrowserDocument(
  browser: XUL.Element & { contentWindow?: Window },
): Promise<Document> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const check = (): void => {
      const win = browser.contentWindow;
      const doc = win?.document;
      if (
        doc?.body &&
        doc.querySelector(".dsat-reader-pane-body") &&
        win?.location?.href === READER_PANE_URL &&
        doc.readyState !== "loading"
      ) {
        finish();
      }
    };
    const poll = setInterval(check, 50);
    const timeout = setTimeout(
      () => finish(new Error("Timed out while loading the translation pane")),
      5000,
    );
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      clearInterval(poll);
      browser.removeEventListener("load", onLoad);
      if (error) {
        reject(error);
        return;
      }
      const doc = browser.contentWindow?.document;
      if (!doc) {
        reject(new Error("The translation pane loaded without a document"));
        return;
      }
      resolve(doc);
    };
    const onLoad = (): void => check();
    browser.addEventListener("load", onLoad);
  });
}

function wireSplitter(
  tabID: string,
  container: HTMLElement,
  splitter: XUL.Element,
  applySplit: (value: number) => number,
  getSplitPercent: () => number,
): ResourceCleanup {
  const doc = container.ownerDocument as Document;
  const win = doc.defaultView;
  if (!win) {
    return { destroy() {} };
  }
  const root = doc.documentElement as HTMLElement;

  const onPointerDown = (event: Event): void => {
    const pointer = event as PointerEvent;
    pointer.preventDefault();
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0) {
      return;
    }
    const onMove = (moveEvent: Event): void => {
      const move = moveEvent as PointerEvent;
      const next = ((rect.right - move.clientX) / rect.width) * 100;
      applySplit(next);
    };
    const onUp = (): void => {
      win.removeEventListener("pointermove", onMove, true);
      win.removeEventListener("pointerup", onUp, true);
      root.style.cursor = "";
      root.style.userSelect = "";
      const pane = panes.get(tabID);
      if (pane) {
        const totalWidth = container.clientWidth;
        const width =
          totalWidth > 0
            ? (parseFloat(pane.browser.style.width) / totalWidth) * 100
            : parseFloat(pane.browser.style.flexBasis);
        Zotero.Prefs.set(
          `${config.prefsPrefix}.ui.readerSplit`,
          clampReaderSplit(width),
          true,
        );
      }
    };
    root.style.cursor = "col-resize";
    root.style.userSelect = "none";
    win.addEventListener("pointermove", onMove, true);
    win.addEventListener("pointerup", onUp, true);
  };
  splitter.addEventListener("pointerdown", onPointerDown);
  const onResize = (): void => {
    const pane = panes.get(tabID);
    if (pane && pane.splitter.style.display !== "none") {
      applySplit(getSplitPercent());
    }
  };
  win.addEventListener("resize", onResize);

  return {
    destroy(): void {
      splitter.removeEventListener("pointerdown", onPointerDown);
      win.removeEventListener("resize", onResize);
      root.style.cursor = "";
      root.style.userSelect = "";
    },
  };
}

function observeReaderPages(
  reader: _ZoteroTypes.ReaderInstance,
  listener: (snapshot: ReaderPageSnapshot) => void,
): ResourceCleanup {
  const subscriptions: Array<() => void> = [];
  let last: ReaderPageSnapshot = {
    pageIndex: -1,
    scrollRatio: -1,
    horizontalRatio: -1,
    pageCount: 0,
  };
  let destroyed = false;
  let frame: number | null = null;
  let frameUsesRAF = false;
  const publishNow = (): void => {
    if (destroyed) {
      return;
    }
    const snapshot = readReaderSnapshot(reader);
    if (
      snapshot.pageIndex !== last.pageIndex ||
      snapshot.pageCount !== last.pageCount ||
      Math.abs((snapshot.pageOffsetRatio ?? 0) - (last.pageOffsetRatio ?? 0)) >=
        0.002 ||
      Math.abs(snapshot.horizontalRatio - last.horizontalRatio) >= 0.005 ||
      Math.abs(snapshot.scrollRatio - last.scrollRatio) >= 0.005
    ) {
      last = snapshot;
      listener(snapshot);
    }
  };
  const schedulePublish = (): void => {
    if (destroyed || frame !== null) {
      return;
    }
    const win = reader._iframeWindow?.document.defaultView;
    if (win?.requestAnimationFrame) {
      frameUsesRAF = true;
      frame = win.requestAnimationFrame(() => {
        frame = null;
        publishNow();
      });
    } else {
      frameUsesRAF = false;
      frame = setTimeout(() => {
        frame = null;
        publishNow();
      }, 16) as unknown as number;
    }
  };

  for (const primary of [true, false]) {
    const view = (
      primary
        ? reader._internalReader?._primaryView
        : reader._internalReader?._secondaryView
    ) as _ZoteroTypes.Reader.PDFView | undefined;
    const eventBus = view?._iframeWindow?.PDFViewerApplication?.eventBus;
    if (!eventBus) {
      continue;
    }
    eventBus.on("pagechanging", schedulePublish);
    eventBus.on("updateviewarea", schedulePublish);
    const scrollContainer =
      view?._iframeWindow?.PDFViewerApplication?.pdfViewer?.container;
    scrollContainer?.addEventListener("scroll", schedulePublish, {
      passive: true,
    });
    subscriptions.push(() => {
      eventBus.off("pagechanging", schedulePublish);
      eventBus.off("updateviewarea", schedulePublish);
      scrollContainer?.removeEventListener("scroll", schedulePublish);
    });
  }
  const timer = setInterval(schedulePublish, 1000);
  publishNow();

  return {
    destroy(): void {
      destroyed = true;
      clearInterval(timer);
      if (frame !== null) {
        const win = reader._iframeWindow?.document.defaultView;
        if (win?.cancelAnimationFrame && frameUsesRAF) {
          win.cancelAnimationFrame(frame);
        } else {
          clearTimeout(frame);
        }
        frame = null;
      }
      for (const unsubscribe of subscriptions) {
        unsubscribe();
      }
    },
  };
}

function readReaderSnapshot(
  reader: _ZoteroTypes.ReaderInstance,
): ReaderPageSnapshot {
  const internal = reader._internalReader;
  if (!internal) {
    return {
      pageIndex: 0,
      scrollRatio: 0,
      horizontalRatio: 0,
      pageCount: 0,
    };
  }
  const primary = internal._state?.primary !== false;
  const stats = primary
    ? internal._state?.primaryViewStats
    : internal._state?.secondaryViewStats;
  const app = getActivePdfApplication(reader);
  const pageIndex =
    readerPageNumberToIndex(app?.pdfViewer?.currentPageNumber) ??
    (typeof stats?.pageIndex === "number" ? stats.pageIndex : 0);
  const pageCount =
    typeof stats?.pagesCount === "number" ? stats.pagesCount : 0;

  let scrollRatio = 0;
  let pageOffsetRatio: number | undefined;
  let resolvedPageIndex = Math.max(0, pageIndex);
  let horizontalRatio = 0;
  const container = app?.pdfViewer?.container;
  if (container) {
    horizontalRatio = normalizedHorizontalRatio(
      container.scrollLeft,
      container.scrollWidth,
      container.clientWidth,
    );
    // Find the exact page whose top sits at or immediately above `container.scrollTop`
    // so coordinates stay 1:1 continuous across page boundaries even before pdf.js
    // fires `pagechanging` at the 50% viewport midpoint.
    const maxPages =
      pageCount > 0 ? pageCount : (app?.pdfViewer?.pagesCount ?? 0);
    let candidate = resolvedPageIndex;
    const scrollTop = container.scrollTop;
    const getDiv = (idx: number): HTMLElement | null => {
      if (idx < 0 || (maxPages > 0 && idx >= maxPages)) {
        return null;
      }
      const el = app?.pdfViewer?.getPageView?.(idx)?.div as
        | HTMLElement
        | null
        | undefined;
      return el && el.clientHeight > 0 ? el : null;
    };
    let pageElement = getDiv(candidate);
    if (pageElement) {
      let pageTop = getElementScrollTop(container, pageElement);
      while (candidate > 0 && pageTop > scrollTop + 2) {
        const prev = getDiv(candidate - 1);
        if (!prev) {
          break;
        }
        candidate--;
        pageElement = prev;
        pageTop = getElementScrollTop(container, pageElement);
      }
      while (maxPages === 0 || candidate + 1 < maxPages) {
        const next = getDiv(candidate + 1);
        if (!next) {
          break;
        }
        const nextTop = getElementScrollTop(container, next);
        if (nextTop > scrollTop + 2) {
          break;
        }
        candidate++;
        pageElement = next;
        pageTop = nextTop;
      }
      resolvedPageIndex = candidate;
      const nextEl = getDiv(candidate + 1);
      const nextTop = nextEl ? getElementScrollTop(container, nextEl) : -1;
      const stride =
        nextTop > pageTop ? nextTop - pageTop : pageElement.clientHeight + 9;
      pageOffsetRatio = Math.min(
        0.999,
        Math.max(0, (scrollTop - pageTop) / Math.max(1, stride)),
      );
      scrollRatio = normalizedPageScrollRatio(
        scrollTop,
        pageTop,
        pageElement.clientHeight,
        container.clientHeight,
      );
    } else {
      scrollRatio = normalizedScrollRatio(
        scrollTop,
        container.scrollHeight,
        container.clientHeight,
      );
    }
  }
  return {
    pageIndex: resolvedPageIndex,
    scrollRatio,
    pageOffsetRatio,
    horizontalRatio,
    pageCount: Math.max(0, pageCount),
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
