/**
 * Prints the page layout the plugin builds, without starting Zotero.
 *
 * Why this exists: layout bugs ("the left column's text is drawn over the right
 * one", "the paragraph's first-line indent is gone") are decided by
 * `src/adapters/pdf-blocks.ts`, and that module depends only on pdf.js plus a
 * debug logger. Bundling it with those two dependencies stubbed lets the exact
 * production code run against a PDF from the command line, which is where the
 * real iteration happens; the same page then only needs one confirming run in
 * Zotero.
 *
 * Usage:
 *   node scripts/layout-preview.mjs <file.pdf> <page[,page...]> [--gutters]
 *
 * It prints one line per block: column, kind, type size, rectangle, first-line
 * indent and the first characters of the text. `--gutters` also prints the
 * corridors the page model found (the same `gutters:` line the debug log shows).
 */
import * as esbuild from "esbuild";
import { readFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const STUB_LOGGER = `
export const logger = {
  debug(module, ...args) {
    if (process.env.DSAT_DEBUG) console.error(\`[\${module}]\`, ...args);
  },
  info() {},
  warn() {},
  error() {},
};
`;

const STUB_RENDERER = `
import * as pdfjs from "pdfjs-components/build/pdf.mjs";

export function getOps() {
  return pdfjs.OPS;
}

export async function getPageHandle(attachmentID, pageIndex) {
  const document = await globalThis.__LAYOUT_PREVIEW__.document;
  const page = await document.getPage(pageIndex + 1);
  const viewport = page.getViewport({ scale: 1 });
  return {
    page,
    util: pdfjs.Util,
    viewportTransform: viewport.transform,
    width: viewport.width,
    height: viewport.height,
    scale: 1,
  };
}
`;

async function bundleLayoutModule() {
  const built = await esbuild.build({
    entryPoints: ["src/adapters/pdf-blocks.ts"],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    logLevel: "silent",
    plugins: [
      {
        name: "stub-zotero-dependencies",
        setup(build) {
          build.onResolve({ filter: /^\.\.\/core\/logger$/ }, () => ({
            path: "stub-logger",
            namespace: "stub",
          }));
          build.onResolve({ filter: /^\.\/pdf-renderer$/ }, () => ({
            path: "stub-renderer",
            namespace: "stub",
          }));
          build.onResolve({ filter: /^pdfjs-components/ }, (args) => ({
            path: args.path,
            external: true,
          }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
            contents: args.path === "stub-logger" ? STUB_LOGGER : STUB_RENDERER,
            loader: "js",
          }));
        },
      },
    ],
  });
  const outfile = path.join(".swc-cache", "layout-preview.mjs");
  writeFileSync(outfile, built.outputFiles[0].text);
  return pathToFileURL(path.resolve(outfile)).href;
}

async function main() {
  const [file, pageList, ...rest] = process.argv.slice(2);
  if (!file || !pageList) {
    console.error(
      "usage: node scripts/layout-preview.mjs <file.pdf> <page[,page...]> [--gutters]",
    );
    process.exitCode = 1;
    return;
  }
  if (rest.includes("--gutters")) {
    process.env.DSAT_DEBUG = "1";
  }

  const pdfjs = await import("pdfjs-components/build/pdf.mjs");
  const data = new Uint8Array(await readFile(file));
  globalThis.__LAYOUT_PREVIEW__ = {
    document: pdfjs.getDocument({
      data,
      disableFontFace: true,
      isEvalSupported: false,
    }).promise,
  };

  const { extractPageLayout } = await import(await bundleLayoutModule());
  for (const pageNumber of pageList.split(",").map(Number)) {
    const layout = await extractPageLayout(1, pageNumber - 1);
    console.log(
      `=== page ${pageNumber} ${layout.width.toFixed(1)}x${layout.height.toFixed(
        1,
      )} blocks=${layout.blocks.length} images=${layout.images.length}`,
    );
    for (const [index, block] of layout.blocks.entries()) {
      const rect = block.rect;
      console.log(
        `${String(index + 1).padStart(3)} col=${String(block.column).padStart(2)} ` +
          `${block.kind.padEnd(9)} f=${block.fontSize.toFixed(1).padStart(4)} ` +
          `x=${rect.x.toFixed(1).padStart(6)} y=${rect.y.toFixed(1).padStart(6)} ` +
          `w=${rect.width.toFixed(1).padStart(6)} h=${rect.height.toFixed(1).padStart(5)} ` +
          `in=${(block.indent ?? 0).toFixed(1).padStart(5)} ` +
          JSON.stringify(block.text.slice(0, 72)),
      );
    }
  }
}

await main();
