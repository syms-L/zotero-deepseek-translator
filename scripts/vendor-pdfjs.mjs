/**
 * Copies the pdf.js runtime files the plugin ships into addon/content/vendor.
 *
 * Why vendored files instead of bundling into the plugin script:
 * pdf.js is ~1.7 MB minified. Bundling it would make that cost part of every
 * Zotero start-up, because the add-on script is loaded eagerly by bootstrap.js.
 * Shipping it as a static asset and importing it with
 * `ChromeUtils.importESModule()` on demand keeps start-up at the previous
 * ~105 KB and pays for pdf.js only when a translation workspace is opened.
 *
 * The version is recorded next to the files so that an XPI can always be traced
 * back to the exact pdf.js build it contains.
 *
 * Usage: node scripts/vendor-pdfjs.mjs   (also runs from `npm run build`)
 */

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/**
 * The modern build is used, not `legacy/`: the legacy bundle ships core-js,
 * which patches globals at import time and throws inside Zotero's privileged
 * sandbox ("can't redefine non-configurable property"). Zotero 10 is based on
 * Firefox 140, so the modern build's syntax is fully supported.
 */
const SOURCE_DIR = join(ROOT, "node_modules", "pdfjs-components", "build");
const TARGET_DIR = join(ROOT, "addon", "content", "vendor", "pdfjs");

const FILES = ["pdf.min.mjs", "pdf.worker.min.mjs"];

mkdirSync(TARGET_DIR, { recursive: true });

for (const file of FILES) {
  const from = join(SOURCE_DIR, file);
  const to = join(TARGET_DIR, file);
  copyFileSync(from, to);
  console.log(
    `vendored ${file} (${Math.round(readFileSync(to).length / 1024)} KB)`,
  );
}

const { version } = JSON.parse(
  readFileSync(
    join(ROOT, "node_modules", "pdfjs-components", "package.json"),
    "utf8",
  ),
);
writeFileSync(
  join(TARGET_DIR, "VERSION.txt"),
  `pdfjs-dist ${version}\nsource: node_modules/pdfjs-components/build (modern build)\n`,
);
console.log(`vendored pdf.js ${version}`);
