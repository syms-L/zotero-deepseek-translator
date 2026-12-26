import { config } from "../../package.json";
import { probeAllProviders } from "../adapters/dispatcher";
import { ensureDocument } from "../core/document-service";
import { getDocument } from "../core/document-service";
import { logger } from "../core/logger";
import { translatePage } from "../core/translation-service";
import { getString } from "../utils/locale";
import { getPageImageCount } from "../adapters/pdf-renderer";
import { openWorkspace } from "../integration/workspace-manager";
import { clearApiKey, getApiKey, setApiKey } from "../storage/credential-store";

/**
 * Development-only verification harness.
 *
 * Why this exists: the riskiest part of stage 2 is not the code, it is the
 * assumption that `PDFWorker.getFullText()` splits into exactly one chunk per
 * page and that a tab-based workspace really renders. Both can only be checked
 * against a real PDF in a real Zotero, and the automated test runner available
 * at this point (zotero-plugin-scaffold's) never reaches its test phase in this
 * environment. This harness lets a development build do that check headlessly
 * and write the result to the debug log.
 *
 * It is inert in production builds: the first statement returns unless
 * `__env__` is "development", and it does nothing unless the debug preferences
 * below are set. Nothing here ships behaviour to users.
 *
 * Usage (development build only):
 *   Zotero.Prefs.set('extensions.zotero.deepseek-translator.debug.importPdf', <path>, true)
 *   Zotero.Prefs.set('extensions.zotero.deepseek-translator.debug.openWorkspaceOnStartup', true, true)
 */

const MODULE = "dev-verify";
const PREF_IMPORT_PDF = `${config.prefsPrefix}.debug.importPdf`;
const PREF_ATTACHMENT_ID = `${config.prefsPrefix}.debug.attachmentID`;
const PREF_OPEN_WORKSPACE = `${config.prefsPrefix}.debug.openWorkspaceOnStartup`;
const PREF_TRANSLATE = `${config.prefsPrefix}.debug.translatePageOnStartup`;
const PREF_ANALYSE = `${config.prefsPrefix}.debug.analysePages`;
const PREF_KEY_ROUNDTRIP = `${config.prefsPrefix}.debug.testKeyStorage`;
const PREF_PAGE_INDEX = `${config.prefsPrefix}.debug.translatePageIndex`;
const PREF_DUMP_GEOMETRY = `${config.prefsPrefix}.debug.dumpPageGeometry`;
const PREF_TEST_SYNC = `${config.prefsPrefix}.debug.testSyncScroll`;
const PREF_PROBE_SOURCES = `${config.prefsPrefix}.debug.probeSources`;

export async function runDevVerification(): Promise<void> {
  if (__env__ !== "development") {
    return;
  }

  try {
    const attachmentID = await resolveTargetAttachment();
    if (!attachmentID) {
      return;
    }
    await verifyAttachment(attachmentID);
  } catch (error) {
    logger.error(
      MODULE,
      `verification failed: ${
        error instanceof Error ? `${error.name}: ${error.message}` : error
      }`,
    );
  }
}

async function resolveTargetAttachment(): Promise<number | null> {
  const importPath = readStringPref(PREF_IMPORT_PDF);
  if (importPath) {
    const attachments = Zotero as unknown as {
      Attachments: DsatAttachmentsApi;
    };
    const item = await attachments.Attachments.importFromFile({
      file: importPath,
      libraryID: Zotero.Libraries.userLibraryID,
    });
    Zotero.Prefs.clear(PREF_IMPORT_PDF, true);
    logger.info(
      MODULE,
      `imported ${importPath} as attachment id=${item.id} key=${item.libraryKey}`,
    );
    return item.id;
  }

  const configured = readStringPref(PREF_ATTACHMENT_ID);
  if (configured) {
    const parsed = Number.parseInt(configured, 10);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

async function verifyAttachment(attachmentID: number): Promise<void> {
  const startedAt = Date.now();
  const document_ = await ensureDocument(attachmentID);
  const report = document_.extraction;

  logger.info(
    MODULE,
    `VERIFY attachment=${document_.attachmentKey} id=${attachmentID} ` +
      `pages=${document_.pageCount} strategy=${report.strategy} ` +
      `totalPages=${report.totalPages} extractedPages=${report.extractedPages} ` +
      `blank=${report.blankPages.length} repeatedLines=${report.repeatedLines.length} ` +
      `segments=${document_.pages.reduce((sum, page) => sum + page.segments.length, 0)} ` +
      `ms=${Date.now() - startedAt}`,
  );

  for (const page of document_.pages.slice(0, 12)) {
    logger.info(
      MODULE,
      `VERIFY page=${page.pageIndex + 1}/${document_.pageCount} ` +
        `chars=${page.text.length} segments=${page.segments.length} ` +
        `hash=${page.textHash} sample="${page.text.slice(0, 110).replace(/\s+/g, " ")}"`,
    );
  }
  if (document_.pages.length > 12) {
    const lastPage = document_.pages[document_.pages.length - 1];
    logger.info(
      MODULE,
      `VERIFY page=${lastPage.pageIndex + 1}/${document_.pageCount} ` +
        `chars=${lastPage.text.length} segments=${lastPage.segments.length} ` +
        `sample="${lastPage.text.slice(0, 110).replace(/\s+/g, " ")}"`,
    );
  }
  for (const warning of report.warnings) {
    logger.warn(MODULE, `VERIFY warning: ${warning}`);
  }
  if (report.repeatedLines.length) {
    logger.info(
      MODULE,
      `VERIFY repeated lines: ${report.repeatedLines.join(" | ")}`,
    );
  }

  // Independent of the workspace: the source probe and the localization check
  // only need the plugin, so they run even when no tab is opened.
  logLocalizationProbe();
  if (readBooleanPref(PREF_PROBE_SOURCES)) {
    await probeSources();
  }

  if (!readBooleanPref(PREF_OPEN_WORKSPACE)) {
    return;
  }

  const opened = await openWorkspace(attachmentID);
  logger.info(MODULE, `VERIFY openWorkspace -> ${opened}`);
  // Give the view time to load pdf.js and paint the first page.
  await Zotero.Promise.delay(6000);
  await navigateWorkspaceTo(readPageIndex());
  logWorkspaceDom(attachmentID);
  await logItemPaneLayout(attachmentID);

  if (readBooleanPref(PREF_TRANSLATE)) {
    await translatePageAndReport(attachmentID, readPageIndex());
  }

  if (readBooleanPref(PREF_ANALYSE)) {
    await analysePages(attachmentID);
  }

  if (readBooleanPref(PREF_KEY_ROUNDTRIP)) {
    await testKeyStorage();
  }

  if (readBooleanPref(PREF_DUMP_GEOMETRY)) {
    dumpPageGeometry(attachmentID, readPageIndex());
  }

  dumpSegmentTranslations(attachmentID, readPageIndex());

  if (readBooleanPref(PREF_TEST_SYNC)) {
    await verifySyncScroll(attachmentID);
  }
}

/**
 * Formats the strings the UI builds at runtime.
 *
 * A message that is not in a loaded bundle formats to its own id, which is how
 * the provider test list once read `deepseek-translator-pref-provider-line-ok`
 * nine times. Printing them proves the bundles are loaded and the arguments
 * interpolate, neither of which a static check can see.
 */
function logLocalizationProbe(): void {
  const sample = getString("pref-provider-line-ok", {
    args: { label: "Google", ms: 42, detail: "ok" },
  });
  const summary = getString("pref-provider-summary", {
    args: { ok: 2, fail: 1, total: 3 },
  });
  const usage = getString("item-stats-summary-chars", {
    args: { chars: "1,234" },
  });
  logger.info(MODULE, `VERIFY i18n: "${sample}"`);
  logger.info(MODULE, `VERIFY i18n: "${summary}"`);
  logger.info(MODULE, `VERIFY i18n: "${usage}"`);
}

/**
 * Probes every translation source and prints one line per source.
 *
 * "Which of these actually work from here?" is the question the free sources
 * raise, and it can only be answered by calling them: several are blocked in
 * some networks, and a few answer with an error page and status 200, which the
 * response validator (and therefore this report) now catches.
 */
async function probeSources(): Promise<void> {
  const results = await probeAllProviders();
  for (const result of results) {
    logger.info(
      MODULE,
      `VERIFY source ${result.providerId}: ` +
        `${result.available ? "可用" : "不可用"} (${result.ms} ms) - ${result.detail}`,
    );
  }
}

/**
 * Checks that scrolling one pane mirrors the other and then *stops*.
 *
 * The reported bug was that the panes kept nudging each other: `scrollTop = x`
 * fires its scroll event after the handler returns, so a boolean "I am syncing"
 * flag is already false again, the mirrored write is treated as user input, and
 * the two panes trade positions forever. This scrolls the original pane the way
 * the wheel would, then samples both panes twice: the second sample must be
 * identical to the first, or the workspace is still drifting on its own.
 */
async function verifySyncScroll(attachmentID: number): Promise<void> {
  const doc = Zotero.getMainWindow()?.document;
  const container = doc?.getElementById(
    `${config.addonRef}-ws-${attachmentID}`,
  );
  const sourceBody = container?.querySelector<HTMLElement>(
    ".dsat-ws-pane-body-pdf",
  );
  const targetBody = container?.querySelector<HTMLElement>(
    ".dsat-ws-pane-body:not(.dsat-ws-pane-body-pdf)",
  );
  const toggle = container?.querySelector<HTMLInputElement>(
    ".dsat-ws-sync-input",
  );
  if (!sourceBody || !targetBody || !toggle) {
    logger.error(MODULE, "VERIFY sync scroll: workspace parts not found");
    return;
  }
  toggle.checked = true;
  // The add-on sandbox has no global `Event` constructor; a document-made one
  // works and is what a real click would produce.
  const change = doc.createEvent("Event");
  change.initEvent("change", true, false);
  toggle.dispatchEvent(change);
  await Zotero.Promise.delay(150);

  sourceBody.scrollTop = Math.min(
    200,
    Math.max(0, sourceBody.scrollHeight - sourceBody.clientHeight),
  );
  await Zotero.Promise.delay(400);
  const first = {
    source: sourceBody.scrollTop,
    target: targetBody.scrollTop,
  };
  await Zotero.Promise.delay(600);
  const second = {
    source: sourceBody.scrollTop,
    target: targetBody.scrollTop,
  };
  const mirrored =
    first.target > 0 || sourceBody.scrollHeight <= sourceBody.clientHeight;
  const stable =
    Math.abs(second.source - first.source) < 1 &&
    Math.abs(second.target - first.target) < 1;
  logger.info(
    MODULE,
    `VERIFY sync scroll: mirrored=${mirrored} stable=${stable} ` +
      `source=${first.source.toFixed(1)}->${second.source.toFixed(1)} ` +
      `target=${first.target.toFixed(1)}->${second.target.toFixed(1)}`,
  );
}

/** Prints the geometry the layout renderer works from. */
function dumpPageGeometry(attachmentID: number, pageIndex: number): void {
  const page = getDocument(attachmentID)?.pages[pageIndex];
  if (!page) {
    logger.error(MODULE, "VERIFY no page to dump");
    return;
  }
  logger.info(
    MODULE,
    `VERIFY geometry page ${pageIndex + 1}: size=${page.width.toFixed(1)}x${page.height.toFixed(1)} ` +
      `segments=${page.segments.length} images=${page.images.length}`,
  );
  const perColumn = new Map<number, number>();
  for (const segment of page.segments) {
    perColumn.set(segment.column, (perColumn.get(segment.column) ?? 0) + 1);
  }
  logger.info(
    MODULE,
    `VERIFY columns: ${[...perColumn.entries()].map(([c, n]) => `${c}=${n}`).join(" ")}`,
  );
  for (const segment of page.segments.slice(0, 18)) {
    logger.info(
      MODULE,
      `VERIFY block ${segment.ordinal} col=${segment.column} font=${segment.fontSize.toFixed(1)} ` +
        `x=${segment.rect.x.toFixed(1)} y=${segment.rect.y.toFixed(1)} ` +
        `w=${segment.rect.width.toFixed(1)} h=${segment.rect.height.toFixed(1)} ` +
        `"${segment.sourceText.slice(0, 30).replace(/\s+/g, " ")}"`,
    );
  }
}

/**
 * Prints source and translation for every segment of a page.
 *
 * The rendered page is the only artefact that shows whether the translation
 * landed somewhere sensible, and the layer underneath it is the layout the text
 * was drawn from. When a page looks wrong, the first question is always whether
 * the model returned something odd (a duplicated sentence, an empty string) or
 * whether the layout drew the right text in the wrong place, and this answers it
 * without guessing.
 */
function dumpSegmentTranslations(
  attachmentID: number,
  pageIndex: number,
): void {
  const page = getDocument(attachmentID)?.pages[pageIndex];
  if (!page) {
    return;
  }
  for (const segment of page.segments) {
    logger.info(
      MODULE,
      `VERIFY seg ${segment.ordinal} col=${segment.column} ${segment.kind} ` +
        `x=${segment.rect.x.toFixed(1)} y=${segment.rect.y.toFixed(1)} ` +
        `w=${segment.rect.width.toFixed(1)} h=${segment.rect.height.toFixed(1)} ` +
        `status=${segment.status} src="${segment.sourceText
          .slice(0, 64)
          .replace(/\s+/g, " ")}" -> "${(segment.targetText ?? "")
          .slice(0, 96)
          .replace(/\s+/g, " ")}"`,
    );
  }
}

/**
 * Moves the workspace to a page by pressing its "next page" button, so the
 * exported canvas shows the page that is actually being examined.
 */
async function navigateWorkspaceTo(pageIndex: number): Promise<void> {
  if (pageIndex <= 0) {
    return;
  }
  const doc = Zotero.getMainWindow()?.document;
  const buttons = doc?.querySelectorAll(".dsat-ws-nav");
  const next = buttons?.[1] as HTMLElement | undefined;
  if (!next) {
    logger.warn(MODULE, "VERIFY next-page button not found");
    return;
  }
  for (let i = 0; i < pageIndex; i++) {
    next.click();
    await Zotero.Promise.delay(700);
  }
  logger.info(MODULE, `VERIFY navigated to page ${pageIndex + 1}`);
}

function readPageIndex(): number {
  const raw = readStringPref(PREF_PAGE_INDEX);
  const parsed = raw ? Number.parseInt(raw, 10) : 0;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

/**
 * Round-trips a dummy value through the credential store to prove that
 * encryption and decryption actually work on this machine. The capability check
 * only proves the API exists; this proves the keystore is usable.
 */
async function testKeyStorage(): Promise<void> {
  const probe = `probe-${Date.now()}`;
  try {
    const stored = await setApiKey(probe);
    const raw = Zotero.Prefs.get(`${config.prefsPrefix}.api.key`, true);
    const readBack = await getApiKey();
    logger.info(
      MODULE,
      `VERIFY key storage: encrypted=${stored.encrypted} ` +
        `prefix=${typeof raw === "string" ? raw.slice(0, 6) : "?"} ` +
        `roundTrip=${readBack === probe}`,
    );
  } catch (error) {
    logger.error(
      MODULE,
      `VERIFY key storage failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  } finally {
    clearApiKey();
  }
}

/**
 * Reports how the page model classifies each page (prose vs formula, image
 * count) and then translates the page that has the most formulas - the case the
 * formula handling exists for.
 */
async function analysePages(attachmentID: number): Promise<void> {
  const document_ = await ensureDocument(attachmentID);
  let bestPage = 0;
  let bestFormulas = -1;
  const limit = Math.min(document_.pageCount, 20);
  for (let pageIndex = 0; pageIndex < limit; pageIndex++) {
    const page = document_.pages[pageIndex];
    const formulas = page.segments.filter((s) => s.kind === "formula").length;
    let images = 0;
    try {
      images = await getPageImageCount(attachmentID, pageIndex);
      page.imageCount = images;
    } catch {
      images = -1;
    }
    logger.info(
      MODULE,
      `VERIFY page ${pageIndex + 1}: segments=${page.segments.length} ` +
        `formulas=${formulas} images=${images}`,
    );
    if (formulas > bestFormulas) {
      bestFormulas = formulas;
      bestPage = pageIndex;
    }
  }
  logger.info(
    MODULE,
    `VERIFY page with most formulas: ${bestPage + 1} (${bestFormulas})`,
  );
  await translatePageAndReport(attachmentID, bestPage);
}

/**
 * Translates page 1 with the real provider and logs what came back, including
 * how formulas and images were classified. This is the only way to verify the
 * HTTP path, the error mapping and the prompt end to end.
 */
async function translatePageAndReport(
  attachmentID: number,
  pageIndex: number,
): Promise<void> {
  logger.info(MODULE, `VERIFY translation starting for page ${pageIndex + 1}`);
  try {
    const progress = await translatePage(attachmentID, pageIndex, {
      onProgress: (p) =>
        logger.debug(
          MODULE,
          `VERIFY progress done=${p.done}/${p.total} failed=${p.failed} running=${p.running}` +
            (p.error ? ` error=${p.error.code}` : ""),
        ),
    });
    logger.info(
      MODULE,
      `VERIFY translation finished done=${progress.done}/${progress.total} failed=${progress.failed}` +
        (progress.error
          ? ` error=${progress.error.code} (${progress.error.message})`
          : ""),
    );
  } catch (error) {
    logger.error(
      MODULE,
      `VERIFY translation threw: ${
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      }`,
    );
    return;
  }

  const document_ = getDocument(attachmentID);
  const page = document_?.pages[pageIndex];
  if (!page) {
    return;
  }
  const formulas = page.segments.filter((s) => s.kind === "formula");
  logger.info(
    MODULE,
    `VERIFY segments=${page.segments.length} formulas=${formulas.length} ` +
      `images=${page.imageCount ?? "?"} pageStatus=${page.status}`,
  );
  for (const segment of page.segments.slice(0, 5)) {
    logger.info(
      MODULE,
      `VERIFY segment kind=${segment.kind} status=${segment.status} ` +
        `src="${segment.sourceText.slice(0, 55).replace(/\s+/g, " ")}" -> ` +
        `"${(segment.targetText ?? "").slice(0, 80).replace(/\s+/g, " ")}"`,
    );
  }
  for (const formula of formulas.slice(0, 3)) {
    logger.info(
      MODULE,
      `VERIFY formula kept verbatim: "${formula.sourceText.slice(0, 70).replace(/\s+/g, " ")}"`,
    );
  }
  // Let the coalesced redraw happen, then export the layout-matched page.
  await Zotero.Promise.delay(900);
  const targetCanvas = Zotero.getMainWindow()?.document.querySelector(
    ".dsat-ws-pane-target canvas",
  ) as HTMLCanvasElement | null;
  if (targetCanvas) {
    await saveCanvas(targetCanvas, "verify-translated.png");
  } else {
    logger.error(MODULE, "VERIFY translated canvas missing");
  }
}

async function saveCanvas(
  canvas: HTMLCanvasElement,
  fileName: string,
): Promise<void> {
  try {
    const base64 = canvas
      .toDataURL("image/png")
      .replace(/^data:image\/png;base64,/, "");
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const path = `C:\\Users\\luo\\Desktop\\zetero插件\\${fileName}`;
    await IOUtils.write(path, bytes);
    logger.info(
      MODULE,
      `VERIFY saved ${fileName} (${canvas.width}x${canvas.height})`,
    );
  } catch (error) {
    logger.warn(
      MODULE,
      `VERIFY could not save ${fileName}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Measures the item pane sections after selecting the item.
 *
 * A user report showed two plugins' sections drawn on top of each other. Height
 * numbers (section box vs. its own body scrollHeight) tell whether the
 * overlapping content belongs to us.
 */
async function logItemPaneLayout(attachmentID: number): Promise<void> {
  const win = Zotero.getMainWindow();
  const doc = win?.document;
  if (!win || !doc) {
    return;
  }
  const zoteroPane = (
    win as unknown as {
      ZoteroPane?: { selectItem?: (itemID: number) => void };
    }
  ).ZoteroPane;
  try {
    zoteroPane?.selectItem?.(attachmentID);
  } catch (error) {
    logger.warn(
      MODULE,
      "VERIFY could not select the item for the layout check",
    );
  }
  await Zotero.Promise.delay(2000);

  const sections = doc.querySelectorAll("[data-pane]");
  logger.info(MODULE, `VERIFY item pane sections: ${sections.length}`);
  sections.forEach((section: Element) => {
    const pane = section.getAttribute("data-pane") ?? "?";
    const rect = section.getBoundingClientRect();
    const body = section.querySelector(
      '[data-type="body"]',
    ) as HTMLElement | null;
    logger.info(
      MODULE,
      `VERIFY section pane="${pane}" tag=${section.tagName} ` +
        `top=${Math.round(rect.top)} height=${Math.round(rect.height)} ` +
        `bodyClient=${body?.clientHeight ?? -1} bodyScroll=${body?.scrollHeight ?? -1} ` +
        `isOurs=${pane.includes("deepseek-translator")}` +
        (pane.includes("deepseek-translator")
          ? ` style="${(section as HTMLElement).style.cssText}" ` +
            `bodyStyle="${body?.style.cssText ?? ""}"`
          : ""),
    );
  });
}

function logWorkspaceDom(attachmentID: number): void {
  const win = Zotero.getMainWindow();
  const container = win?.document?.getElementById(
    `${config.addonRef}-ws-${attachmentID}`,
  );
  if (!container) {
    logger.error(
      MODULE,
      `VERIFY workspace container not found in the tab deck`,
    );
    return;
  }

  // Stylesheet diagnostics: a <link> that is missing, in the wrong namespace or
  // simply not loaded produces a structurally correct but unstyled workspace,
  // which cannot be told apart from the DOM structure alone.
  const styleElement = win?.document?.getElementById(
    `${config.addonRef}-styles`,
  ) as HTMLLinkElement | null;
  const sheet = styleElement?.sheet as CSSStyleSheet | null | undefined;
  logger.info(
    MODULE,
    `VERIFY stylesheet tag=${styleElement?.tagName ?? "missing"} ` +
      `ns=${styleElement?.namespaceURI ?? "-"} ` +
      `rel=${styleElement?.getAttribute("rel") ?? "-"} ` +
      `sheet=${sheet ? "loaded" : "null"} ` +
      `rules=${sheet?.cssRules.length ?? -1} ` +
      `docSheets=${win?.document?.styleSheets.length ?? -1}`,
  );

  const root = container.querySelector(".dsat-workspace");
  const query = (selector: string) => container.querySelector(selector);

  // Is a real PDF page on screen? Count non-white pixels rather than trusting
  // the canvas element's presence: an empty canvas has the right size too.
  const canvas = container.querySelector(
    ".dsat-ws-page-canvas",
  ) as HTMLCanvasElement | null;
  if (canvas) {
    let sampled = 0;
    let inked = 0;
    try {
      const context = canvas.getContext(
        "2d",
      ) as unknown as CanvasRenderingContext2D | null;
      // Sample rows spread over the whole page: a single row can land in the
      // whitespace between two lines and wrongly suggest a blank render.
      for (let step = 1; step <= 9; step++) {
        const y = Math.floor((canvas.height * step) / 10);
        const row = context?.getImageData(0, y, canvas.width, 1).data;
        if (!row) {
          continue;
        }
        for (let i = 0; i < row.length; i += 4) {
          sampled++;
          if (row[i] < 200 || row[i + 1] < 200 || row[i + 2] < 200) {
            inked++;
          }
        }
      }
    } catch (error) {
      logger.warn(
        MODULE,
        `VERIFY canvas could not be sampled: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    logger.info(
      MODULE,
      `VERIFY canvas width=${canvas.width} height=${canvas.height} ` +
        `cssWidth=${canvas.style.width} ` +
        `sampledPixels=${sampled} inkedPixels=${inked}`,
    );
    // Save the rendered page so a human (or the agent) can check legibility: ink
    // counts cannot tell correct text from a page full of wrong glyphs.
    void saveCanvasScreenshot(canvas, "verify-page.png");
  } else {
    logger.error(MODULE, "VERIFY canvas element missing from the source pane");
  }

  async function saveCanvasScreenshot(
    canvas: HTMLCanvasElement,
    fileName: string,
  ): Promise<void> {
    try {
      const dataUrl = canvas.toDataURL("image/png");
      const base64 = dataUrl.replace(/^data:image\/png;base64,/, "");
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const path = `C:\\Users\\luo\\Desktop\\zetero插件\\${fileName}`;
      await IOUtils.write(path, bytes);
      logger.info(MODULE, `VERIFY saved rendered page to ${path}`);
    } catch (error) {
      logger.warn(
        MODULE,
        `VERIFY could not save the rendered page: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  const panes = container.querySelector(".dsat-ws-panes") as HTMLElement | null;
  const paneNodes = container.querySelectorAll<HTMLElement>(".dsat-ws-pane");
  if (win && panes && paneNodes.length) {
    const panesStyle = win.getComputedStyle(panes);
    if (panesStyle) {
      logger.info(
        MODULE,
        `VERIFY layout panes.display=${panesStyle.display} ` +
          `panes.flexDirection=${panesStyle.flexDirection} ` +
          `panes.width=${panes.clientWidth} ` +
          `pane1.display=${win.getComputedStyle(paneNodes[0])?.display ?? "?"} ` +
          `pane1.width=${paneNodes[0].clientWidth} pane1.top=${paneNodes[0].offsetTop} ` +
          `pane2.top=${paneNodes[1]?.offsetTop ?? -1} ` +
          `pane2.width=${paneNodes[1]?.clientWidth ?? -1}`,
      );
    }
  }

  logger.info(
    MODULE,
    `VERIFY dom container=${container.tagName} ` +
      `root=${root ? root.tagName : "missing"} ` +
      `pageInput=${(query(".dsat-ws-page-input") as HTMLInputElement | null)?.value ?? "?"} ` +
      `pageLabel="${query(".dsat-ws-status")?.textContent ?? ""}" ` +
      `sourceParagraphs=${container.querySelectorAll(".dsat-ws-paragraph").length} ` +
      `sourceChars=${query(".dsat-ws-pane-source .dsat-ws-pane-body")?.textContent?.length ?? 0} ` +
      `targetSegments=${container.querySelectorAll(".dsat-ws-segment").length} ` +
      `status="${query(".dsat-ws-status-right")?.textContent ?? ""}"`,
  );
}

function readStringPref(name: string): string {
  try {
    const value = Zotero.Prefs.get(name, true);
    return typeof value === "string" ? value.trim() : "";
  } catch {
    return "";
  }
}

function readBooleanPref(name: string): boolean {
  try {
    return !!Zotero.Prefs.get(name, true);
  } catch {
    return false;
  }
}
