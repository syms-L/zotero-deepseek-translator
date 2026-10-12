import {
  clearViewLog,
  formatLogTime,
  getViewLog,
  onViewLog,
} from "../core/view-log";
import { createHtmlElement } from "../utils/dom";
import { getString } from "../utils/locale";

/**
 * The full activity log window.
 *
 * The item pane keeps only a compact strip (the newest line plus per-type
 * counts) because a sidebar has no room for a scrolling list. This dialog is
 * the "details" behind it: every buffered event, one per line, live-updating
 * while it is open, with a clear button.
 *
 * An overlay in the main window for the same reason as the statistics dialog:
 * a section's height is measured when the item changes, so an in-pane list
 * would overflow into the next section.
 */

const MODULE = "log-dialog";

export function showLogDialog(attachmentID: number | null): void {
  const win = Zotero.getMainWindow();
  const doc = win?.document;
  if (!win || !doc) {
    return;
  }
  // One dialog at a time; re-opening just refreshes the existing one.
  closeLogDialog();

  // --- overlay and panel -----------------------------------------------------

  const overlay = createHtmlElement(doc, "div", {
    className: "dsat-dialog-overlay",
  });
  Object.assign(overlay.style, {
    position: "fixed",
    inset: "0",
    zIndex: "1000",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    background: "rgba(0, 0, 0, 0.35)",
  });

  const panel = createHtmlElement(doc, "div", {
    className: "dsat-dialog",
  });
  Object.assign(panel.style, {
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    width: "min(520px, 90vw)",
    maxHeight: "80vh",
    padding: "14px 16px",
    borderRadius: "6px",
    background: "var(--material-toolbar, #ffffff)",
    color: "var(--fill-primary, #222)",
    boxShadow: "0 8px 30px rgba(0, 0, 0, 0.25)",
    fontSize: "0.95em",
  });

  const title = createHtmlElement(doc, "h2", {
    className: "dsat-dialog-title",
    text: getString("log-dialog-title"),
  });
  Object.assign(title.style, {
    margin: "0",
    fontSize: "1.1em",
    fontWeight: "600",
  });

  const body = createHtmlElement(doc, "div", {
    className: "dsat-log-dialog-body",
  });
  Object.assign(body.style, {
    flex: "1 1 auto",
    minHeight: "4em",
    maxHeight: "60vh",
    overflowY: "auto",
    border: "1px solid var(--fill-quinary, #d7d7d7)",
    borderRadius: "4px",
    padding: "6px 8px",
    fontSize: "0.9em",
    lineHeight: "1.5",
  });

  function render(): void {
    // Newest first: the dialog is usually opened to see what just happened.
    const entries = getViewLog(attachmentID ?? undefined).reverse();
    body.replaceChildren(
      ...entries.map((entry) => {
        const line = createHtmlElement(doc, "div", {
          className: `dsat-log-line${
            entry.level === "error" ? " dsat-log-line-error" : ""
          }`,
          text: `${formatLogTime(entry.at)}  ${entry.message}`,
        });
        line.title = entry.message;
        return line;
      }),
    );
    if (!entries.length) {
      body.append(
        createHtmlElement(doc, "div", {
          className: "dsat-log-line dsat-log-line-empty",
          text: getString("item-log-empty"),
        }),
      );
    }
  }

  const buttons = createHtmlElement(doc, "div", {
    className: "dsat-dialog-buttons",
  });
  Object.assign(buttons.style, {
    display: "flex",
    justifyContent: "flex-end",
    gap: "8px",
  });
  const clearButton = createHtmlElement(doc, "button", {
    text: getString("log-dialog-clear"),
  });
  const closeButton = createHtmlElement(doc, "button", {
    text: getString("log-dialog-close"),
  });
  buttons.append(clearButton, closeButton);

  panel.append(title, body, buttons);
  overlay.append(panel);
  doc.documentElement?.append(overlay);

  clearButton.addEventListener("click", () => {
    clearViewLog(attachmentID ?? undefined);
  });
  closeButton.addEventListener("click", closeLogDialog);
  // A click on the dark backdrop closes; a click on the panel must not.
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) {
      closeLogDialog();
    }
  });
  const onKeyPress = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      closeLogDialog();
    }
  };
  win.addEventListener("keydown", onKeyPress);

  const disposeLogWatcher = onViewLog(render);
  render();

  activeDialog = {
    overlay,
    dispose() {
      disposeLogWatcher();
      win.removeEventListener("keydown", onKeyPress);
    },
  };
  Zotero.debug(
    `[deepseek-translator][${MODULE}] log dialog opened (attachment=${attachmentID ?? "all"})`,
  );
}

interface ActiveDialog {
  overlay: HTMLElement;
  dispose(): void;
}

let activeDialog: ActiveDialog | null = null;

export function closeLogDialog(): void {
  if (!activeDialog) {
    return;
  }
  activeDialog.dispose();
  activeDialog.overlay.remove();
  activeDialog = null;
}
