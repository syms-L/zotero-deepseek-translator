import { config } from "../../package.json";
import { logger } from "../core/logger";

/**
 * Renders PDF pages with a vendored pdf.js build.
 *
 * Why the plugin renders pages itself: Zotero 10 exposes no way for a plugin to
 * render a page or to obtain per-page text geometry (verified against the 10.0
 * sources - the PDF worker has `getPages`/`renderArea` internally but does not
 * register them as callable actions, and a plain <browser> pointing at the file
 * does not render it either). pdf.js is the only route to a faithful page, and
 * it also gives per-item text positions, which the later "translated page"
 * layout needs.
 *
 * Loading strategy: the vendored files are imported on demand with
 * `ChromeUtils.importESModule`, so pdf.js is parsed only when a workspace is
 * actually opened, not at Zotero start-up.
 *
 * pdf.js normally runs its parser in a Web Worker. From a privileged add-on
 * sandbox a worker URL is not dependable, so the "fake worker" path is used:
 * pdf.js looks for `globalThis.pdfjsWorker.WorkerMessageHandler` and runs the
 * parser on the main thread when it finds it. Page rendering always happened on
 * the main thread anyway.
 */

const MODULE = "pdf-renderer";

const VENDOR_BASE = `chrome://${config.addonRef}/content/vendor/pdfjs/`;
/**
 * Loaded instead of pdf.min.mjs directly: pdf.js runs in its own module global,
 * which the add-on sandbox cannot populate, so the boot module sets the
 * environment up in that global and then hands pdf.js over.
 */
const BOOT_URL = `chrome://${config.addonRef}/content/vendor/dsat-pdfjs-boot.mjs`;

interface PdfViewport {
  width: number;
  height: number;
}

interface PdfRenderTask {
  promise: Promise<void>;
}

interface PdfPageProxy {
  getViewport(params: { scale: number }): PdfViewport;
  getTextContent(): Promise<{
    items: Array<{
      str: string;
      transform: number[];
      width: number;
      height: number;
      fontName: string;
    }>;
  }>;
  getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }>;
  render(params: {
    canvasContext: CanvasRenderingContext2D;
    viewport: PdfViewport;
  }): PdfRenderTask;
  cleanup(): void;
}

interface PdfDocumentProxy {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPageProxy>;
  destroy(): Promise<void>;
}

interface PdfJsModule {
  version: string;
  OPS: Record<string, number>;
  Util: {
    transform(m1: number[], m2: number[]): number[];
    applyTransform(point: number[], matrix: number[]): number[];
  };
  getDocument(source: {
    data: Uint8Array;
    isEvalSupported?: boolean;
    useWorkerFetch?: boolean;
    disableFontFace?: boolean;
    cMapUrl?: string;
  }): { promise: Promise<PdfDocumentProxy> };
}

let pdfjs: PdfJsModule | null = null;
let pdfjsVersion = "unknown";

/** Documents are kept open per attachment so page flips do not re-parse. */
const openDocuments = new Map<number, Promise<PdfDocumentProxy>>();

function loadPdfJs(): PdfJsModule {
  if (pdfjs) {
    return pdfjs;
  }
  let module: PdfJsModule;
  try {
    const boot = ChromeUtils.importESModule(BOOT_URL) as unknown as {
      default: PdfJsModule;
    };
    module = boot.default;
  } catch (error) {
    logger.error(
      MODULE,
      `could not load pdf.js via ${BOOT_URL}: ${
        error instanceof Error ? error.stack : String(error)
      }`,
    );
    throw error;
  }
  pdfjsVersion = module.version;
  pdfjs = module;
  logger.info(MODULE, `pdf.js ${pdfjsVersion} loaded from the plugin bundle`);
  return module;
}

export function getPdfJsVersion(): string {
  return pdfjsVersion;
}

/** pdf.js OPS enum, resolved lazily with the rest of the library. */
export function getOps(): Record<string, number> {
  return loadPdfJs().OPS;
}

export function getOpenDocumentCount(): number {
  return openDocuments.size;
}

async function openDocument(attachmentID: number): Promise<PdfDocumentProxy> {
  const existing = openDocuments.get(attachmentID);
  if (existing) {
    return existing;
  }
  const pending = (async () => {
    const attachment = Zotero.Items.get(attachmentID);
    if (!attachment) {
      throw new Error(`No item with id ${attachmentID}`);
    }
    const path = await attachment.getFilePathAsync();
    if (!path) {
      throw new Error("The PDF file is not available");
    }
    const bytes = await IOUtils.read(path);
    const library = loadPdfJs();
    const startedAt = Date.now();
    const document = await library.getDocument({
      // A fresh copy: pdf.js may take ownership of the buffer.
      data: new Uint8Array(bytes),
      isEvalSupported: false,
      useWorkerFetch: false,
      // Render glyphs from their embedded outlines instead of installing web
      // fonts. The document pdf.js works with has no browsing context, so its
      // FontFace API cannot be used and every glyph otherwise degrades to a
      // fallback face - the page came out with the right layout and complete
      // gibberish text. Path rendering is slower but always correct.
      disableFontFace: true,
    }).promise;
    logger.info(
      MODULE,
      `opened ${attachment.libraryKey} with pdf.js ${pdfjsVersion}: ` +
        `${document.numPages} page(s) in ${Date.now() - startedAt} ms`,
    );
    return document;
  })();

  openDocuments.set(attachmentID, pending);
  try {
    return await pending;
  } catch (error) {
    openDocuments.delete(attachmentID);
    throw error;
  }
}

export interface RenderedPage {
  /** Internal 0-based page index that was rendered. */
  pageIndex: number;
  width: number;
  height: number;
  /** Scale applied to fit the requested width. */
  scale: number;
}

const MAX_CANVAS_EDGE = 4096;
const MAX_CANVAS_PIXELS = 12_000_000;

/**
 * Computes a zoom-adaptive backing-store DPR so pdf.js outline-rendered
 * equations and figures stay razor-sharp from 100% through 400% zoom without
 * exceeding Gecko's safe canvas memory envelope.
 */
export function computeAdaptiveRenderDpr(
  cssWidth: number,
  cssHeight: number,
  windowDpr: number,
  maxDevicePixelRatio = 3,
): number {
  const safeW = Math.max(1, cssWidth);
  const safeH = Math.max(1, cssHeight);
  const desired = Math.min(
    Math.max(2, maxDevicePixelRatio),
    Math.max(2.5, windowDpr * 1.5),
  );
  const edgeCap = Math.min(MAX_CANVAS_EDGE / safeW, MAX_CANVAS_EDGE / safeH);
  const pixelCap = Math.sqrt(MAX_CANVAS_PIXELS / (safeW * safeH));
  return Math.max(1, Math.min(desired, edgeCap, pixelCap));
}

/**
 * Renders one page into the given canvas, scaled to `targetWidth` CSS pixels
 * (device pixel ratio included) so the page fits its pane.
 */
export async function renderPageToCanvas(
  attachmentID: number,
  pageIndex: number,
  canvas: HTMLCanvasElement,
  targetWidth: number,
  maxDevicePixelRatio = 3,
): Promise<RenderedPage> {
  const document = await openDocument(attachmentID);
  if (pageIndex < 0 || pageIndex >= document.numPages) {
    throw new Error(
      `Page index ${pageIndex} is outside 0..${document.numPages - 1}`,
    );
  }
  const page = await document.getPage(pageIndex + 1);
  const base = page.getViewport({ scale: 1 });
  const windowDpr = Zotero.getMainWindow()?.devicePixelRatio || 1;
  const scale = targetWidth > 0 ? targetWidth / base.width : 1;
  const viewport = page.getViewport({ scale });
  const dpr = computeAdaptiveRenderDpr(
    viewport.width,
    viewport.height,
    windowDpr,
    maxDevicePixelRatio,
  );

  canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
  canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
  Object.assign(canvas.style, {
    width: `${Math.floor(viewport.width)}px`,
    height: `${Math.floor(viewport.height)}px`,
  });

  // zotero-types declares getContext() as returning nsISupports.
  const context = canvas.getContext("2d", {
    alpha: false,
  }) as unknown as CanvasRenderingContext2D | null;
  if (!context) {
    throw new Error("Could not get a 2D canvas context");
  }
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, viewport.width, viewport.height);

  await page.render({ canvasContext: context, viewport }).promise;

  logger.debug(
    MODULE,
    `rendered page ${pageIndex + 1} at ${Math.round(viewport.width)}x${Math.round(viewport.height)} (scale ${scale.toFixed(3)})`,
  );

  return {
    pageIndex,
    width: Math.floor(viewport.width),
    height: Math.floor(viewport.height),
    scale,
  };
}

export function releaseDocument(attachmentID: number): void {
  const pending = openDocuments.get(attachmentID);
  if (!pending) {
    return;
  }
  openDocuments.delete(attachmentID);
  void pending
    .then((document) => document.destroy())
    .catch(() => {
      /* the document may never have finished opening */
    });
}

/** Page count of an attachment; opens (and caches) the document if needed. */
export async function getPageCount(attachmentID: number): Promise<number> {
  const document = await openDocument(attachmentID);
  return document.numPages;
}

/**
 * Counts the raster images a page draws.
 *
 * Used to tell the reader that the translation pane cannot contain the figures -
 * the original page (left pane) shows them, the text pane states how many there
 * are instead of silently omitting them. Requires parsing the page, so it runs
 * once per page and only for pages the user opens.
 */
export async function getPageImageCount(
  attachmentID: number,
  pageIndex: number,
): Promise<number> {
  const document = await openDocument(attachmentID);
  if (pageIndex < 0 || pageIndex >= document.numPages) {
    return 0;
  }
  const page = await document.getPage(pageIndex + 1);
  const ops = await page.getOperatorList();
  const library = loadPdfJs();
  const imageOps = new Set(
    [
      library.OPS.paintImageXObject,
      library.OPS.paintInlineImageXObject,
      library.OPS.paintImageMaskXObject,
    ].filter((value) => typeof value === "number"),
  );
  let count = 0;
  for (const op of ops.fnArray) {
    if (imageOps.has(op)) {
      count++;
    }
  }
  logger.debug(
    MODULE,
    `page ${pageIndex + 1} of ${attachmentID} draws ${count} image(s)`,
  );
  return count;
}

/** Everything the block extractor needs to turn a page into geometry. */
export interface PdfPageHandle {
  page: PdfPageProxy;
  /** Page size in PDF points (scale 1). */
  width: number;
  height: number;
  /** pdf.js matrix helpers, so callers do not need their own copy. */
  util: PdfJsModule["Util"];
  /** Matrix that maps PDF user space to page space with y growing downwards. */
  viewportTransform: number[];
}

export async function getPageHandle(
  attachmentID: number,
  pageIndex: number,
): Promise<PdfPageHandle> {
  const document = await openDocument(attachmentID);
  if (pageIndex < 0 || pageIndex >= document.numPages) {
    throw new Error(`Page index ${pageIndex} is outside the document`);
  }
  const page = await document.getPage(pageIndex + 1);
  const library = loadPdfJs();
  const viewport = page.getViewport({ scale: 1 });
  return {
    page,
    width: viewport.width,
    height: viewport.height,
    util: library.Util,
    // With scale 1 this is the y-flip matrix pdf.js uses internally.
    viewportTransform: [1, 0, 0, -1, 0, viewport.height],
  };
}

/** One text run on a page, in PDF points with y growing downwards. */
export interface PdfTextItem {
  text: string;
  /** Left edge, measured from the left of the page. */
  left: number;
  /** Baseline, measured from the top of the page. */
  baseline: number;
  width: number;
  fontSize: number;
}

export interface PdfTextLayout {
  /** Page size in PDF points. */
  width: number;
  height: number;
  items: PdfTextItem[];
}

/**
 * Plain text runs with their geometry, for the selectable text layer.
 *
 * The page is painted to a canvas, which cannot be selected. A transparent text
 * layer is laid over it instead, and that layer needs exactly this: every run's
 * position and size. The mapping is the one the block extractor already uses, so
 * a layer built here and a highlight rectangle measured from a selection always
 * agree with the blocks the translator worked on.
 */
export async function getPageTextLayout(
  attachmentID: number,
  pageIndex: number,
): Promise<PdfTextLayout> {
  const handle = await getPageHandle(attachmentID, pageIndex);
  const content = await handle.page.getTextContent();
  const items: PdfTextItem[] = [];
  for (const item of content.items) {
    if (!item.str || !item.str.trim()) {
      continue;
    }
    const m = handle.util.transform(handle.viewportTransform, item.transform);
    const fontSize = Math.hypot(m[2], m[3]) || item.height || 10;
    items.push({
      text: item.str,
      left: m[4],
      baseline: m[5],
      width: item.width || 0,
      fontSize,
    });
  }
  return { width: handle.width, height: handle.height, items };
}

export function releaseAllDocuments(): void {
  for (const attachmentID of [...openDocuments.keys()]) {
    releaseDocument(attachmentID);
  }
}
