/**
 * Entry point the add-on imports to obtain pdf.js.
 *
 * Import order matters and is the whole point of this file:
 *   1. dsat-pdfjs-env.mjs  - prepares the module global pdf.js expects;
 *   2. pdf.worker.min.mjs  - the parser, loaded on the main thread (pdf.js's
 *                            "fake worker" path, because a Web Worker URL is not
 *                            dependable inside a privileged add-on sandbox);
 *   3. pdf.min.mjs         - the API itself.
 *
 * ES modules are evaluated in the order their dependencies are listed, so the
 * environment is in place before pdf.js runs any top-level code.
 */

import "./dsat-pdfjs-env.mjs";
import * as pdfjsWorker from "./pdfjs/pdf.worker.min.mjs";
import * as pdfjs from "./pdfjs/pdf.min.mjs";

globalThis.pdfjsWorker = pdfjsWorker;

export default pdfjs;
export const version = pdfjs.version;
