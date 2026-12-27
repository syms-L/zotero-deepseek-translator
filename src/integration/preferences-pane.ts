import { config } from "../../package.json";
import { logger } from "../core/logger";
import { getString } from "../utils/locale";

/**
 * Preferences pane registration (official Zotero.PreferencePanes API).
 *
 * The pane body is an XHTML fragment (addon/content/preferences.xhtml) that is
 * loaded into a *separate* global scope. Strings inside it are localized
 * through Fluent data-l10n-id attributes, while interactions are routed back
 * into the already-loaded addon object via the global `Zotero` instance.
 */

const MODULE = "preferences";

let registeredPaneID: string | null = null;
let registration: Promise<string> | null = null;

export function registerPreferencePane(): void {
  if (registration) {
    return;
  }
  registration = Zotero.PreferencePanes.register({
    pluginID: config.addonID,
    src: `chrome://${config.addonRef}/content/preferences.xhtml`,
    label: getString("prefs-title"),
    image: `chrome://${config.addonRef}/content/icons/deepseek-translator-96.png`,
  });
  registration
    .then((paneID) => {
      registeredPaneID = paneID;
      logger.info(MODULE, `pane registered: ${paneID}`);
    })
    .catch((error: unknown) => {
      registration = null;
      logger.error(MODULE, "pane registration failed", error);
    });
}

export function getRegisteredPreferencePaneID(): string | null {
  if (registeredPaneID) {
    return registeredPaneID;
  }
  const match = Zotero.PreferencePanes?.pluginPanes?.find(
    (pane) => pane.pluginID === config.addonID,
  );
  return match?.id ?? null;
}

export function unregisterPreferencePane(): void {
  if (!registeredPaneID) {
    return;
  }
  Zotero.PreferencePanes.unregister(registeredPaneID);
  logger.info(MODULE, `pane unregistered: ${registeredPaneID}`);
  registeredPaneID = null;
  registration = null;
}
