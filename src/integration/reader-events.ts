import { config } from "../../package.json";
import {
  SelectionTranslationSession,
  translateSelection,
  validateSelection,
} from "../core/selection-translation";
import { getTranslationSettings, isPluginEnabled } from "../core/settings";
import { logger } from "../core/logger";
import { getString } from "../utils/locale";
import {
  getReaderToolbarHost,
  hasHybridPane,
  listOpenReaders,
  onHybridPaneState,
  toggleHybridPaneForReader,
} from "./reader-hybrid";

const MODULE = "reader-events";
const selectionSession = new SelectionTranslationSession();
const toolbarCleanups = new Map<string, () => void>();

let initialized = false;
let tabObserverID: string | null = null;

export function initializeReaderEvents(): void {
  if (initialized || !Zotero.Reader?.registerEventListener) {
    return;
  }
  Zotero.Reader.registerEventListener(
    "renderTextSelectionPopup",
    renderSelectionTranslation,
    config.addonID,
  );
  Zotero.Reader.registerEventListener(
    "renderToolbar",
    renderTranslationToolbarButton,
    config.addonID,
  );
  initialized = true;
  tabObserverID = Zotero.Notifier.registerObserver(
    {
      notify: (event, type, ids) => {
        if (type !== "tab" || event !== "close") {
          return;
        }
        for (const id of ids) {
          const tabID = String(id);
          toolbarCleanups.get(tabID)?.();
          toolbarCleanups.delete(tabID);
        }
      },
    },
    ["tab"],
    `${config.addonRef}-reader-toolbar-cleanup`,
  );
  for (const reader of listOpenReaders()) {
    installToolbarButtonForExistingReader(reader);
  }
  logger.info(MODULE, "registered native Reader event handlers");
}

export function shutdownReaderEvents(): void {
  if (!initialized) {
    return;
  }
  selectionSession.cancel();
  Zotero.Reader.unregisterEventListener(
    "renderTextSelectionPopup",
    renderSelectionTranslation,
  );
  Zotero.Reader.unregisterEventListener(
    "renderToolbar",
    renderTranslationToolbarButton,
  );
  for (const cleanup of toolbarCleanups.values()) {
    cleanup();
  }
  toolbarCleanups.clear();
  if (tabObserverID) {
    try {
      Zotero.Notifier.unregisterObserver(tabObserverID);
    } catch {
      /* the notifier may already be gone during shutdown */
    }
    tabObserverID = null;
  }
  initialized = false;
}

export function refreshReaderToolbarButtons(): void {
  if (!initialized) {
    return;
  }
  if (!isPluginEnabled()) {
    for (const cleanup of toolbarCleanups.values()) {
      cleanup();
    }
    toolbarCleanups.clear();
    return;
  }
  for (const reader of listOpenReaders()) {
    installToolbarButtonForExistingReader(reader);
  }
}

function renderSelectionTranslation(
  event: _ZoteroTypes.Reader.EventParams<"renderTextSelectionPopup">,
): void {
  const settings = getTranslationSettings();
  if (!isPluginEnabled() || !settings.selectionPopupEnabled) {
    selectionSession.cancel();
    return;
  }
  const sourceText = String(event.params.annotation?.text ?? "").trim();
  const maxChars = settings.segmentMaxChars;
  const validation = validateSelection(sourceText, maxChars);
  if (validation === "empty") {
    selectionSession.cancel();
    return;
  }

  const box = event.doc.createElement("div");
  box.className = "dsat-reader-selection-translation";
  box.setAttribute("dir", "auto");
  box.style.cssText = [
    "max-width:420px",
    "padding:4px 2px",
    "font-size:12px",
    "line-height:1.45",
    "white-space:pre-wrap",
    "overflow-wrap:anywhere",
    "user-select:text",
  ].join(";");
  box.textContent = getString("reader-selection-loading");
  // Zotero requires this call to happen synchronously in the callback.
  event.append(box);

  const cancellation = selectionSession.begin();
  if (validation === "too_long") {
    box.textContent = getString("reader-selection-too-long", {
      args: { count: maxChars },
    });
    selectionSession.finish(cancellation);
    return;
  }

  void translateSelection(sourceText, cancellation)
    .then((result) => {
      if (!cancellation.cancelled) {
        box.textContent = result.targetText;
      }
    })
    .catch((error: unknown) => {
      if (cancellation.cancelled || isAbortError(error)) {
        return;
      }
      box.textContent = `${getString("reader-selection-failed")} ${errorMessage(error)}`;
    })
    .finally(() => {
      selectionSession.finish(cancellation);
    });
}

function renderTranslationToolbarButton(
  event: _ZoteroTypes.Reader.EventParams<"renderToolbar">,
): void {
  if (!isPluginEnabled()) {
    return;
  }
  const reader = event.reader;
  if (!reader.tabID) {
    return;
  }
  if (findToolbarButton(event.doc, reader.tabID)) {
    return;
  }
  const button = createToolbarButton(event.doc, reader);
  event.append(button);
}

function createToolbarButton(
  doc: Document,
  reader: _ZoteroTypes.ReaderInstance,
): HTMLButtonElement {
  toolbarCleanups.get(reader.tabID)?.();
  const button = doc.createElement("button");
  button.type = "button";
  button.className = "toolbar-button dsat-reader-translation-toolbar";
  button.dataset.dsatReaderToolbar = reader.tabID;
  button.title = getString("reader-translation-toggle");
  button.setAttribute("aria-label", button.title);
  button.setAttribute("aria-pressed", String(hasHybridPane(reader)));
  button.style.cssText = ["min-width:28px", "height:28px", "padding:0"].join(
    ";",
  );
  button.append(createReaderWhaleIcon(doc));
  const sync = (): void => {
    const open = hasHybridPane(reader);
    button.setAttribute("aria-pressed", String(open));
    button.dataset.open = String(open);
    button.style.background = open
      ? "color-mix(in srgb, currentColor 14%, transparent)"
      : "";
  };
  const stopListening = onHybridPaneState((_attachmentID, tabID, _open) => {
    if (tabID === reader.tabID) {
      sync();
    }
  });
  button.addEventListener("click", () => {
    void toggleHybridPaneForReader(reader).finally(sync);
  });
  sync();

  toolbarCleanups.set(reader.tabID, () => {
    stopListening();
    button.remove();
  });
  return button;
}

function createReaderWhaleIcon(doc: Document): SVGSVGElement {
  const svg = doc.createElementNS(
    "http://www.w3.org/2000/svg",
    "svg",
  ) as unknown as SVGSVGElement;
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "18");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.style.display = "block";
  svg.innerHTML = `
    <path d="M 1.26,3.28 2.72,3.91 2.65,5.15 3.29,5.14 2.33,5.66 1.64,6.33 1.08,7.29 0.81,8.37 1.19,10.68 2.62,12.60 4.52,13.70 6.51,14.05 8.30,13.80 9.78,13.02 11.06,13.23 12.23,12.92 10.93,12.11 12.39,10.15 12.92,7.80 13.95,7.43 14.58,6.93 15.13,5.95 15.10,5.19 14.21,5.67 13.10,5.85 12.58,6.26 12.36,5.78 11.32,5.15 10.81,4.44 10.48,5.07 10.46,5.88 10.82,6.79 11.65,7.45 11.34,8.17 7.07,5.21 7.36,5.14 7.28,4.05 8.05,3.74 7.90,5.45 8.33,5.45 8.15,3.72 8.99,3.23 5.10,1.93 Z M 8.48,8.93 8.73,9.13 8.57,9.32 8.34,9.15 Z M 8.31,8.43 8.79,8.29 9.55,8.62 10.44,9.87 9.98,10.04 9.36,9.92 9.08,9.57 9.00,8.90 Z M 1.75,8.09 2.30,7.88 3.36,7.97 5.38,8.78 6.68,9.85 8.71,12.33 9.53,12.89 8.13,12.82 5.70,11.45 5.45,11.55 5.74,12.40 5.60,12.63 4.94,12.60 3.98,12.16 2.38,10.50 1.88,9.28 Z"
      fill="currentColor" fill-rule="evenodd"/>
  `;
  return svg;
}

function installToolbarButtonForExistingReader(
  reader: _ZoteroTypes.ReaderInstance,
  attempt = 0,
): void {
  if (!initialized || !reader.tabID || reader.type !== "pdf") {
    return;
  }
  const toolbar = getReaderToolbarHost(reader);
  if (!toolbar) {
    if (attempt < 12) {
      setTimeout(
        () => installToolbarButtonForExistingReader(reader, attempt + 1),
        250,
      );
    }
    return;
  }
  if (findToolbarButton(toolbar.doc, reader.tabID)) {
    return;
  }
  const section = toolbar.doc.createElement("div");
  section.className = "section";
  section.append(createToolbarButton(toolbar.doc, reader));
  toolbar.host.append(section);
}

function findToolbarButton(
  doc: Document,
  tabID: string,
): HTMLButtonElement | null {
  return doc.querySelector(
    `[data-dsat-reader-toolbar="${CSS.escape(tabID)}"]`,
  ) as HTMLButtonElement | null;
}

function isAbortError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
