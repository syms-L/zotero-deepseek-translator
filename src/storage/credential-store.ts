import { config } from "../../package.json";
import { logger } from "../core/logger";

/**
 * API key storage.
 *
 * The key is encrypted with `Zotero.OSKeyStore`, which wraps Mozilla's
 * OSKeyStore: the encryption key lives in the platform keystore (Windows DPAPI,
 * macOS Keychain, Linux libsecret) and only the `oskv1:` ciphertext is written
 * to preferences. That is the closest thing to real credential protection
 * available to a Zotero plugin, and it is Zotero 10 only.
 *
 * When the platform keystore is unusable (most often Linux without a Secret
 * Service) the store falls back to keeping the key in preferences **and says so
 * plainly** - it never claims to be encrypted when it is not (requirement 11.2).
 *
 * The key is never logged, never put into an error message and never exported.
 */

const MODULE = "credentials";

const PREF_API_KEY = `${config.prefsPrefix}.api.key`;
const PREF_BASE_URL = `${config.prefsPrefix}.api.baseUrl`;
const PREF_MODEL = `${config.prefsPrefix}.api.model`;

export const DEFAULT_BASE_URL = "https://api.deepseek.com";
export const DEFAULT_MODEL = "deepseek-flash";

interface OsKeyStoreApi {
  available: boolean;
  isEncrypted(value: string): boolean;
  encrypt(plaintext: string): Promise<string>;
  decrypt(value: string): Promise<string>;
}

function osKeyStore(): OsKeyStoreApi | null {
  const store = (Zotero as unknown as { OSKeyStore?: OsKeyStoreApi })
    .OSKeyStore;
  return store?.available ? store : null;
}

/** True when the platform keystore can actually be used. */
export function isSecureStorageAvailable(): boolean {
  return !!osKeyStore();
}

/** True when a key is configured (encrypted or not). */
export function hasApiKey(): boolean {
  const stored = getStoredValue();
  return !!stored;
}

/**
 * Returns the plaintext API key, or an empty string when none is configured.
 * Throws when the stored value is encrypted but cannot be decrypted (e.g. the
 * keychain was reset) so the UI can ask the user to enter it again.
 */
export async function getApiKey(): Promise<string> {
  const stored = getStoredValue();
  if (!stored) {
    return "";
  }
  const store = (Zotero as unknown as { OSKeyStore?: OsKeyStoreApi })
    .OSKeyStore;
  if (!store?.isEncrypted(stored)) {
    // Legacy / fallback plaintext value.
    return stored;
  }
  try {
    return await store.decrypt(stored);
  } catch (error) {
    logger.error(
      MODULE,
      "the stored API key could not be decrypted (keystore unavailable or reset)",
    );
    throw error;
  }
}

export interface SetApiKeyResult {
  encrypted: boolean;
}

export async function setApiKey(key: string): Promise<SetApiKeyResult> {
  const trimmed = key.trim();
  if (!trimmed) {
    clearApiKey();
    return { encrypted: false };
  }
  const store = osKeyStore();
  if (store) {
    const ciphertext = await store.encrypt(trimmed);
    Zotero.Prefs.set(PREF_API_KEY, ciphertext, true);
    logger.info(MODULE, "API key stored encrypted via Zotero.OSKeyStore");
    return { encrypted: true };
  }
  Zotero.Prefs.set(PREF_API_KEY, trimmed, true);
  logger.warn(
    MODULE,
    "platform keystore unavailable: the API key is stored UNENCRYPTED in preferences",
  );
  return { encrypted: false };
}

export function clearApiKey(): void {
  Zotero.Prefs.clear(PREF_API_KEY, true);
  logger.info(MODULE, "API key cleared");
}

export function getBaseUrl(): string {
  const value = readPref(PREF_BASE_URL, DEFAULT_BASE_URL).trim();
  return value || DEFAULT_BASE_URL;
}

export function getModel(): string {
  const value = readPref(PREF_MODEL, DEFAULT_MODEL).trim();
  return value || DEFAULT_MODEL;
}

function getStoredValue(): string {
  return readPref(PREF_API_KEY, "").trim();
}

function readPref(name: string, fallback: string): string {
  try {
    const value = Zotero.Prefs.get(name, true);
    return typeof value === "string" ? value : fallback;
  } catch {
    return fallback;
  }
}
