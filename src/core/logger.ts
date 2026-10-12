import { config } from "../../package.json";

/**
 * Unified logger for DeepSeek Academic Translator.
 *
 * - Everything goes through Zotero.debug() so it lands in Help -> Debug Output
 *   and in the `-ZoteroDebugText` console output used by the integration test.
 * - Every line carries a module tag and a level tag, so a full-paper translation
 *   run can be filtered without drowning in output.
 * - Secrets are redacted before anything is written (requirement: API keys must
 *   never reach logs, error messages or diagnostics).
 */

export type LogLevel = "error" | "warn" | "info" | "debug";

/** Zotero.debug() level argument; 5 is the most verbose. */
const ZOTERO_LEVEL: Record<LogLevel, number> = {
  error: 1,
  warn: 1,
  info: 1,
  debug: 5,
};

const PREFIX = `[${config.addonName}]`;

/**
 * Patterns that must never be written to the debug log.
 * Kept deliberately broad: a false positive only costs readability.
 */
const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{4,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{4,}=*/gi,
  /\bapi[_-]?key["'\s:=]+[A-Za-z0-9._-]{8,}/gi,
];

export function redact(input: string): string {
  let output = input;
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, "[redacted]");
  }
  return output;
}

function formatArg(value: unknown): string {
  if (typeof value === "string") {
    return redact(value);
  }
  if (value instanceof Error) {
    return redact(`${value.name}: ${value.message}`);
  }
  if (typeof value === "undefined") {
    return "undefined";
  }
  try {
    return redact(JSON.stringify(value) ?? String(value));
  } catch {
    return redact(String(value));
  }
}

function emit(level: LogLevel, module: string, args: unknown[]): void {
  if (level === "debug" && !isDebugEnabled()) {
    return;
  }
  const message = args.map(formatArg).join(" ");
  Zotero.debug(
    `${PREFIX}[${module}][${level}] ${message}`,
    ZOTERO_LEVEL[level],
  );
}

/**
 * Debug output is only useful while developing; `info` and above are always
 * emitted so that users reporting an issue still have the important lines.
 */
function isDebugEnabled(): boolean {
  return typeof __env__ !== "undefined" && __env__ === "development";
}

export const logger = {
  error(module: string, ...args: unknown[]): void {
    emit("error", module, args);
  },
  warn(module: string, ...args: unknown[]): void {
    emit("warn", module, args);
  },
  info(module: string, ...args: unknown[]): void {
    emit("info", module, args);
  },
  debug(module: string, ...args: unknown[]): void {
    emit("debug", module, args);
  },
};
