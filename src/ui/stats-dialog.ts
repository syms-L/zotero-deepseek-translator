import { config } from "../../package.json";
import { getDocument } from "../core/document-service";
import { isProviderId, providerLabel } from "../adapters/provider-registry";
import { getUsage, resetUsage } from "../storage/usage-stats";
import { createHtmlElement } from "../utils/dom";
import { getString } from "../utils/locale";

/**
 * The statistics configuration window.
 *
 * Opened from the item pane's "statistics" row. A real overlay in the main
 * window rather than more rows in the section body: Zotero measures a section's
 * height when the item changes, so anything that expands afterwards (this
 * dialog, with three controls and a breakdown) would spill over the next
 * section - exactly the bug that got the previous controls evicted from the
 * pane.
 *
 * What it configures - persisted in preferences, so the sidebar's summary line
 * follows the same choices:
 *   - target:  "all" (every translation this profile has made) or
 *              "attachment" (the PDF the pane is showing);
 *   - metric:  characters sent, requests made, or failures;
 *   - reset:   zeroes the usage counters.
 */

const MODULE = "stats-dialog";

export type StatsMetric = "chars" | "requests" | "failures";
export type StatsTarget = "all" | "attachment";

const METRIC_PREF = `${config.prefsPrefix}.stats.metric`;
const TARGET_PREF = `${config.prefsPrefix}.stats.target`;

export function getStatsMetric(): StatsMetric {
  const value = Zotero.Prefs.get(METRIC_PREF, true);
  return value === "requests" || value === "failures" ? value : "chars";
}

export function getStatsTarget(): StatsTarget {
  return Zotero.Prefs.get(TARGET_PREF, true) === "attachment"
    ? "attachment"
    : "all";
}

/** True when the "this attachment" target can produce numbers at all. */
function attachmentAvailable(attachmentID: number | null): boolean {
  return attachmentID !== null && !!getDocument(attachmentID);
}

export function showStatsDialog(
  attachmentID: number | null,
  onChange?: () => void,
): void {
  const win = Zotero.getMainWindow();
  const doc = win?.document;
  if (!win || !doc) {
    return;
  }
  // One dialog at a time; re-opening just refreshes the existing one.
  closeStatsDialog();

  let target = attachmentAvailable(attachmentID) ? getStatsTarget() : "all";
  let metric = getStatsMetric();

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
    gap: "10px",
    width: "min(420px, 90vw)",
    maxHeight: "80vh",
    overflowY: "auto",
    padding: "14px 16px",
    borderRadius: "6px",
    background: "var(--material-toolbar, #ffffff)",
    color: "var(--fill-primary, #222)",
    boxShadow: "0 8px 30px rgba(0, 0, 0, 0.25)",
    fontSize: "0.95em",
  });

  const title = createHtmlElement(doc, "h2", {
    className: "dsat-dialog-title",
    text: getString("stats-dialog-title"),
  });
  Object.assign(title.style, {
    margin: "0",
    fontSize: "1.1em",
    fontWeight: "600",
  });
  panel.append(title);

  // --- controls --------------------------------------------------------------

  const targetRow = createHtmlElement(doc, "label", {
    className: "dsat-dialog-row",
  });
  Object.assign(targetRow.style, {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
  });
  targetRow.append(
    createHtmlElement(doc, "span", {
      className: "dsat-dialog-label",
      text: getString("stats-dialog-target"),
    }),
  );
  const targetSelect = createHtmlElement(doc, "select");
  const targetOptions: Array<{ value: StatsTarget; label: string }> = [
    { value: "all", label: getString("stats-dialog-target-all") },
    {
      value: "attachment",
      label: getString("stats-dialog-target-attachment"),
    },
  ];
  for (const option of targetOptions) {
    const element = createHtmlElement(doc, "option", {
      attrs: { value: option.value },
      text: option.label,
    });
    if (option.value === target) {
      element.selected = true;
    }
    targetSelect.append(element);
  }
  if (!attachmentAvailable(attachmentID)) {
    targetSelect.disabled = true;
    targetSelect.title = getString("stats-dialog-attachment-none");
  }
  targetRow.append(targetSelect);
  panel.append(targetRow);

  const metricRow = createHtmlElement(doc, "label", {
    className: "dsat-dialog-row",
  });
  Object.assign(metricRow.style, {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
  });
  metricRow.append(
    createHtmlElement(doc, "span", {
      className: "dsat-dialog-label",
      text: getString("stats-dialog-metric"),
    }),
  );
  const metricSelect = createHtmlElement(doc, "select");
  const metricOptions: Array<{ value: StatsMetric; label: string }> = [
    { value: "chars", label: getString("stats-dialog-metric-chars") },
    { value: "requests", label: getString("stats-dialog-metric-requests") },
    { value: "failures", label: getString("stats-dialog-metric-failures") },
  ];
  for (const option of metricOptions) {
    const element = createHtmlElement(doc, "option", {
      attrs: { value: option.value },
      text: option.label,
    });
    if (option.value === metric) {
      element.selected = true;
    }
    metricSelect.append(element);
  }
  metricRow.append(metricSelect);
  panel.append(metricRow);

  // --- summary and per-provider breakdown ------------------------------------

  const summary = createHtmlElement(doc, "div", {
    className: "dsat-dialog-summary",
  });
  Object.assign(summary.style, { fontWeight: "600" });
  panel.append(summary);

  const breakdownTitle = createHtmlElement(doc, "div", {
    className: "dsat-dialog-breakdown-title",
    text: getString("stats-dialog-providers"),
  });
  Object.assign(breakdownTitle.style, {
    fontWeight: "600",
    marginTop: "2px",
  });
  const breakdown = createHtmlElement(doc, "div", {
    className: "dsat-dialog-breakdown",
  });
  Object.assign(breakdown.style, {
    display: "grid",
    gridTemplateColumns: "1fr auto",
    rowGap: "2px",
    columnGap: "12px",
    fontSize: "0.92em",
  });
  // Fixed panel order; the breakdown only ever hides, never moves.
  panel.append(breakdownTitle, breakdown);

  function renderSummary(): void {
    if (target === "attachment" && attachmentID !== null) {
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
        summary.textContent = failed
          ? getString("item-stats-attachment-failed", {
              args: { done, total, failed },
            })
          : getString("item-stats-attachment", {
              args: { done, total },
            });
      } else {
        summary.textContent = getString("stats-dialog-attachment-none");
      }
    } else {
      const usage = getUsage();
      summary.textContent =
        metric === "requests"
          ? getString("item-stats-summary-requests", {
              args: { requests: formatNumber(usage.totalRequests) },
            })
          : metric === "failures"
            ? getString("item-stats-summary-failures", {
                args: { failures: formatNumber(usage.totalFailures) },
              })
            : getString("item-stats-summary-chars", {
                args: { chars: formatNumber(usage.totalChars) },
              });
      if (usage.since) {
        summary.textContent += ` · ${getString("stats-dialog-since", {
          args: { since: formatDate(usage.since) },
        })}`;
      }
    }

    breakdown.replaceChildren();
    const showBreakdown = target !== "attachment";
    breakdownTitle.hidden = !showBreakdown;
    breakdown.hidden = !showBreakdown;
    if (showBreakdown) {
      const providers = Object.entries(getUsage().providers).sort(
        (a, b) => b[1].chars - a[1].chars,
      );
      if (!providers.length) {
        const empty = createHtmlElement(doc, "div", {
          className: "dsat-dialog-muted",
          text: getString("item-log-empty"),
        });
        Object.assign(empty.style, {
          gridColumn: "1 / -1",
          color: "var(--fill-secondary, #6b6b6b)",
        });
        breakdown.append(empty);
      }
      for (const [id, entry] of providers) {
        breakdown.append(
          createHtmlElement(doc, "span", {
            text: isProviderId(id) ? providerLabel(id) : id,
          }),
          createHtmlElement(doc, "span", {
            text: getString("stats-dialog-provider-line", {
              args: {
                chars: formatNumber(entry.chars),
                requests: formatNumber(entry.requests),
              },
            }),
          }),
        );
      }
    }
  }
  renderSummary();

  // --- buttons ---------------------------------------------------------------

  const buttons = createHtmlElement(doc, "div", {
    className: "dsat-dialog-buttons",
  });
  Object.assign(buttons.style, {
    display: "flex",
    justifyContent: "flex-end",
    gap: "8px",
    marginTop: "4px",
  });
  const resetButton = createHtmlElement(doc, "button", {
    text: getString("item-stats-reset"),
  });
  const closeButton = createHtmlElement(doc, "button", {
    text: getString("stats-dialog-close"),
  });
  buttons.append(resetButton, closeButton);
  panel.append(buttons);

  overlay.append(panel);
  doc.documentElement?.append(overlay);

  // --- wiring ----------------------------------------------------------------

  const onTargetChange = () => {
    target = targetSelect.value as StatsTarget;
    Zotero.Prefs.set(TARGET_PREF, target, true);
    renderSummary();
    onChange?.();
  };
  const onMetricChange = () => {
    metric = metricSelect.value as StatsMetric;
    Zotero.Prefs.set(METRIC_PREF, metric, true);
    renderSummary();
    onChange?.();
  };
  targetSelect.addEventListener("change", onTargetChange);
  metricSelect.addEventListener("change", onMetricChange);
  resetButton.addEventListener("click", () => {
    resetUsage();
    renderSummary();
    onChange?.();
    summary.textContent = getString("item-stats-reset-done");
  });
  closeButton.addEventListener("click", closeStatsDialog);
  // A click on the dark backdrop closes; a click on the panel must not.
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) {
      closeStatsDialog();
    }
  });
  const onKeyPress = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      closeStatsDialog();
    }
  };
  win.addEventListener("keydown", onKeyPress);

  activeDialog = {
    overlay,
    dispose() {
      targetSelect.removeEventListener("change", onTargetChange);
      metricSelect.removeEventListener("change", onMetricChange);
      win.removeEventListener("keydown", onKeyPress);
    },
  };
  Zotero.debug(
    `[deepseek-translator][${MODULE}] statistics dialog opened (target=${target}, metric=${metric})`,
  );
}

interface ActiveDialog {
  overlay: HTMLElement;
  dispose(): void;
}

let activeDialog: ActiveDialog | null = null;

export function closeStatsDialog(): void {
  if (!activeDialog) {
    return;
  }
  activeDialog.dispose();
  activeDialog.overlay.remove();
  activeDialog = null;
}

function formatNumber(value: number): string {
  return value.toLocaleString("en-US");
}

function formatDate(at: number): string {
  return new Date(at).toLocaleDateString();
}
