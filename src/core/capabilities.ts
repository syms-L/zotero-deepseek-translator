import { logger } from "./logger";
import { config } from "../../package.json";

/**
 * Runtime capability detection.
 *
 * Stage 0 verified these APIs by reading the Zotero 10.0.6 sources; this module
 * verifies them again in the *actual* runtime, which is the only way to catch a
 * mismatch between "the API exists in the code" and "the API is reachable from
 * a plugin sandbox". Results are logged and shown to the user, and they are the
 * first thing to ask for when a user reports that something does not work.
 */

export type CapabilityKind = "official" | "internal";

export interface CapabilityItem {
  id: string;
  /** Fully qualified API path, e.g. "Zotero.ItemPaneManager.registerSection". */
  api: string;
  kind: CapabilityKind;
  available: boolean;
  /** Extra information, e.g. a boolean flag value. */
  detail?: string;
}

export interface CapabilityReport {
  addonVersion: string;
  zoteroVersion: string;
  platform: string;
  items: CapabilityItem[];
  available: number;
  total: number;
}

/** A loose view of objects we probe without relying on optional typings. */
type ProbeRecord = Record<string, unknown>;

function asRecord(value: unknown): ProbeRecord | null {
  return typeof value === "object" && value !== null
    ? (value as ProbeRecord)
    : null;
}

function isFunction(owner: unknown, key: string): boolean {
  const record = asRecord(owner);
  return !!record && typeof record[key] === "function";
}

function isTruthy(owner: unknown, key: string): boolean {
  const record = asRecord(owner);
  return !!record && !!record[key];
}

function check(
  id: string,
  api: string,
  kind: CapabilityKind,
  available: boolean,
  detail?: string,
): CapabilityItem {
  return { id, api, kind, available, detail };
}

function platformLabel(): string {
  const zotero = Zotero as unknown as ProbeRecord;
  const os = zotero.isWin
    ? "Windows"
    : zotero.isMac
      ? "macOS"
      : zotero.isLinux
        ? "Linux"
        : "unknown";
  const arch = typeof zotero.arch === "string" ? zotero.arch : "";
  return arch ? `${os} (${arch})` : os;
}

export function runCapabilityCheck(addonVersion: string): CapabilityReport {
  const zotero = Zotero as unknown as ProbeRecord;
  const mainWindow = Zotero.getMainWindow() as unknown as ProbeRecord | null;
  const tabs = mainWindow ? asRecord(mainWindow.Zotero_Tabs) : null;
  const osKeyStore = asRecord(zotero.OSKeyStore);
  const stylesLink = Zotero.getMainWindow()?.document?.getElementById(
    `${config.addonRef}-styles`,
  ) as HTMLLinkElement | null;
  const stylesheet = stylesLink?.sheet as CSSStyleSheet | null | undefined;
  const stylesheetDetail = stylesLink
    ? stylesheet
      ? `rules=${stylesheet.cssRules.length}`
      : "link present but not loaded"
    : "link missing from the main window";

  const items: CapabilityItem[] = [
    check(
      "itemPaneSection",
      "Zotero.ItemPaneManager.registerSection",
      "official",
      isFunction(zotero.ItemPaneManager, "registerSection"),
    ),
    check(
      "preferencePanes",
      "Zotero.PreferencePanes.register",
      "official",
      isFunction(zotero.PreferencePanes, "register"),
    ),
    check(
      "readerEvents",
      "Zotero.Reader.registerEventListener",
      "official",
      isFunction(zotero.Reader, "registerEventListener"),
    ),
    check(
      "readerOpen",
      "Zotero.Reader.open",
      "official",
      isFunction(zotero.Reader, "open"),
    ),
    check(
      "readerHybridTabs",
      "Zotero.Reader.getByTabID",
      "internal",
      isFunction(zotero.Reader, "getByTabID"),
    ),
    check(
      "menuManager",
      "Zotero.MenuManager.registerMenu",
      "official",
      isFunction(zotero.MenuManager, "registerMenu"),
    ),
    check(
      "itemTreeColumn",
      "Zotero.ItemTreeManager.registerColumn",
      "official",
      isFunction(zotero.ItemTreeManager, "registerColumn"),
    ),
    check(
      "tabsAdd",
      "Zotero_Tabs.add (main window)",
      "internal",
      isFunction(tabs, "add"),
    ),
    check(
      "pdfWorkerFullText",
      "Zotero.PDFWorker.getFullText",
      "internal",
      isFunction(zotero.PDFWorker, "getFullText"),
    ),
    check(
      "structuredDocumentText",
      "Zotero.PDFWorker.getStructuredDocumentText",
      "internal",
      isFunction(zotero.PDFWorker, "getStructuredDocumentText"),
    ),
    check(
      "httpRequest",
      "Zotero.HTTP.request",
      "internal",
      isFunction(zotero.HTTP, "request"),
    ),
    check(
      "dataDirectory",
      "Zotero.DataDirectory.getSubdirectory",
      "internal",
      isFunction(zotero.DataDirectory, "getSubdirectory"),
    ),
    check(
      "secureCredentialStore",
      "Zotero.OSKeyStore.encrypt/decrypt",
      "internal",
      isFunction(osKeyStore, "encrypt") && isFunction(osKeyStore, "decrypt"),
      `available=${String(isTruthy(osKeyStore, "available"))}`,
    ),
    check(
      "pluginStylesheet",
      `chrome://${config.addonRef}/content/styles.css`,
      "internal",
      !!stylesheet,
      stylesheetDetail,
    ),
  ];

  const available = items.filter((item) => item.available).length;

  return {
    addonVersion,
    zoteroVersion: Zotero.version,
    platform: platformLabel(),
    items,
    available,
    total: items.length,
  };
}

/** Logs a full capability report and returns it. */
export function logCapabilityReport(addonVersion: string): CapabilityReport {
  const report = runCapabilityCheck(addonVersion);
  logger.info(
    "capabilities",
    `addon=${report.addonVersion} zotero=${report.zoteroVersion} platform=${report.platform} available=${report.available}/${report.total}`,
  );
  for (const item of report.items) {
    const line = `${item.available ? "OK  " : "MISS"} ${item.api} (${item.kind})${
      item.detail ? ` [${item.detail}]` : ""
    }`;
    if (item.available) {
      logger.info("capabilities", line);
    } else {
      logger.warn("capabilities", line);
    }
  }
  return report;
}
