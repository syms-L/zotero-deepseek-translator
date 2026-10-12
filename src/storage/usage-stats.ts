import { config } from "../../package.json";
import { logger } from "../core/logger";

/**
 * How much text each translation source has handled.
 *
 * Two reasons this is worth keeping: free services rate limit per day and pay
 * per-character services cost money, so "how many characters went to which
 * source" is the question a user actually asks. It is stored as one JSON string
 * in preferences - a handful of counters that a reader looks at occasionally does
 * not deserve a file - and it never contains any translated text.
 */

export interface ProviderUsage {
  chars: number;
  requests: number;
  failures: number;
  updatedAt: number;
}

export interface UsageStats {
  /** Characters sent since the counters were last reset. */
  totalChars: number;
  totalRequests: number;
  totalFailures: number;
  providers: Record<string, ProviderUsage>;
  since: number;
}

const MODULE = "usage";
const PREF = `${config.prefsPrefix}.stats.usage`;

const EMPTY: UsageStats = {
  totalChars: 0,
  totalRequests: 0,
  totalFailures: 0,
  providers: {},
  since: 0,
};

let cache: UsageStats | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

export function getUsage(): UsageStats {
  if (cache) {
    return cache;
  }
  try {
    const raw = Zotero.Prefs.get(PREF, true);
    if (typeof raw === "string" && raw.trim()) {
      const parsed = JSON.parse(raw) as UsageStats;
      cache = {
        totalChars: numberOr(parsed.totalChars, 0),
        totalRequests: numberOr(parsed.totalRequests, 0),
        totalFailures: numberOr(parsed.totalFailures, 0),
        providers: parsed.providers ?? {},
        since: numberOr(parsed.since, 0) || Date.now(),
      };
      return cache;
    }
  } catch (error) {
    logger.warn(
      MODULE,
      `statistics are unreadable, starting over: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  cache = { ...EMPTY, providers: {}, since: Date.now() };
  return cache;
}

/** One successful request: `chars` is the length of the text that was sent. */
export function recordUsage(providerId: string, chars: number): void {
  const stats = getUsage();
  const entry = stats.providers[providerId] ?? {
    chars: 0,
    requests: 0,
    failures: 0,
    updatedAt: 0,
  };
  entry.chars += Math.max(0, Math.round(chars));
  entry.requests += 1;
  entry.updatedAt = Date.now();
  stats.providers[providerId] = entry;
  stats.totalChars += Math.max(0, Math.round(chars));
  stats.totalRequests += 1;
  scheduleSave();
}

/** One failed request: counted so a flaky source is visible in the numbers. */
export function recordUsageFailure(providerId: string): void {
  const stats = getUsage();
  const entry = stats.providers[providerId] ?? {
    chars: 0,
    requests: 0,
    failures: 0,
    updatedAt: 0,
  };
  entry.failures += 1;
  entry.updatedAt = Date.now();
  stats.providers[providerId] = entry;
  stats.totalFailures += 1;
  scheduleSave();
}

export function resetUsage(): void {
  cache = { ...EMPTY, providers: {}, since: Date.now() };
  scheduleSave();
}

/** Providers with the most characters first, for the side bar's summary. */
export function topProviders(limit = 4): Array<[string, ProviderUsage]> {
  return Object.entries(getUsage().providers)
    .sort((a, b) => b[1].chars - a[1].chars)
    .slice(0, limit);
}

function scheduleSave(): void {
  if (saveTimer !== null) {
    return;
  }
  // A page of segments produces a burst of updates; one write per burst is
  // enough, and it keeps the statistics off the translation's critical path.
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      Zotero.Prefs.set(PREF, JSON.stringify(getUsage()), true);
    } catch (error) {
      logger.warn(
        MODULE,
        `could not store statistics: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }, 2000);
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
