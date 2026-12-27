import { config } from "../../package.json";
import { fingerprint } from "../core/hash";
import { logger } from "../core/logger";
import { SerialExecutor } from "../utils/serial-executor";

/**
 * Persistent translation cache.
 *
 * Why it is separate from the UI and from the page model: a translation costs
 * money and time, and both the workspace's lifetime and Zotero's are shorter than
 * a reader's. The cache is therefore a file per attachment that survives
 * restarts, and the page model only ever *reads* from it (document-service) and
 * *writes* to it through one call per finished segment.
 *
 * What a cache key contains - everything that changes the answer (requirement
 * 9.2):
 *
 *   attachment key + page index + ordinal + source hash
 *   + source language + target language
 *   + model id + system prompt hash + segmenter version
 *
 * The *provider* is deliberately not part of the key: two services given the same
 * text produce the same translation, and a user who switches from Bing to Google
 * should not pay for the same page twice. The provider that produced an entry is
 * stored as metadata. The API key is not part of the key either - rotating a key
 * does not invalidate translations - but changing the base URL, model, prompt,
 * target language or segmenter does, because each of those changes the output.
 */

export const CACHE_VERSION = 1;

export interface CacheKeyParts {
  attachmentKey: string;
  /** Hash of the attachment's bytes: a replaced file invalidates everything. */
  attachmentHash: string | null;
  pageIndex: number;
  ordinal: number;
  sourceHash: string;
  sourceLang: string;
  targetLang: string;
  /** Model id for LLM backends, empty for machine translation. */
  model: string;
  /** `api.baseUrl` for LLM backends, so a different vendor is a different key. */
  baseUrl: string;
  /** Hash of the effective system prompt (custom or default). */
  promptHash: string;
  segmenterVersion: number;
}

export interface CacheEntry {
  targetText: string;
  renderText?: string;
  richTextMode?: boolean;
  /** Structured MathML keyed by the restored formula text. */
  formulaMathML?: Record<string, string>;
  /** Which backend produced it, for diagnostics only (not part of the key). */
  provider: string;
  model: string;
  createdAt: number;
}

export interface CacheStats {
  entries: number;
  attachments: number;
  bytes: number;
}

interface CacheFile {
  version: number;
  attachmentKey: string;
  attachmentHash: string;
  savedAt: number;
  entries: Record<string, CacheEntry>;
}

const MODULE = "cache";

/**
 * A key for one segment. Hashed, because it is a map key in a JSON file and the
 * concatenated form would be unreadable and full of separators.
 */
export function cacheKey(parts: CacheKeyParts): string {
  const joined = [
    `v${CACHE_VERSION}`,
    parts.attachmentKey,
    parts.attachmentHash ?? "unknown",
    `p${parts.pageIndex}`,
    `o${parts.ordinal}`,
    parts.sourceHash,
    parts.sourceLang,
    parts.targetLang,
    parts.model,
    parts.baseUrl,
    parts.promptHash,
    `s${parts.segmenterVersion}`,
  ].join("\u0000");
  // md5 is available in the sandbox through Zotero's own utilities; the
  // fingerprint is the fallback so a missing internal API cannot break caching.
  try {
    const md5 = (
      Zotero as unknown as {
        Utilities?: {
          Internal?: { md5?: (text: string, base64: boolean) => string };
        };
      }
    ).Utilities?.Internal?.md5;
    if (typeof md5 === "function") {
      return md5(joined, false);
    }
  } catch {
    /* fall through to the fingerprint */
  }
  return `${fingerprint(joined)}${fingerprint(joined.split("").reverse().join(""))}`;
}

interface LoadedFile {
  entries: Map<string, CacheEntry>;
  dirty: boolean;
  /** Monotonic counter bumped on every mutation to avoid stale dirty clears. */
  revision: number;
  saveTimer: ReturnType<typeof setTimeout> | null;
  writer: SerialExecutor;
}

/** Files are kept open per attachment so a page flip does not re-read them. */
const open = new Map<string, LoadedFile>();
/** Paths of every cache file, so "clear all" does not have to guess. */
const knownPaths = new Set<string>();

function cacheDirectory(): string | null {
  try {
    /**
     * `Zotero.DataDirectory.getSubdirectory()` hands back an nsIFile in the
     * sources and a plain path string in 10.0.6. Accept both: assuming the
     * object shape silently produced `undefined`, every cache write was skipped
     * while the rest of the pipeline looked perfectly healthy.
     */
    const dataDirectory = Zotero.DataDirectory as unknown as {
      getSubdirectory(name: string, create?: boolean): unknown;
    };
    const directory = dataDirectory.getSubdirectory(config.addonRef);
    if (typeof directory === "string") {
      return directory;
    }
    const path = (directory as { path?: unknown } | null)?.path;
    if (typeof path === "string" && path) {
      return path;
    }
    logger.warn(
      MODULE,
      `could not determine the plugin data directory (got ${typeof directory})`,
    );
    return null;
  } catch (error) {
    logger.warn(
      MODULE,
      `no cache directory available: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
}

/**
 * Path of one attachment's cache file.
 *
 * The attachment key looks like `1/ABCD1234`; the slash cannot be part of a file
 * name, so it becomes an underscore. Forward slashes are accepted by every
 * platform's file API, including Windows.
 */
function cachePath(attachmentKey: string): string | null {
  const directory = cacheDirectory();
  if (!directory) {
    return null;
  }
  const safe = attachmentKey.replace(/[^A-Za-z0-9._-]/g, "_");
  /**
   * Join with the separator the directory already uses. IOUtils rejects a Windows
   * path that mixes `\` and `/` with "Could not write to ...", which is how every
   * cache write failed while the rest of the pipeline looked healthy.
   */
  const separator = directory.includes("\\") ? "\\" : "/";
  return `${directory.replace(/[/\\]+$/, "")}${separator}cache-${safe}.json`;
}

/** Reads one attachment's cache into memory (idempotent). */
export async function loadCache(
  attachmentKey: string,
  attachmentHash: string | null,
): Promise<Map<string, CacheEntry>> {
  rememberAttachmentHash(attachmentKey, attachmentHash);
  const existing = open.get(attachmentKey);
  if (existing) {
    return existing.entries;
  }
  const loaded: LoadedFile = {
    entries: new Map(),
    dirty: false,
    revision: 0,
    saveTimer: null,
    writer: new SerialExecutor(),
  };
  open.set(attachmentKey, loaded);

  const path = cachePath(attachmentKey);
  if (!path) {
    return loaded.entries;
  }
  logger.debug(MODULE, `cache: opening ${path}`);
  knownPaths.add(path);
  try {
    const bytes = await IOUtils.read(path);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as CacheFile;
    if (parsed.version !== CACHE_VERSION) {
      logger.info(
        MODULE,
        `cache for ${attachmentKey} is version ${parsed.version}, ignoring it`,
      );
      return loaded.entries;
    }
    /**
     * A different attachment hash means the file was replaced (or edited): the
     * page text is not what it was, so nothing in this file can be trusted.
     */
    if (parsed.attachmentHash && parsed.attachmentHash !== attachmentHash) {
      logger.info(
        MODULE,
        `cache for ${attachmentKey} was built from different bytes, ignoring it`,
      );
      return loaded.entries;
    }
    for (const [key, entry] of Object.entries(parsed.entries ?? {})) {
      if (entry && typeof entry.targetText === "string" && entry.targetText) {
        loaded.entries.set(key, entry);
      }
    }
    logger.info(
      MODULE,
      `cache for ${attachmentKey}: ${loaded.entries.size} segment(s) restored`,
    );
  } catch (error) {
    // No file yet is the normal first run; a corrupt one must not break startup.
    const message = error instanceof Error ? error.message : String(error);
    if (
      !/not (found|exist)|No such file|NS_ERROR_FILE_NOT_FOUND/i.test(message)
    ) {
      logger.warn(
        MODULE,
        `cache for ${attachmentKey} is unreadable: ${message}`,
      );
    }
  }
  return loaded.entries;
}

export function getCached(
  attachmentKey: string,
  key: string,
): CacheEntry | null {
  return open.get(attachmentKey)?.entries.get(key) ?? null;
}

/**
 * Stores one finished translation.
 *
 * Writing is coalesced: a translating page produces one call per segment and the
 * file is written once the burst is over. That keeps the disk out of the hot
 * path and still means a crash costs at most the last few seconds.
 */
export function putCached(
  attachmentKey: string,
  key: string,
  entry: CacheEntry,
): void {
  let file = open.get(attachmentKey);
  if (!file) {
    // Re-initialize an in-memory handle if the cache was cleared while the
    // document remained open so newly translated segments still persist.
    file = {
      entries: new Map(),
      dirty: false,
      saveTimer: null,
      writer: new SerialExecutor(),
      revision: 0,
    };
    open.set(attachmentKey, file);
  }
  file.entries.set(key, entry);
  file.dirty = true;
  file.revision++;
  logger.debug(
    MODULE,
    `cache: stored ${key.slice(0, 8)}… (${entry.targetText.length} chars)`,
  );
  if (file.saveTimer === null) {
    file.saveTimer = setTimeout(() => {
      file.saveTimer = null;
      void saveCache(attachmentKey);
    }, 1500);
  }
}

/**
 * Drops cached translations by exact key - used when the reader explicitly
 * re-translates a page: the old entries must not be restored (they may be the
 * broken ones the re-translation is trying to replace). Saving is coalesced
 * exactly like putCached.
 */
export function dropCached(
  attachmentKey: string,
  keys: Iterable<string>,
): void {
  const file = open.get(attachmentKey);
  if (!file) {
    return;
  }
  let removed = 0;
  for (const key of keys) {
    if (file.entries.delete(key)) {
      removed++;
    }
  }
  if (!removed) {
    return;
  }
  file.dirty = true;
  file.revision++;
  logger.debug(MODULE, `cache: dropped ${removed} segment(s) by request`);
  if (file.saveTimer === null) {
    file.saveTimer = setTimeout(() => {
      file.saveTimer = null;
      void saveCache(attachmentKey);
    }, 1500);
  }
}

/**
 * Writes one attachment's cache atomically via `<file>.tmp`.
 *
 * Serialized per attachment via `SerialExecutor` so concurrent saves never
 * race on the shared `.tmp` path or overwrite newer entries with an older
 * snapshot; the snapshot is taken when the serialized write actually begins.
 */
export async function saveCache(attachmentKey: string): Promise<void> {
  const file = open.get(attachmentKey);
  if (!file || !file.dirty) {
    return;
  }
  await file.writer.run(async () => {
    const current = open.get(attachmentKey);
    if (!current || !current.dirty) {
      return;
    }
    const path = cachePath(attachmentKey);
    if (!path) {
      return;
    }
    const snapshotRevision = current.revision;
    const payload: CacheFile = {
      version: CACHE_VERSION,
      attachmentKey,
      attachmentHash: hashByAttachment.get(attachmentKey) ?? "",
      savedAt: Date.now(),
      entries: Object.fromEntries(current.entries),
    };
    try {
      const bytes = new TextEncoder().encode(JSON.stringify(payload));
      /**
       * `Zotero.DataDirectory.getSubdirectory()` returns the path without creating
       * it in 10.0.6, so the first write has to make the directory itself.
       */
      await IOUtils.makeDirectory(
        cacheDirectory() ?? path.replace(/[/\\][^/\\]+$/, ""),
        {
          ignoreExisting: true,
        },
      );
      await IOUtils.write(`${path}.tmp`, bytes);
      await IOUtils.move(`${path}.tmp`, path);
      if (current.revision === snapshotRevision) {
        current.dirty = false;
      }
      logger.debug(
        MODULE,
        `cache for ${attachmentKey} saved: ${current.entries.size} segment(s), ${bytes.length} bytes`,
      );
    } catch (error) {
      logger.warn(
        MODULE,
        `could not write the cache for ${attachmentKey}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  });
}

/** Flushes every open cache (called on shutdown and after a page completes). */
export async function flushCaches(): Promise<void> {
  for (const [attachmentKey, file] of open) {
    if (file.dirty) {
      await saveCache(attachmentKey);
    }
  }
}

/**
 * The attachment hash to stamp on a save.
 *
 * Kept with the loaded file rather than threaded through every call: the caller
 * that loaded the cache already validated the hash, so re-reading it here would
 * only add a failure mode.
 */
const hashByAttachment = new Map<string, string | null>();
export function rememberAttachmentHash(
  attachmentKey: string,
  attachmentHash: string | null,
): void {
  hashByAttachment.set(attachmentKey, attachmentHash);
}
/** Drops one attachment's cache, in memory and on disk, while keeping the open handle writable. */
export async function clearAttachmentCache(
  attachmentKey: string,
): Promise<void> {
  const existing = open.get(attachmentKey);
  if (existing) {
    if (existing.saveTimer !== null) {
      clearTimeout(existing.saveTimer);
      existing.saveTimer = null;
    }
    existing.entries.clear();
    existing.dirty = false;
    existing.revision++;
  }
  const path = cachePath(attachmentKey);
  if (!path) {
    return;
  }
  try {
    await IOUtils.remove(path, { ignoreAbsent: true });
  } catch (error) {
    logger.warn(
      MODULE,
      `could not remove the cache for ${attachmentKey}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/** Drops every cache file this plugin has written while keeping open handles writable. */
export async function clearAllCaches(): Promise<void> {
  const keys = [...open.keys()];
  for (const file of open.values()) {
    if (file.saveTimer !== null) {
      clearTimeout(file.saveTimer);
      file.saveTimer = null;
    }
    file.entries.clear();
    file.dirty = false;
    file.revision++;
  }
  const directory = cacheDirectory();
  if (!directory) {
    return;
  }
  for (const attachmentKey of keys) {
    const path = cachePath(attachmentKey);
    if (path) {
      knownPaths.add(path);
    }
  }
  for (const path of knownPaths) {
    try {
      await IOUtils.remove(path, { ignoreAbsent: true });
    } catch {
      /* nothing left to do about a single unreadable file */
    }
  }
  knownPaths.clear();
}

/** Size of the cache, for the settings pane and the item pane. */
export async function cacheStats(): Promise<CacheStats> {
  const directory = cacheDirectory();
  let entries = 0;
  let attachments = 0;
  let bytes = 0;
  if (directory) {
    try {
      const children = await IOUtils.getChildren(directory);
      for (const child of children) {
        if (!child.includes("cache-") || !child.endsWith(".json")) {
          continue;
        }
        try {
          const stat = await IOUtils.stat(child);
          bytes += stat.size ?? 0;
          // Counted from the file rather than from memory: the settings pane asks
          // about attachments this session never opened.
          const parsed = JSON.parse(
            new TextDecoder().decode(await IOUtils.read(child)),
          ) as CacheFile;
          const count = Object.keys(parsed.entries ?? {}).length;
          if (count > 0) {
            entries += count;
            attachments++;
          }
        } catch {
          /* a file that vanished between listing and stat is not an error */
        }
      }
    } catch {
      /* no directory yet */
    }
  }
  return { entries, attachments, bytes };
}
