/**
 * Machine-translation backends that need an account.
 *
 * These are the documented APIs (DeepL, Microsoft Translator, Google Cloud,
 * Baidu, Youdao) - unlike the key-less web endpoints, they are stable and
 * high quality, but each one needs a credential the user has to create. This
 * module holds the parts they share, so an adapter only describes its request.
 */

import { TranslationError } from "../../core/errors";
import { config } from "../../../package.json";

const PREFIX = config.prefsPrefix;

/** Reads a credential from preferences; never logged, never exported. */
export function readCredential(name: string): string {
  try {
    const value = Zotero.Prefs.get(`${PREFIX}.${name}`, true);
    return typeof value === "string" ? value.trim() : "";
  } catch {
    return "";
  }
}

/** Throws the error the dispatcher uses to skip an unconfigured backend. */
export function requireCredential(name: string, label: string): string {
  const value = readCredential(name);
  if (!value) {
    throw new TranslationError(
      "config_missing",
      `${label} is not configured (${name})`,
    );
  }
  return value;
}
