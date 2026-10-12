import { version } from "../../package.json";
import { logCapabilityReport } from "../core/capabilities";
import { getString } from "../utils/locale";

/**
 * Shows the environment check to the user.
 *
 * Shared by the item pane entry and the preferences pane so the behaviour
 * (and the wording) cannot drift apart between the two entry points.
 */
export function showCapabilityReport(): void {
  const report = logCapabilityReport(version);
  const allOk = report.available === report.total;

  const popup = new ztoolkit.ProgressWindow(getString("diagnostics-title"), {
    closeOnClick: true,
    closeTime: -1,
  });
  popup.createLine({
    text: `Zotero ${report.zoteroVersion} - ${report.platform}`,
    type: "default",
    progress: 100,
  });
  popup.createLine({
    text: getString("diagnostics-summary", {
      args: { ok: report.available, total: report.total },
    }),
    type: allOk ? "success" : "fail",
    progress: 100,
  });
  for (const capability of report.items) {
    popup.createLine({
      text: `${capability.available ? "OK" : "MISSING"} - ${capability.api}`,
      type: capability.available ? "default" : "fail",
      progress: 100,
    });
  }
  popup.createLine({
    text: getString("diagnostics-logged"),
    type: "default",
    progress: 0,
  });
  popup.show();
  popup.startCloseTimer(15000);
}
