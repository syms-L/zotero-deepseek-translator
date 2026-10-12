/**
 * Prepares the module global that pdf.js will be evaluated in.
 *
 * Why this file exists: `ChromeUtils.importESModule()` evaluates a module in its
 * own module global, which is NOT the calling add-on's sandbox global. Setting
 * `navigator` / `document` on the sandbox therefore has no effect on pdf.js -
 * confirmed by experiment (the assignments succeeded and pdf.js still threw
 * `ReferenceError: navigator is not defined`).
 *
 * This module is imported *before* pdf.js by dsat-pdfjs-boot.mjs, so its
 * side effects land on the same global that pdf.js sees.
 *
 * pdf.js is written for a page context: it reads `navigator`, and it
 * feature-detects a handful of DOM constructors. The add-on's module global is
 * not a window, so those are provided here. `document` is an inert HTML
 * document, which gives pdf.js real HTML elements (e.g. a real
 * HTMLCanvasElement from createElement("canvas")) without touching the live
 * Zotero window.
 */

/**
 * Note: a plugin-owned module cannot import Firefox's internal modules
 * (`ChromeUtils.importESModule("resource://gre/modules/Services.sys.mjs")`
 * fails with "Failed to load ..."), so the window is obtained from globals that
 * are already present in this scope instead.
 */
const win = (() => {
  try {
    if (typeof Zotero !== "undefined" && Zotero?.getMainWindow) {
      return Zotero.getMainWindow();
    }
  } catch {
    /* fall through */
  }
  try {
    if (typeof Services !== "undefined" && Services?.wm) {
      return Services.wm.getMostRecentWindow("navigator:browser");
    }
  } catch {
    /* fall through */
  }
  return null;
})();

const define = (name, value) => {
  if (value === undefined || globalThis[name] !== undefined) {
    return;
  }
  globalThis[name] = value;
};

if (win) {
  const nav = win.navigator;
  define("navigator", {
    userAgent: nav.userAgent,
    platform: nav.platform,
    language: nav.language,
    languages: Array.from(nav.languages ?? []),
    hardwareConcurrency: nav.hardwareConcurrency ?? 4,
    maxTouchPoints: 0,
    vendor: nav.vendor ?? "",
    onLine: true,
  });
  for (const name of [
    "DOMMatrix",
    "DOMMatrixReadOnly",
    "DOMPoint",
    "DOMRect",
    "DOMRectReadOnly",
    "Path2D",
    "ImageData",
    "OffscreenCanvas",
    "Image",
    "Blob",
    "URL",
    "URLSearchParams",
    "XMLHttpRequest",
    "structuredClone",
  ]) {
    define(name, win[name]);
  }

  // Deliberately a document *without* `fonts`: pdf.js then reports the FontFace
  // API as unsupported and the renderer falls back to drawing glyph outlines as
  // paths (see disableFontFace in pdf-renderer.ts). Handing it the main
  // window's FontFaceSet looked right but produced garbled text, because the
  // canvas pdf.js draws into belongs to a different document.
  define(
    "document",
    win.document.implementation.createHTMLDocument("deepseek-translator-pdfjs"),
  );
}
