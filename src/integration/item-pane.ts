import { config } from "../../package.json";
import { probeAllProviders } from "../adapters/dispatcher";
import { getDocument } from "../core/document-service";
import { logger } from "../core/logger";
import { getTranslationSettings } from "../core/settings";
import { onQueueChanged, onPageUpdated } from "../core/translation-service";
import { formatLogTime, getViewLog, onViewLog } from "../core/view-log";
import { getUsage } from "../storage/usage-stats";
import { closeLogDialog, showLogDialog } from "../ui/log-dialog";
import {
  closeStatsDialog,
  getStatsMetric,
  getStatsTarget,
  showStatsDialog,
} from "../ui/stats-dialog";
import { createHtmlElement } from "../utils/dom";

import { getLocaleID, getString } from "../utils/locale";
import { openWorkspace } from "./workspace-manager";

/**
 * Item pane entry point.
 *
 * Registered with the official Zotero.ItemPaneManager API (Zotero 7+, verified
 * present in 10.0.6). Zotero removes the section automatically when the plugin
 * shuts down; we still unregister explicitly so that shutdown is deterministic
 * and idempotent.
 *
 * Stage 1 scope: the entry exists, is enabled only in contexts where a PDF
 * attachment is actually available, and offers a real environment check.
 * The dual-pane translation workspace is added in stage 2.
 */

const MODULE = "item-pane";
const PANE_ID = `${config.addonRef}-item-pane`;
const HEADER_ICON = `chrome://${config.addonRef}/content/icons/section-16.svg`;
const SIDENAV_ICON = `chrome://${config.addonRef}/content/icons/section-20.svg`;
const LEGACY_SIDEBAR_TOGGLE_ID = `${config.addonRef}-sidebar-toggle`;
const SIDENAV_IDS = [
  "zotero-view-item-sidenav",
  "zotero-context-pane-sidenav",
] as const;

type SectionHookArgs = _ZoteroTypes.ItemPaneManagerSection.SectionHookArgs;

interface PdfContext {
  /** The PDF attachment that would be translated, if any. */
  attachment: Zotero.Item | null;
  /** How many PDF attachments the current selection exposes. */
  count: number;
}

/**
 * The value Zotero returns from registerSection() - which is the plugin-scoped,
 * CSS-escaped pane id, not the raw paneID passed in. Zotero's
 * unregisterSection() must be given exactly this value, otherwise it cannot
 * find the registration and silently fails.
 */
let registeredPaneID: string | null = null;

type SidenavListener = {
  click: (event: Event) => void;
  keydown: (event: Event) => void;
};

const sidenavListeners = new WeakMap<Element, SidenavListener>();

/**
 * Wakes the statistics line and the log strip whenever translation state moves.
 * Registered once per plugin lifetime; `refreshStatsLine` / `refreshLogLine`
 * are swapped on every section render, so a stale render never updates a
 * detached DOM node.
 */
let disposeStatsWatchers: Array<() => void> = [];

function installStatsWatchers(): void {
  if (disposeStatsWatchers.length) {
    return;
  }
  disposeStatsWatchers = [
    onQueueChanged(() => refreshStatsLine?.()),
    onPageUpdated(() => refreshStatsLine?.()),
    onViewLog(() => refreshLogLine?.()),
  ];
}

function uninstallStatsWatchers(): void {
  for (const dispose of disposeStatsWatchers) {
    dispose();
  }
  disposeStatsWatchers = [];
  refreshStatsLine = null;
  refreshLogLine = null;
}

export function registerItemPane(): void {
  if (registeredPaneID) {
    return;
  }
  const registered = Zotero.ItemPaneManager.registerSection({
    paneID: PANE_ID,
    pluginID: config.addonID,
    header: {
      l10nID: getLocaleID("item-section-header"),
      icon: HEADER_ICON,
    },
    sidenav: {
      l10nID: getLocaleID("item-section-sidenav"),
      icon: SIDENAV_ICON,
    },
    onInit: ({ paneID }) => {
      logger.info(MODULE, `section initialized: ${paneID}`);
    },
    onDestroy: ({ paneID }) => {
      logger.info(MODULE, `section destroyed: ${paneID}`);
    },
    onItemChange: (props) => {
      const item = props.item as Zotero.Item | null;
      const context = resolvePdfContext(item);
      // Only offer the entry when there is something we can actually translate.
      props.setEnabled(!!context.attachment);
      props.setSectionSummary(buildSummaryText(context.attachment?.id));
    },
    onRender: (props) => {
      renderSection(props);
    },
  });

  if (registered) {
    registeredPaneID = registered;
    installStatsWatchers();
    logger.info(MODULE, `section registered: ${registered}`);
  } else {
    logger.error(MODULE, "section registration was rejected by Zotero");
  }
}

export function unregisterItemPane(): void {
  uninstallStatsWatchers();
  closeStatsDialog();
  closeLogDialog();
  if (!registeredPaneID) {
    return;
  }
  const removed = Zotero.ItemPaneManager.unregisterSection(registeredPaneID);
  logger.info(MODULE, `section unregistered: ${registeredPaneID} (${removed})`);
  registeredPaneID = null;
}

/**
 * Replaces the two side-panel entry points without changing Zotero's section
 * API:
 *
 * - the section's vertical icon opens the workspace directly;
 * - the gear button in the workspace header controls the sidebar instead.
 *
 * The click is captured on the sidenav parent so Zotero's own handler can be
 * stopped before it expands the section, while context menus and keyboard
 * focus behavior stay untouched.
 */
export function installItemPaneEntrypoints(win: _ZoteroTypes.MainWindow): void {
  const doc = win.document;
  // Remove the top-tab-bar button installed by the previous layout.
  doc.getElementById(LEGACY_SIDEBAR_TOGGLE_ID)?.remove();
  for (const id of SIDENAV_IDS) {
    const sidenav = doc.getElementById(id);
    if (!sidenav || sidenavListeners.has(sidenav)) {
      continue;
    }
    const listener: SidenavListener = {
      click: (event) => handleSidenavWorkspaceOpen(event),
      keydown: (event) => {
        const keyboardEvent = event as KeyboardEvent;
        if (keyboardEvent.key !== "Enter" && keyboardEvent.key !== " ") {
          return;
        }
        handleSidenavWorkspaceOpen(event);
      },
    };
    sidenav.addEventListener("click", listener.click, true);
    sidenav.addEventListener("keydown", listener.keydown, true);
    sidenavListeners.set(sidenav, listener);
  }
}

export function uninstallItemPaneEntrypoints(
  win: _ZoteroTypes.MainWindow,
): void {
  const doc = win.document;
  for (const id of SIDENAV_IDS) {
    const sidenav = doc.getElementById(id);
    const listener = sidenav ? sidenavListeners.get(sidenav) : undefined;
    if (!sidenav || !listener) {
      continue;
    }
    sidenav.removeEventListener("click", listener.click, true);
    sidenav.removeEventListener("keydown", listener.keydown, true);
    sidenavListeners.delete(sidenav);
  }
}

function handleSidenavWorkspaceOpen(event: Event): void {
  if (event.type === "click" && (event as MouseEvent).button !== 0) {
    return;
  }
  const target = event.target as Element | null;
  const button = target?.closest?.(".btn[data-pane]");
  if (!button || button.getAttribute("data-pane") !== registeredPaneID) {
    return;
  }

  const currentTarget = event.currentTarget as Element | null;
  const doc = currentTarget?.ownerDocument;
  if (!doc) {
    return;
  }
  const attachment = resolveCurrentPdf(doc);
  if (!attachment) {
    return;
  }

  event.preventDefault();
  event.stopImmediatePropagation();
  void openWorkspace(attachment.id).catch((error: unknown) => {
    logger.error("item-pane", "could not open translation workspace", error);
  });
}

function resolveCurrentPdf(doc: Document): Zotero.Item | null {
  const win = doc.defaultView as unknown as DsatMainWindowLike | null;
  const tabs = win?.Zotero_Tabs;

  if (tabs?.selectedType === "library") {
    const selected = win?.ZoteroPane?.getSelectedItems() ?? [];
    if (selected.length !== 1) {
      return null;
    }
    return resolvePdfContext(selected[0]).attachment;
  }

  const itemID = tabs?.getTabInfo().data?.itemID;
  if (typeof itemID !== "number") {
    return null;
  }
  const item = Zotero.Items.get(itemID);
  return item ? resolvePdfContext(item).attachment : null;
}

/**
 * Finds the PDF attachment the user most likely wants to translate.
 * A PDF attachment selected directly wins; otherwise the first PDF child of a
 * regular item is used.
 */
function resolvePdfContext(item: Zotero.Item | null): PdfContext {
  if (!item) {
    return { attachment: null, count: 0 };
  }
  if (item.isPDFAttachment()) {
    return { attachment: item, count: 1 };
  }
  if (!item.isRegularItem()) {
    return { attachment: null, count: 0 };
  }

  const pdfs: Zotero.Item[] = [];
  for (const attachmentID of item.getAttachments()) {
    const child = Zotero.Items.get(attachmentID);
    if (child && child.isPDFAttachment()) {
      pdfs.push(child);
    }
  }
  return { attachment: pdfs[0] ?? null, count: pdfs.length };
}

function addRow(
  doc: Document,
  root: HTMLElement,
  className: string,
  text: string,
): HTMLElement {
  const row = createHtmlElement(doc, "div", { className: "dsat-row" });
  row.append(createHtmlElement(doc, "span", { className, text }));
  root.append(row);
  return row;
}

/**
 * Rebuilds the statistics line, from whatever the current selection is showing.
 *
 * Set by every render and called by the module-level queue/page listeners, so
 * the numbers move while a translation is running instead of freezing at the
 * values the section happened to be rendered with.
 */
let refreshStatsLine: (() => void) | null = null;

/**
 * Same pattern for the compact log strip: re-bound by every render so the
 * module-level listener always writes into the DOM Zotero is actually showing.
 */
let refreshLogLine: (() => void) | null = null;

/**
 * The compact activity log at the bottom of the section.
 *
 * A sidebar has no room for a scrolling list, so the strip shows the newest
 * lines only - how many is the reader's choice (`ui.logLines`, default 5) -
 * plus a per-type count row. The full log lives in the dialog behind the
 * "details" button.
 */
function renderLogStrip(
  doc: Document,
  root: HTMLElement,
  attachmentID: number | undefined,
): void {
  const header = createHtmlElement(doc, "div", {
    className: "dsat-log-strip-header",
  });
  header.append(
    createHtmlElement(doc, "span", {
      className: "dsat-log-strip-title",
      text: getString("item-log-title"),
    }),
    createHtmlElement(doc, "button", {
      className: "dsat-log-strip-detail",
      text: getString("item-log-detail"),
      attrs: { type: "button" },
    }),
  );
  const lines = createHtmlElement(doc, "div", {
    className: "dsat-log-strip-lines",
  });
  const countsLine = createHtmlElement(doc, "div", {
    className: "dsat-log-strip-counts",
  });

  const strip = createHtmlElement(doc, "div", { className: "dsat-log-strip" });
  strip.append(header, lines, countsLine);
  root.append(strip);

  const filterID = attachmentID;
  const maxLines = getTranslationSettings().logLines;
  const detailButton = header.lastElementChild as HTMLButtonElement;
  detailButton.addEventListener("click", () => {
    showLogDialog(filterID ?? null);
  });

  const update = (): void => {
    const entries = getViewLog(filterID);
    const errors = entries.filter((entry) => entry.level === "error").length;
    if (!entries.length) {
      lines.replaceChildren(
        createHtmlElement(doc, "div", {
          className: "dsat-log-strip-line dsat-log-strip-empty",
          text: getString("item-log-empty"),
        }),
      );
      countsLine.hidden = true;
      return;
    }
    lines.replaceChildren(
      ...entries.slice(-maxLines).map((entry) => {
        const line = createHtmlElement(doc, "div", {
          className: `dsat-log-strip-line${
            entry.level === "error" ? " dsat-log-strip-error" : ""
          }`,
          text: `${formatLogTime(entry.at)}  ${entry.message}`,
        });
        line.title = entry.message;
        return line;
      }),
    );
    countsLine.hidden = false;
    countsLine.textContent = getString("item-log-counts", {
      args: { info: entries.length - errors, error: errors },
    });
  };
  refreshLogLine = update;
  update();
}

/** Thousands separators, so a long run of characters stays readable. */
function formatNumber(value: number): string {
  return value.toLocaleString("en-US");
}

/**
 * The one-line summary configured by the statistics dialog: the target (all
 * translations, or this attachment) and the metric (characters, requests,
 * failures) are the reader's choice, not hardcoded here.
 */
function statsSummaryText(attachmentID: number | undefined): string {
  if (getStatsTarget() === "attachment" && attachmentID !== undefined) {
    const document_ = getDocument(attachmentID);
    if (document_) {
      let done = 0;
      let total = 0;
      let failed = 0;
      for (const page of document_.pages) {
        for (const segment of page.segments) {
          if (segment.kind !== "paragraph") {
            continue;
          }
          total++;
          if (segment.status === "done") {
            done++;
          } else if (segment.status === "failed") {
            failed++;
          }
        }
      }
      return failed
        ? getString("item-stats-attachment-failed", {
            args: { done, total, failed },
          })
        : getString("item-stats-attachment", { args: { done, total } });
    }
  }
  const usage = getUsage();
  switch (getStatsMetric()) {
    case "requests":
      return getString("item-stats-summary-requests", {
        args: { requests: formatNumber(usage.totalRequests) },
      });
    case "failures":
      return getString("item-stats-summary-failures", {
        args: { failures: formatNumber(usage.totalFailures) },
      });
    default:
      return getString("item-stats-summary-chars", {
        args: { chars: formatNumber(usage.totalChars) },
      });
  }
}

/**
 * The everyday controls, kept to a few short rows.
 *
 * What goes here is what a reader reaches for while reading: which source to
 * use (and whether it works) and how much has been translated. Everything else
 * stays in the preferences pane and the statistics dialog - the item pane is a
 * sidebar, not a settings window.
 */
function renderCommonActions(
  doc: Document,
  root: HTMLElement,
  attachmentID: number | undefined,
): void {
  // The source itself is chosen in the workspace toolbar only: two selectors
  // for the same preference that do not refresh each other read as one bug,
  // not two conveniences.

  // --- source test: one line per source, name | status --------------------
  const statusRow = createHtmlElement(doc, "div", { className: "dsat-row" });
  const testButton = createHtmlElement(doc, "button", {
    className: "dsat-test-button",
    text: getString("item-test-sources"),
  });
  /**
   * Fourteen sources in one wrapped sentence was unreadable - the line ran
   * under the pane's side navigation and the ends were lost. One row per
   * source, two columns: the name, then the status.
   */
  const resultsBox = createHtmlElement(doc, "div", {
    className: "dsat-test-results",
  });
  const summaryLine = createHtmlElement(doc, "div", {
    className: "dsat-muted",
  });
  testButton.addEventListener("click", () => {
    void (async () => {
      testButton.disabled = true;
      summaryLine.textContent = getString("pref-provider-testing");
      resultsBox.replaceChildren();
      try {
        const results = await probeAllProviders();
        const available = results.filter((result) => result.available);
        const unavailable = results.filter((result) => !result.available);
        summaryLine.textContent = getString("item-test-summary", {
          args: { ok: available.length, fail: unavailable.length },
        });
        resultsBox.replaceChildren(
          ...results.map((result) => {
            const row = createHtmlElement(doc, "div", {
              className: "dsat-test-row",
            });
            // The probe's detail (why it failed, what it answered) is a
            // tooltip, so the row itself stays one clean line.
            row.title = result.detail || result.label;
            row.append(
              createHtmlElement(doc, "span", {
                className: "dsat-test-name",
                text: result.label,
              }),
              createHtmlElement(doc, "span", {
                className: result.available ? "dsat-test-ok" : "dsat-test-fail",
                text: result.available
                  ? getString("item-test-status-ok")
                  : getString("item-test-status-fail"),
              }),
            );
            return row;
          }),
        );
        logger.info(
          MODULE,
          `source probe: ${available.length} available, ${unavailable.length} unavailable`,
        );
      } catch (error) {
        summaryLine.textContent =
          error instanceof Error ? error.message : String(error);
      } finally {
        testButton.disabled = false;
      }
    })();
  });
  statusRow.append(testButton, summaryLine, resultsBox);
  root.append(statusRow);

  // --- statistics ----------------------------------------------------------
  const statsRow = createHtmlElement(doc, "div", { className: "dsat-row" });
  const statsButton = createHtmlElement(doc, "button", {
    className: "dsat-stats-button",
    text: getString("item-stats-settings"),
  });
  const statsText = createHtmlElement(doc, "span", {
    className: "dsat-muted dsat-stats-line",
  });
  const updateStatsText = () => {
    statsText.textContent = statsSummaryText(attachmentID);
  };
  updateStatsText();
  refreshStatsLine = updateStatsText;
  statsButton.addEventListener("click", () => {
    showStatsDialog(attachmentID ?? null, updateStatsText);
  });
  statsRow.append(statsButton, statsText);
  root.append(statsRow);
}

function renderSection(props: SectionHookArgs): void {
  const { body, doc } = props;
  const item = props.item as Zotero.Item | null;
  const context = resolvePdfContext(item);

  body.replaceChildren();
  // Keep the body to two short rows. Everything that only needs to be visible
  // at a glance goes into the section header via setSectionSummary(), because a
  // body that is taller than the height Zotero measured when it rendered the
  // section would spill over the next section.
  props.setSectionSummary(buildSummaryText(context.attachment?.id));

  const root = createHtmlElement(doc, "div", { className: "dsat-section" });

  if (!context.attachment) {
    addRow(doc, root, "dsat-label", getString("item-no-pdf"));
    addRow(doc, root, "dsat-muted", getString("item-no-pdf-hint"));
  } else {
    addRow(
      doc,
      root,
      "dsat-label dsat-truncate",
      getString("item-pdf-selected", {
        args: { title: context.attachment.getField("title") },
      }),
    );
    if (context.count > 1) {
      addRow(
        doc,
        root,
        "dsat-muted",
        getString("item-multiple-pdfs", { args: { count: context.count } }),
      );
    }
  }

  const actions = createHtmlElement(doc, "div", {
    className: "dsat-actions",
  });
  if (context.attachment) {
    const attachmentID = context.attachment.id;
    const openButton = createHtmlElement(doc, "button", {
      id: `${PANE_ID}-open`,
      text: getString("item-open-workspace"),
    });
    openButton.addEventListener("click", () => {
      void openWorkspace(attachmentID).catch((error: unknown) => {
        logger.error(
          "item-pane",
          "could not open translation workspace",
          error,
        );
      });
    });
    actions.append(openButton);
  }
  const prefsButton = createHtmlElement(doc, "button", {
    id: `${PANE_ID}-prefs`,
    text: getString("item-open-preferences"),
    attrs: { type: "button" },
  });
  prefsButton.addEventListener("click", () => {
    const win = doc.defaultView as unknown as {
      Zotero?: {
        Utilities?: {
          Internal?: { openPreferences?: (paneID?: string) => void };
        };
      };
      openPreferences?: (paneID?: string) => void;
    } | null;
    try {
      if (win?.Zotero?.Utilities?.Internal?.openPreferences) {
        win.Zotero.Utilities.Internal.openPreferences(config.addonID);
      } else if (win?.openPreferences) {
        win.openPreferences(config.addonID);
      } else {
        (
          Zotero as unknown as {
            Utilities?: {
              Internal?: { openPreferences?: (paneID?: string) => void };
            };
          }
        ).Utilities?.Internal?.openPreferences?.(config.addonID);
      }
    } catch (error) {
      logger.warn(
        MODULE,
        `could not open plugin preferences: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  });
  actions.append(prefsButton);
  root.append(actions);

  /**
   * Everyday reading switches kept in sync with the plugin's Preferences pane.
   */
  const toggles = createHtmlElement(doc, "div", {
    className: "dsat-quick-toggles",
  });
  const settings = getTranslationSettings();
  const addQuickToggle = (
    prefKey: string,
    checked: boolean,
    labelText: string,
  ): void => {
    const input = createHtmlElement(doc, "input", {
      attrs: { type: "checkbox" },
    });
    input.checked = checked;
    input.addEventListener("change", () => {
      Zotero.Prefs.set(`${config.prefsPrefix}.${prefKey}`, input.checked, true);
      logger.info(
        MODULE,
        `${prefKey} ${input.checked ? "enabled" : "disabled"}`,
      );
    });
    const label = createHtmlElement(doc, "label", {
      className: "dsat-toggle-row",
    });
    label.append(input, createHtmlElement(doc, "span", { text: labelText }));
    toggles.append(label);
  };
  addQuickToggle(
    "translate.auto",
    settings.autoTranslatePage,
    getString("item-auto-translate-toggle"),
  );
  addQuickToggle(
    "prefetch.enabled",
    settings.prefetchEnabled,
    getString("item-prefetch-toggle"),
  );
  addQuickToggle(
    "translate.translateReferences",
    settings.translateReferences,
    getString("item-translate-references-toggle"),
  );
  root.append(toggles);

  renderCommonActions(doc, root, context.attachment?.id);
  renderLogStrip(doc, root, context.attachment?.id);

  body.append(root);

  logger.debug(
    MODULE,
    `rendered pane for item=${item?.id ?? "none"} pdf=${context.attachment ? "yes" : "no"}`,
  );
}

/**
 * The item pane is rebuilt by Zotero whenever the selection changes, so the
 * extraction state is read from the document service at render time instead of
 * being pushed into the DOM from the extraction code.
 */
function buildSummaryText(attachmentID: number | undefined): string {
  if (!attachmentID) {
    return "";
  }
  const document_ = getDocument(attachmentID);
  if (!document_) {
    return getString("item-status-idle");
  }
  return getString("item-status-extracted", {
    args: { pages: document_.pageCount },
  });
}
