/**
 * Thin wrapper around the zotero-plugin-scaffold CLI.
 *
 * Background: zotero-plugin-scaffold loads `@swc/core`, and since 1.16 the SWC
 * native addon refuses to load when the native-binding cache directory chain
 * grants "replacement rights" (write/delete) to a foreign security principal.
 * That is a deliberate DLL-planting hardening, but it also trips on sandboxed /
 * managed Windows environments where the default cache root
 * (%LOCALAPPDATA%\swc or ~/.cache/swc) is writable by an AppContainer SID.
 * The symptom is a hard build failure with `ERR_SWC_NATIVE_CACHE` before any
 * of our own code runs.
 *
 * Pointing SWC_NATIVE_BINDING_CACHE at a workspace-local directory keeps the
 * native binding inside the project, which satisfies the check and makes
 * `npm run build` reproducible on every machine. An explicitly provided
 * SWC_NATIVE_BINDING_CACHE always takes precedence.
 *
 * Usage (wired into package.json): node scripts/scaffold.mjs <scaffold-args>
 */

import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CACHE_DIR =
  process.env.SWC_NATIVE_BINDING_CACHE || join(ROOT, ".swc-cache");

mkdirSync(CACHE_DIR, { recursive: true });

const bin = join(
  ROOT,
  "node_modules",
  "zotero-plugin-scaffold",
  "bin",
  "zotero-plugin.mjs",
);

const result = spawnSync(process.execPath, [bin, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, SWC_NATIVE_BINDING_CACHE: CACHE_DIR },
});

if (result.error) {
  console.error(result.error);
  process.exit(1);
}
process.exit(result.status ?? 1);
