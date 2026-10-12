/**
 * A small, user-visible activity log.
 *
 * The debug log (Zotero.debug) is invisible to a reader who never opened the
 * debug output, which is exactly how "the translation service is unreachable"
 * went unreported: the page just stayed untranslated with no feedback. This
 * module is the buffer the workspace's log panel renders - a bounded ring of
 * recent events, in plain language, refreshed live.
 *
 * Core-layer friendly: no DOM, no Zotero UI APIs, only data and listeners.
 */

export interface ViewLogEntry {
  at: number;
  level: "info" | "error";
  /** The attachment the event belongs to, or null for global events. */
  attachmentID: number | null;
  /** Already-localized, user-facing text. */
  message: string;
}

const MAX_ENTRIES = 200;

const entries: ViewLogEntry[] = [];
const listeners = new Set<() => void>();

export function appendViewLog(
  level: ViewLogEntry["level"],
  message: string,
  attachmentID: number | null = null,
): void {
  entries.push({ at: Date.now(), level, attachmentID, message });
  if (entries.length > MAX_ENTRIES) {
    entries.splice(0, entries.length - MAX_ENTRIES);
  }
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* a broken listener must not break the translation */
    }
  }
}

/** Newest last. Filtered by attachment when an id is given. */
export function getViewLog(attachmentID?: number): ViewLogEntry[] {
  return attachmentID === undefined
    ? [...entries]
    : entries.filter((entry) => entry.attachmentID === attachmentID);
}

export function clearViewLog(attachmentID?: number): void {
  if (attachmentID === undefined) {
    entries.length = 0;
  } else {
    for (let index = entries.length - 1; index >= 0; index--) {
      if (entries[index].attachmentID === attachmentID) {
        entries.splice(index, 1);
      }
    }
  }
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* ignore */
    }
  }
}

export function onViewLog(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Local wall-clock time for the log views, e.g. "14:05:09". */
export function formatLogTime(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}
