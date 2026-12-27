import { config, version as buildVersion } from "../package.json";
import { logCapabilityReport } from "./core/capabilities";
import { logger } from "./core/logger";
import { isPluginEnabled } from "./core/settings";
import { cancelAllTranslations } from "./core/translation-service";
import { runDevVerification } from "./dev/verify-pipeline";
import {
  installItemPaneEntrypoints,
  registerItemPane,
  uninstallItemPaneEntrypoints,
  unregisterItemPane,
} from "./integration/item-pane";
import {
  registerPreferencePane,
  unregisterPreferencePane,
} from "./integration/preferences-pane";
import { registerPreferencesScript } from "./integration/preferences-script";
import {
  closeAllWorkspaces,
  closeWorkspaceForWindow,
  initializeWorkspaces,
} from "./integration/workspace-manager";
import {
  initializeReaderEvents,
  refreshReaderToolbarButtons,
  shutdownReaderEvents,
} from "./integration/reader-events";
import { getString, initLocale } from "./utils/locale";
import { isWindowAlive } from "./utils/window";
import { flushCaches } from "./storage/translation-cache";

/**
 * Plugin lifecycle.
 *
 * Hooks only dispatch: no business rules live here, so the entry point stays
 * readable as the plugin grows. Everything that touches a specific window is
 * done in onMainWindowLoad/onMainWindowUnload so that a second main window
 * would work too, and so nothing keeps a dead window alive.
 */

const MODULE = "lifecycle";
const STYLE_ELEMENT_ID = `${config.addonRef}-styles`;
const KATEX_STYLE_ELEMENT_ID = `${config.addonRef}-katex-styles`;
let enablePrefObserver: symbol | null = null;

interface StartupInfo {
  id?: string;
  version?: string;
  rootURI?: string;
}

async function onStartup(info?: StartupInfo): Promise<void> {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  // The AddonManager version can differ from the version compiled into the
  // bundle (e.g. a sideloaded development build whose files were replaced
  // without going through an upgrade). Log both so a mismatch is visible.
  const addonVersion = info?.version ?? buildVersion;

  initLocale();
  logger.info(
    MODULE,
    getString("startup-ready", { args: { version: addonVersion } }),
  );
  logger.debug(
    MODULE,
    `build version ${buildVersion}, addon version ${addonVersion}`,
  );

  // Log the runtime API surface before registering anything, so a failure in
  // the lines below is always preceded by the environment it happened in.
  logCapabilityReport(addonVersion);

  registerPreferencePane();
  registerItemPane();
  initializeWorkspaces();
  initializeReaderEvents();

  if (typeof Zotero.Prefs?.registerObserver === "function") {
    enablePrefObserver = Zotero.Prefs.registerObserver(
      `${config.prefsPrefix}.enable`,
      () => {
        if (!isPluginEnabled()) {
          cancelAllTranslations();
          closeAllWorkspaces();
        }
        refreshReaderToolbarButtons();
      },
      true,
    );
  }

  for (const win of Zotero.getMainWindows()) {
    if (isWindowAlive(win)) {
      await onMainWindowLoad(win);
    }
  }

  addon.data.initialized = true;
  logger.info(MODULE, "plugin initialized");

  // Inert in production; see src/dev/verify-pipeline.ts.
  await runDevVerification();
}

async function onMainWindowLoad(win: _ZoteroTypes.MainWindow): Promise<void> {
  if (!isWindowAlive(win)) {
    return;
  }

  // Main-window FTL: the item pane section header/tooltip are resolved by
  // Zotero's data-l10n machinery, which needs the file in this window.
  win.MozXULElement.insertFTLIfNeeded(`${config.addonRef}-mainWindow.ftl`);

  registerStyleSheet(
    win,
    STYLE_ELEMENT_ID,
    `chrome://${config.addonRef}/content/styles.css`,
  );
  registerStyleSheet(
    win,
    KATEX_STYLE_ELEMENT_ID,
    `chrome://${config.addonRef}/content/vendor/katex/katex.min.css`,
  );
  installItemPaneEntrypoints(win);
  refreshReaderToolbarButtons();
  logger.debug(MODULE, "main window prepared");
}

async function onMainWindowUnload(win: Window): Promise<void> {
  try {
    closeWorkspaceForWindow(win);
    uninstallItemPaneEntrypoints(win as _ZoteroTypes.MainWindow);
    win.document.getElementById(STYLE_ELEMENT_ID)?.remove();
    win.document.getElementById(KATEX_STYLE_ELEMENT_ID)?.remove();
  } catch {
    // A dead wrapper cannot be cleaned up; Zotero already dropped the DOM.
  }
  logger.debug(MODULE, "main window cleaned up");
}

function onShutdown(): void {
  logger.info(MODULE, getString("shutdown-done"));
  if (enablePrefObserver !== null) {
    try {
      Zotero.Prefs?.unregisterObserver?.(enablePrefObserver);
    } catch {
      /* observer may already be cleared */
    }
    enablePrefObserver = null;
  }

  /**
   * Stop the queue before tearing the UI down (requirement 8.9): a task that
   * keeps running would resolve into page records whose views no longer exist,
   * and its cached write would race the shutdown below.
   */
  cancelAllTranslations();
  flushCaches().catch(() => {
    /* a failed final flush must not block shutdown */
  });

  // Close before unregistering the entry points so that no workspace is left
  // pointing at a removed item pane section.
  closeAllWorkspaces();
  shutdownReaderEvents();
  for (const win of Zotero.getMainWindows()) {
    if (isWindowAlive(win)) {
      uninstallItemPaneEntrypoints(win);
    }
  }
  unregisterItemPane();
  unregisterPreferencePane();

  for (const win of Zotero.getMainWindows()) {
    try {
      win.document.getElementById(STYLE_ELEMENT_ID)?.remove();
      win.document.getElementById(KATEX_STYLE_ELEMENT_ID)?.remove();
    } catch {
      // Ignore dead windows during shutdown.
    }
  }

  addon.data.ztoolkit.unregisterAll();
  addon.data.alive = false;

  // Allow a clean re-enable without restarting Zotero.
  // @ts-expect-error The plugin instance is attached dynamically in src/index.ts
  delete Zotero[config.addonInstance];

  logger.info(MODULE, "shutdown complete");
}

/**
 * Injects the plugin stylesheet into a main window.
 * The link element is created through the toolkit so that it lands in the right
 * namespace regardless of whether the window document is XUL-based.
 */
function registerStyleSheet(
  win: _ZoteroTypes.MainWindow,
  id: string,
  href: string,
): void {
  const doc = win.document;
  if (doc.getElementById(id)) {
    return;
  }
  const link = ztoolkit.UI.createElement(doc, "link", {
    id,
    properties: {
      type: "text/css",
      rel: "stylesheet",
      href,
    },
  });
  // A stylesheet that silently fails to load leaves the UI functional but
  // unstyled, which is hard to diagnose from the outside - so record both
  // outcomes explicitly.
  link.addEventListener("load", () => {
    logger.info(MODULE, `stylesheet loaded: ${href}`);
  });
  link.addEventListener("error", () => {
    logger.error(MODULE, `stylesheet FAILED to load: ${href}`);
  });
  doc.documentElement?.appendChild(link);
}

async function onPrefsEvent(
  type: string,
  data: { [key: string]: unknown },
): Promise<void> {
  if (type !== "load") {
    return;
  }
  const win = data.window as Window | undefined;
  if (win) {
    registerPreferencesScript(win);
  }
}

export default {
  onStartup,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
  onPrefsEvent,
};
