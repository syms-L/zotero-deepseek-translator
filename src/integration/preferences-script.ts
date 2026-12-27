import { config } from "../../package.json";
import {
  probeAllProviders,
  resetProbeCache,
  type ProbeResult,
} from "../adapters/dispatcher";
import { DeepSeekProvider } from "../adapters/deepseek-provider";
import { PROVIDER_DESCRIPTORS } from "../adapters/provider-registry";
import { clearDocuments } from "../core/document-service";
import { parseGlossaryCsv } from "../core/glossary";
import { logger } from "../core/logger";
import { getTranslationSettings } from "../core/settings";
import { cancelAllTranslations } from "../core/translation-service";
import {
  clearApiKey,
  getApiKey,
  getBaseUrl,
  getModel,
  hasApiKey,
  isSecureStorageAvailable,
  setApiKey,
} from "../storage/credential-store";
import { showCapabilityReport } from "../ui/diagnostics";
import { getDocument } from "../utils/dom";
import { getString } from "../utils/locale";
import { clearPref } from "../utils/prefs";
import { cacheStats, clearAllCaches } from "../storage/translation-cache";
import { getUsage, resetUsage } from "../storage/usage-stats";

/**
 * Runtime script for the preferences pane.
 *
 * Zotero loads the pane XHTML into its own document and re-creates that document
 * whenever the settings are refreshed, so this function must be safe to call
 * repeatedly: every element is marked once it has been bound.
 *
 * XUL elements emit "command" (not "click"), which is what Zotero's own
 * preference panes rely on.
 */

const MODULE = "preferences";
const BOUND_ATTR = "data-dsat-bound";

export function registerPreferencesScript(win: Window): void {
  const doc = getDocument(win);
  if (!doc) {
    logger.warn(MODULE, "preferences window has no reachable document");
    return;
  }

  bindCommand(doc, "diagnostics", () => {
    showCapabilityReport();
  });

  bindCommand(doc, "reset", () => {
    resetToDefaults(win);
  });

  bindApiKeyFields(win, doc);
  bindGlossaryFields(win, doc);

  /**
   * Cache and usage maintenance.
   *
   * These used to sit in the item pane section, which made that section taller
   * than the height Zotero measures for it and pushed its content over the next
   * section (another plugin's pane). They belong here: a maintenance action is
   * something a reader looks for once, not while reading.
   */
  bindCommand(doc, "clearcache", () => {
    void (async () => {
      cancelAllTranslations();
      await clearAllCaches();
      clearDocuments();
      await showCacheStatus(win);
    })();
  });
  bindCommand(doc, "resetstats", () => {
    resetUsage();
    showUsageStatus(win);
  });
  void showCacheStatus(win);
  showUsageStatus(win);

  logger.debug(MODULE, "pane interactions bound");
}

function bindGlossaryFields(win: Window, doc: Document): void {
  const textarea = doc.querySelector<HTMLTextAreaElement>(
    `#zotero-prefpane-${config.addonRef}-glossarycsv`,
  );
  const updateCount = () => {
    const raw =
      textarea?.value ??
      String(
        Zotero.Prefs.get(`${config.prefsPrefix}.translate.glossaryCsv`, true) ??
          "",
      );
    const count = parseGlossaryCsv(raw).length;
    setStatusText(
      win,
      "glossarystatus",
      count > 0 ? `已加载 ${count} 条术语` : "未配置术语",
      "info",
    );
  };
  if (textarea && !textarea.hasAttribute(BOUND_ATTR)) {
    textarea.setAttribute(BOUND_ATTR, "1");
    textarea.addEventListener("input", updateCount);
  }
  bindCommand(doc, "importglossary", () => {
    void (async () => {
      try {
        const chromeWin = Zotero.getMainWindow() ?? win;
        const fpParent =
          (chromeWin as unknown as { browsingContext?: unknown })
            .browsingContext ?? chromeWin;
        const fp = Cc["@mozilla.org/filepicker;1"].createInstance(
          Ci.nsIFilePicker,
        );
        fp.init(
          fpParent as Parameters<typeof fp.init>[0],
          "导入 CSV 术语表",
          Ci.nsIFilePicker.modeOpen,
        );
        fp.appendFilter(
          "CSV / 文本文件 (*.csv; *.tsv; *.txt)",
          "*.csv;*.tsv;*.txt",
        );
        const picked = await new Promise<number>((resolve) => fp.open(resolve));
        if (picked !== Ci.nsIFilePicker.returnOK || !fp.file?.path) {
          return;
        }
        const content = await IOUtils.readUTF8(fp.file.path);
        Zotero.Prefs.set(
          `${config.prefsPrefix}.translate.glossaryCsv`,
          content,
          true,
        );
        if (textarea) {
          textarea.value = content;
        }
        updateCount();
      } catch (error) {
        logger.warn(
          MODULE,
          `glossary import failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        setStatusText(win, "glossarystatus", "导入失败", "warn");
      }
    })();
  });
  bindCommand(doc, "clearglossary", () => {
    Zotero.Prefs.set(`${config.prefsPrefix}.translate.glossaryCsv`, "", true);
    if (textarea) {
      textarea.value = "";
    }
    updateCount();
  });
  updateCount();
}

/**
 * The API key is the one setting that is not a plain preference: it is encrypted
 * through Zotero.OSKeyStore, so it is handled by script rather than by a
 * `preference=` binding. The stored value is never written back into the input.
 */
function bindApiKeyFields(win: Window, doc: Document): void {
  const input = doc.querySelector<HTMLInputElement>(
    `#zotero-prefpane-${config.addonRef}-apikey`,
  );

  bindCommand(doc, "savekey", () => {
    void (async () => {
      const value = input?.value ?? "";
      if (!value.trim()) {
        setApiKeyStatus(win, "pref-api-key-empty", "warn");
        return;
      }
      const result = await setApiKey(value);
      if (input) {
        input.value = "";
      }
      setApiKeyStatus(
        win,
        result.encrypted ? "pref-api-key-saved" : "pref-api-key-saved-plain",
        result.encrypted ? "info" : "warn",
      );
    })();
  });

  bindCommand(doc, "clearkey", () => {
    clearApiKey();
    if (input) {
      input.value = "";
    }
    setApiKeyStatus(win, "pref-api-key-cleared", "info");
  });

  bindCommand(doc, "testkey", () => {
    void (async () => {
      setStatusText(win, "keystatus", getString("pref-api-testing"), "info");
      resetProbeCache();
      try {
        const baseUrlInput = doc.querySelector<HTMLInputElement>(
          `#zotero-prefpane-${config.addonRef}-baseurl`,
        );
        const modelInput = doc.querySelector<HTMLInputElement>(
          `#zotero-prefpane-${config.addonRef}-model`,
        );
        const typedKey = input?.value?.trim() ?? "";
        const apiKey = typedKey || (await getApiKey());
        if (!apiKey) {
          setApiKeyStatus(win, "pref-api-key-empty", "warn");
          return;
        }
        const baseUrl = baseUrlInput?.value?.trim() || getBaseUrl();
        const model = modelInput?.value?.trim() || getModel();
        const settings = getTranslationSettings();
        const provider = new DeepSeekProvider({
          baseUrl,
          apiKey,
          timeoutMs: settings.timeoutMs,
          maxRetries: 0,
          thinkingEnabled: settings.thinkingEnabled,
          reasoningEffort: settings.reasoningEffort,
        });
        const startedAt = Date.now();
        const info = await provider.testConnection(model);
        const latencyMs = Date.now() - startedAt;
        setStatusText(
          win,
          "keystatus",
          `${getString("pref-api-test-ok")} ${getString("pref-api-test-ok-detail", { args: { model: info.model } })} (${latencyMs} ms)`,
          "info",
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(MODULE, `connection test failed: ${message}`);
        setStatusText(
          win,
          "keystatus",
          `${getString("pref-api-test-failed")} ${message}`,
          "warn",
        );
      }
    })();
  });

  bindCommand(doc, "testall", () => {
    void (async () => {
      setStatusText(
        win,
        "providerstatus",
        getString("pref-provider-testing"),
        "info",
      );
      resetProbeCache();
      try {
        const results = await probeAllProviders();
        setStatusText(
          win,
          "providerstatus",
          formatProbeResults(results),
          results.some((result) => result.available) ? "info" : "warn",
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(MODULE, `probe-all failed: ${message}`);
        setStatusText(win, "providerstatus", message, "warn");
      }
    })();
  });

  /**
   * "?" next to the source picker: the explanation for smart translation.
   *
   * Set as a tooltip from JavaScript rather than as a Fluent attribute, because
   * the same string is also used as the panel's description and one lookup keeps
   * the two from drifting.
   */
  const helpTooltips: Array<[string, Parameters<typeof getString>[0]]> = [
    ["enablehelp", "pref-enable-desc"],
    ["selectionhelp", "pref-selection-popup-desc"],
    ["autohelp", "pref-provider-auto-help"],
    ["glossaryhelp", "pref-glossary-desc"],
    ["resethelp", "pref-reset-defaults-desc"],
  ];
  for (const [suffix, l10nKey] of helpTooltips) {
    const el = doc.getElementById(
      `zotero-prefpane-${config.addonRef}-${suffix}`,
    ) as HTMLElement | null;
    if (el) {
      const tip = getString(l10nKey);
      el.setAttribute("title", tip);
      el.setAttribute("tooltiptext", tip);
    }
  }

  /**
   * The source list for smart translation.
   *
   * A checkbox per source, saved to `provider.auto.enabled`. "Probe and keep only
   * working sources" turns the probe result into the selection, which is the
   * workflow the user asked for: test first, then tick what answered.
   */
  bindCommand(doc, "providerconfig", () => {
    const panel = doc.getElementById(
      `zotero-prefpane-${config.addonRef}-providerlist`,
    ) as HTMLElement | null;
    if (!panel) {
      return;
    }
    if (panel.hidden) {
      buildProviderChecklist(doc, panel);
      panel.hidden = false;
      return;
    }
    panel.hidden = true;
  });

  // Initial status line.
  void (async () => {
    if (!hasApiKey()) {
      setApiKeyStatus(win, "pref-api-key-empty", "info");
      return;
    }
    // Reading it also proves it can still be decrypted.
    try {
      await getApiKey();
      setApiKeyStatus(
        win,
        isSecureStorageAvailable()
          ? "pref-api-key-saved"
          : "pref-api-key-saved-plain",
        isSecureStorageAvailable() ? "info" : "warn",
      );
    } catch {
      setApiKeyStatus(win, "pref-api-key-undecryptable", "warn");
    }
  })();
}

function setApiKeyStatus(
  win: Window,
  messageId: Parameters<typeof getString>[0],
  kind: "info" | "warn",
  extra?: string,
): void {
  setStatusText(
    win,
    "keystatus",
    extra ? `${getString(messageId)} ${extra}` : getString(messageId),
    kind,
  );
}

/** Writes a raw, possibly multi-line, status line into a pane element. */
function setStatusText(
  win: Window,
  suffix: string,
  text: string,
  kind: "info" | "warn",
): void {
  const doc = getDocument(win);
  const status = doc?.querySelector<HTMLElement>(
    `#zotero-prefpane-${config.addonRef}-${suffix}`,
  );
  if (!status) {
    return;
  }
  status.textContent = text;
  status.style.whiteSpace = "pre-line";
  status.style.color = kind === "warn" ? "var(--tag-red, #c0392b)" : "";
}

/** One line per source, then a summary line. */
function formatProbeResults(results: ProbeResult[]): string {
  const lines = results.map((result) =>
    getString(
      result.available ? "pref-provider-line-ok" : "pref-provider-line-fail",
      {
        args: {
          label: result.label,
          ms: result.ms,
          detail: result.detail,
        },
      },
    ),
  );
  lines.push(
    getString("pref-provider-summary", {
      args: {
        ok: results.filter((result) => result.available).length,
        total: results.length,
      },
    }),
  );
  return lines.join("\n");
}

function bindCommand(doc: Document, suffix: string, handler: () => void): void {
  const id = `zotero-prefpane-${config.addonRef}-${suffix}`;
  const element = doc.querySelector<HTMLElement>(`#${id}`);
  if (!element) {
    logger.warn(MODULE, `pane element not found: ${id}`);
    return;
  }
  if (element.getAttribute(BOUND_ATTR) === "true") {
    return;
  }
  element.setAttribute(BOUND_ATTR, "true");
  element.addEventListener("command", handler);
}

/**
 * Builds the source checklist for smart translation.
 *
 * Checked sources are the ones smart translation may use; the preference holds
 * them as a comma-separated list, and an empty list means "every source". The
 * probe button is right here because the useful workflow is: test, then keep the
 * ones that answered.
 */
function buildProviderChecklist(doc: Document, panel: HTMLElement): void {
  const prefKey = `${config.prefsPrefix}.provider.auto.enabled`;
  const saved = String(Zotero.Prefs.get(prefKey, true) ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const enabled = new Set(saved);
  const useAll = enabled.size === 0;

  panel.replaceChildren();
  const title = doc.createXULElement("label") as HTMLElement;
  title.setAttribute("value", getString("pref-provider-configure-title"));
  panel.append(title);

  const boxes = new Map<string, HTMLInputElement>();
  for (const descriptor of PROVIDER_DESCRIPTORS) {
    const row = doc.createXULElement("hbox") as HTMLElement;
    row.setAttribute("align", "center");
    const box = doc.createXULElement("checkbox") as unknown as HTMLInputElement;
    box.setAttribute("label", descriptor.label);
    box.checked = useAll || enabled.has(descriptor.id);
    box.addEventListener("command", () => {
      // A XUL checkbox flips itself before "command" fires; prevent unchecking
      // the last remaining source so UI state and persisted preference stay aligned.
      const checkedCount = [...boxes.values()].filter((b) => b.checked).length;
      if (checkedCount === 0) {
        box.checked = true;
        status.textContent = getString("pref-provider-config-empty");
        return;
      }
      saveSelection();
    });
    boxes.set(descriptor.id, box);
    row.append(box);
    panel.append(row);
  }

  const actions = doc.createXULElement("hbox") as HTMLElement;
  const probeButton = doc.createXULElement("button") as HTMLElement;
  probeButton.setAttribute("label", getString("pref-provider-config-probe"));
  probeButton.addEventListener("command", () => {
    void (async () => {
      const results = await probeAllProviders();
      const working = new Set(
        results.filter((result) => result.available).map((r) => r.providerId),
      );
      let checked = 0;
      for (const [id, box] of boxes) {
        const available = working.has(id);
        box.checked = available;
        box.disabled = false;
        if (available) {
          checked++;
        }
      }
      saveSelection();
      status.textContent = getString("pref-provider-config-saved", {
        args: { count: checked },
      });
    })();
  });
  actions.append(probeButton);
  panel.append(actions);

  const status = doc.createXULElement("description") as HTMLElement;
  status.setAttribute("class", "pref-description");
  panel.append(status);

  function saveSelection(): void {
    const ids = [...boxes.entries()]
      .filter(([, box]) => box.checked)
      .map(([id]) => id);
    if (!ids.length) {
      status.textContent = getString("pref-provider-config-empty");
      return;
    }
    Zotero.Prefs.set(prefKey, ids.join(","), true);
    status.textContent = getString("pref-provider-config-saved", {
      args: { count: ids.length },
    });
  }
}

/**
 * Restores the plugin defaults.
 *
 * `Zotero.Prefs.clear()` removes the user value so the default declared in the
 * addon's prefs.js takes effect again; the pane is then reloaded so every bound
 * control reflects the new state. Translation caches are intentionally not
 * touched here - they are removed from the cache section in stage 6.
 */
export const RESETTABLE_PREFS = [
  "enable",
  "api.baseUrl",
  "api.model",
  "translate.provider",
  "translate.targetLang",
  "translate.sourceLang",
  "translate.systemPrompt",
  "translate.translateReferences",
  "translate.thinkingEnabled",
  "translate.reasoningEffort",
  "translate.glossaryCsv",
  "translate.auto",
  "ai.autoSummary",
  "provider.auto.order",
  "provider.auto.enabled",
  "provider.google.endpoint",
  "provider.libretranslate.endpoint",
  "provider.mtranserver.endpoint",
  "provider.deeplx.endpoint",
  "provider.lingva.endpoint",
  "provider.mymemory.email",
  "provider.deepl.key",
  "provider.microsoft.key",
  "provider.microsoft.region",
  "provider.google.key",
  "provider.baidu.appid",
  "provider.baidu.key",
  "provider.youdaoapi.appkey",
  "provider.youdaoapi.secret",
  "mt.chunkChars",
  "mt.minIntervalMs",
  "mt.probeTimeoutMs",
  "perf.concurrency",
  "perf.timeoutMs",
  "perf.maxRetries",
  "perf.segmentMaxChars",
  "perf.contextMaxChars",
  "prefetch.enabled",
  "prefetch.radius",
  "cache.enabled",
  "stats.metric",
  "stats.target",
  "ui.logLines",
  "ui.readerMode",
  "ui.readerSplit",
  "reader.selectionPopup",
] as const;

function resetToDefaults(win: Window): void {
  for (const key of RESETTABLE_PREFS) {
    clearPref(key);
  }
  logger.info(MODULE, "preferences restored to defaults");

  new ztoolkit.ProgressWindow(getString("prefs-title"), {
    closeOnClick: true,
    closeTime: -1,
  })
    .createLine({
      text: getString("reset-done"),
      type: "success",
      progress: 100,
    })
    .show()
    .startCloseTimer(6000);

  win.setTimeout(() => {
    win.location.reload();
  }, 400);
}

/**
 * Prints the cache size, and the usage counters, under the maintenance buttons.
 *
 * Both are read from disk/preferences on demand - the settings pane is opened
 * rarely, so there is nothing to gain from caching them for the UI.
 */
async function showCacheStatus(win: Window): Promise<void> {
  try {
    const stats = await cacheStats();
    setStatusText(
      win,
      "cachestatus",
      getString("pref-cache-status", {
        args: {
          entries: String(stats.entries),
          size: `${Math.max(1, Math.round(stats.bytes / 1024))} KB`,
        },
      }),
      "info",
    );
  } catch (error) {
    setStatusText(
      win,
      "cachestatus",
      error instanceof Error ? error.message : String(error),
      "warn",
    );
  }
}

function showUsageStatus(win: Window): void {
  const usage = getUsage();
  const providers = Object.entries(usage.providers)
    .sort((a, b) => b[1].chars - a[1].chars)
    .slice(0, 5)
    .map(([id, entry]) => `${id} ${entry.chars}`)
    .join("，");
  setStatusText(
    win,
    "usagestatus",
    `${usage.totalChars} chars / ${usage.totalRequests} requests` +
      (providers ? ` (${providers})` : ""),
    "info",
  );
}
