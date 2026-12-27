import { TranslationError } from "../core/errors";
import { logger } from "../core/logger";
import { getTranslationSettings } from "../core/settings";
import type { TranslationSettings } from "../core/settings";
import { withFormulaMap } from "../core/prompt";
import { getString } from "../utils/locale";
import { getAutoOrder } from "./provider-config";
import { recordUsage, recordUsageFailure } from "../storage/usage-stats";
import {
  PROVIDER_DESCRIPTORS,
  createProviderById,
  isProviderId,
  providerLabel,
  providerModel,
} from "./provider-registry";
import { toTranslationError } from "./retry";
import { Cancellation } from "./translation-provider";
import type {
  CancellationSignal,
  TranslationProvider,
  TranslationRequest,
  TranslationResponse,
} from "./translation-provider";

/**
 * A `Dispatcher` hides *which* backend serves a request.
 *
 * The translation service only ever calls `translate`; it does not know whether
 * the text went to DeepSeek or to a free service. Two implementations exist:
 *  - `SingleProviderDispatcher` for an explicit choice in the settings;
 *  - `AutoDispatcher`, which probes every configured backend once, then spreads
 *    the page's segments across the ones that answered.
 */

const MODULE = "dispatcher";

export interface ProbeResult {
  providerId: string;
  label: string;
  available: boolean;
  detail: string;
  ms: number;
}

export interface Dispatcher {
  readonly id: string;
  readonly label: string;
  translate(request: TranslationRequest): Promise<TranslationResponse>;
  /** Checks which backends answer. Used by "test all" and by the automatic mode. */
  probe(): Promise<ProbeResult[]>;
}

// --- availability probing ---------------------------------------------------

/**
 * Probe results are cached briefly: a translation runs one dispatcher per page,
 * and re-probing every free service on every page would add seconds of latency
 * (and a little DeepSeek cost) to each one.
 */
const PROBE_TTL_MS = 5 * 60_000;
const probeCache = new Map<string, { at: number; result: ProbeResult }>();

export function resetProbeCache(): void {
  probeCache.clear();
}

async function runProbe(
  provider: TranslationProvider,
  model: string,
  timeoutMs: number,
): Promise<ProbeResult> {
  const startedAt = Date.now();
  const probeSignal = new Cancellation();
  try {
    const result = await withTimeout(
      provider.testConnection(model, probeSignal),
      timeoutMs,
      provider.label,
      () => probeSignal.cancel(),
    );
    return {
      providerId: provider.id,
      label: provider.label,
      available: true,
      detail: result.detail,
      ms: Date.now() - startedAt,
    };
  } catch (error) {
    probeSignal.cancel();
    return {
      providerId: provider.id,
      label: provider.label,
      available: false,
      detail: errorMessage(error),
      ms: Date.now() - startedAt,
    };
  }
}

async function probeProvider(
  provider: TranslationProvider,
  model: string,
  timeoutMs: number,
  useCache: boolean,
): Promise<ProbeResult> {
  if (useCache) {
    const cached = probeCache.get(provider.id);
    if (cached && Date.now() - cached.at < PROBE_TTL_MS) {
      return cached.result;
    }
  }
  const result = await runProbe(provider, model, timeoutMs);
  probeCache.set(provider.id, { at: Date.now(), result });
  return result;
}

// --- provider health --------------------------------------------------------

/**
 * Health is process-wide, not per dispatcher.
 *
 * A dispatcher is built per page, so tracking health on the instance forgot a
 * failure the moment the page ended: the next page re-probed and re-tried the
 * same throttled backend. Keeping the state here lets a free service that just
 * rate-limited us stay out of the pool for a cooldown, across pages.
 */
const FAILURE_COOLDOWN_MS = 60_000;
const RATE_LIMIT_COOLDOWN_MS = 120_000;
const FATAL_COOLDOWN_MS = 10 * 60_000;

interface ProviderHealth {
  /** Consecutive runtime failures, reset by any success. */
  failures: number;
  /** Runtime-failure cooldown (a 429, or too many failures in a row). */
  cooldownUntil: number;
  /**
   * Probe-failure cooldown, kept apart from `cooldownUntil` so a fresh probe
   * cannot revive a provider that is still serving a runtime cooldown.
   */
  probeDownUntil: number;
}

const providerHealth = new Map<string, ProviderHealth>();

function healthOf(id: string): ProviderHealth {
  let health = providerHealth.get(id);
  if (!health) {
    health = { failures: 0, cooldownUntil: 0, probeDownUntil: 0 };
    providerHealth.set(id, health);
  }
  return health;
}

function isProviderHealthy(id: string): boolean {
  const health = healthOf(id);
  return Date.now() >= Math.max(health.cooldownUntil, health.probeDownUntil);
}

function markProviderSuccess(id: string): void {
  const health = healthOf(id);
  health.failures = 0;
  health.cooldownUntil = 0;
}

function markProviderFailure(id: string, error: TranslationError): void {
  const health = healthOf(id);
  health.failures++;
  const now = Date.now();
  if (isProviderFatal(error)) {
    health.cooldownUntil = Math.max(
      health.cooldownUntil,
      now + FATAL_COOLDOWN_MS,
    );
  } else if (error.code === "rate_limited") {
    // Back off on the server's own schedule, with a floor of our own.
    health.cooldownUntil = Math.max(
      health.cooldownUntil,
      now + Math.max(RATE_LIMIT_COOLDOWN_MS, error.retryAfterMs ?? 0),
    );
  } else if (health.failures >= 3) {
    health.cooldownUntil = Math.max(
      health.cooldownUntil,
      now + FAILURE_COOLDOWN_MS,
    );
  }
}

function markProbeOk(id: string): void {
  healthOf(id).probeDownUntil = 0;
}

function markProbeDown(id: string): void {
  const health = healthOf(id);
  health.probeDownUntil = Math.max(
    health.probeDownUntil,
    Date.now() + PROBE_TTL_MS,
  );
}

/** Longest a single segment may spend across retries and providers. */
const SEGMENT_BUDGET_MS = 30_000;
/** Longest one non-LLM provider gets before the segment fails over to the next. */
const ATTEMPT_BUDGET_MS = 6_000;

/**
 * A per-attempt deadline layered on top of the page's cancellation.
 *
 * A backend may retry a timeout three times before giving up, and the segment
 * may then try every other provider - a blocked endpoint could stall the reader
 * for minutes. This aborts the in-flight attempt when its slice runs out, and
 * `expired` lets the dispatcher tell our abort apart from the user's.
 */
class AttemptDeadline {
  readonly signal: CancellationSignal;
  private readonly child = new Cancellation();
  private readonly timer: ReturnType<typeof setTimeout>;
  private timedOut = false;

  constructor(userSignal: CancellationSignal, ms: number) {
    this.signal = this.child;
    this.timer = setTimeout(() => {
      this.timedOut = true;
      this.child.cancel();
    }, ms);
    userSignal.onCancel(() => this.child.cancel());
  }

  get expired(): boolean {
    return this.timedOut;
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}

// --- dispatchers ------------------------------------------------------------

export class SingleProviderDispatcher implements Dispatcher {
  readonly id: string;
  readonly label: string;

  constructor(
    private readonly provider: TranslationProvider,
    private readonly model: string,
    private readonly probeTimeoutMs: number,
  ) {
    this.id = provider.id;
    this.label = provider.label;
  }

  translate(request: TranslationRequest): Promise<TranslationResponse> {
    return this.provider
      .translate(requestForProvider(this.provider, request, this.model))
      .then((response) => {
        recordUsage(this.provider.id, request.sourceText.length);
        markProviderSuccess(this.provider.id);
        return response;
      })
      .catch((error: unknown) => {
        recordUsageFailure(this.provider.id);
        markProviderFailure(this.provider.id, toTranslationError(error));
        throw error;
      });
  }

  async probe(): Promise<ProbeResult[]> {
    return [
      await probeProvider(
        this.provider,
        this.model,
        this.probeTimeoutMs,
        false,
      ),
    ];
  }
}

interface PoolEntry {
  provider: TranslationProvider;
  model: string;
}

export class AutoDispatcher implements Dispatcher {
  readonly id = "auto";

  /**
   * Localized ("Smart translation" in Chinese): this label reaches the reader
   * through the activity log and the workspace's source line, not just debug
   * output, so it must speak the interface language.
   */
  get label(): string {
    return getString("pref-provider-auto");
  }

  private readonly entries: PoolEntry[];
  /**
   * The backend that served the last segment. It is tried first for the next
   * one, so a page is translated by one service unless that service fails -
   * mixing engines drifts in terminology and multiplies the load on each free
   * endpoint.
   */
  private currentId: string | null = null;
  private probeStarted = false;
  private reprobed = false;
  private probePromise: Promise<ProbeResult[]> | null = null;

  constructor(
    providers: Array<{ provider: TranslationProvider; model: string }>,
    private readonly probeTimeoutMs: number,
    private readonly llmTimeoutMs = 30_000,
  ) {
    this.entries = providers.map((entry) => ({
      provider: entry.provider,
      model: entry.model,
    }));
  }

  async probe(): Promise<ProbeResult[]> {
    if (!this.probePromise) {
      this.probePromise = this.runProbe();
    }
    return this.probePromise;
  }

  async translate(request: TranslationRequest): Promise<TranslationResponse> {
    // The probe runs in the background: a page must never wait seconds for the
    // pool's health to be known. Until the verdict lands every provider is
    // assumed usable, and a failing attempt is handled by the failover below.
    this.startProbe();

    const healthy = this.entries.filter((entry) =>
      isProviderHealthy(entry.provider.id),
    );
    if (!healthy.length) {
      throw new TranslationError(
        "provider_unavailable",
        this.describeUnavailable(),
      );
    }

    // Primary first: start from the backend that last worked and only walk on
    // when it fails. `healthy` keeps the user's order, so a fresh page begins at
    // the top of that list.
    let start = healthy.findIndex(
      (entry) => entry.provider.id === this.currentId,
    );
    if (start < 0) {
      start = 0;
    }
    const hasLlm = healthy.some((entry) => entry.provider.kind === "llm");
    const mtCount = healthy.filter(
      (entry) => entry.provider.kind !== "llm",
    ).length;
    const mtReserveMs = Math.min(
      36_000,
      Math.max(18_000, mtCount * ATTEMPT_BUDGET_MS),
    );
    const llmReserveMs = hasLlm ? Math.max(15_000, this.llmTimeoutMs) : 0;
    const segmentBudgetMs = hasLlm
      ? Math.max(SEGMENT_BUDGET_MS, mtReserveMs + llmReserveMs)
      : Math.max(SEGMENT_BUDGET_MS, mtReserveMs);
    const deadline = Date.now() + segmentBudgetMs;
    let lastError: TranslationError | null = null;
    for (let i = 0; i < healthy.length; i++) {
      request.signal.throwIfCancelled();
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        break;
      }
      const entry = healthy[(start + i) % healthy.length];
      // If an LLM fallback is still ahead in the pool, keep enough budget for it
      // so slow free MT sources never starve a configured LLM fallback.
      let hasUpcomingLlm = false;
      if (entry.provider.kind !== "llm" && hasLlm) {
        for (let j = i + 1; j < healthy.length; j++) {
          if (healthy[(start + j) % healthy.length].provider.kind === "llm") {
            hasUpcomingLlm = true;
            break;
          }
        }
      }
      const availableForEntry = hasUpcomingLlm
        ? remaining - llmReserveMs
        : remaining;
      if (hasUpcomingLlm && availableForEntry < 1500) {
        continue;
      }
      const entryBudgetMs =
        entry.provider.kind === "llm"
          ? Math.max(ATTEMPT_BUDGET_MS, this.llmTimeoutMs)
          : ATTEMPT_BUDGET_MS;
      const attempt = new AttemptDeadline(
        request.signal,
        Math.min(Math.max(1500, availableForEntry), entryBudgetMs),
      );
      try {
        const response = await entry.provider.translate(
          requestForProvider(
            entry.provider,
            request,
            entry.model,
            attempt.signal,
          ),
        );
        recordUsage(entry.provider.id, request.sourceText.length);
        markProviderSuccess(entry.provider.id);
        this.currentId = entry.provider.id;
        return response;
      } catch (error) {
        if (request.signal.cancelled) {
          throw error;
        }
        // Our own slice ran out: record it as a timeout so the next provider
        // gets a turn and the segment is not blamed on the user.
        lastError = attempt.expired
          ? new TranslationError(
              "timeout",
              `${entry.provider.label} did not answer within ${ATTEMPT_BUDGET_MS} ms`,
            )
          : toTranslationError(error);
        recordUsageFailure(entry.provider.id);
        markProviderFailure(entry.provider.id, lastError);
        logger.warn(
          MODULE,
          `${entry.provider.id} failed (${lastError.code}), trying another provider`,
        );
      } finally {
        attempt.dispose();
      }
    }

    // An exhausted segment is a segment failure, never a page failure:
    // `provider_unavailable` above already covers "no backend at all" and is the
    // only case that must stop the whole page. Throwing the real error here lets
    // the reader retry just this segment.
    throw (
      lastError ??
      new TranslationError(
        "provider_unavailable",
        "All translation providers failed",
      )
    );
  }

  /**
   * Kicks the availability probe off without waiting for it.
   *
   * Probing every backend before the first segment added seconds before any text
   * appeared, and a blocked endpoint made it worse. The verdict only feeds the
   * health table, so it can land whenever it is ready - the first attempts
   * simply fail over while it is still in flight.
   */
  private startProbe(): void {
    if (this.probeStarted) {
      return;
    }
    this.probeStarted = true;
    void this.probeAndApply().catch(() => {
      /* probe failures are logged inside and must not affect translation */
    });
  }

  private async probeAndApply(): Promise<void> {
    let results = await this.probe();
    /**
     * A cached probe can still say "everything is down" minutes after the
     * network came back, and an empty pool fails the whole page without a
     * single request - which is exactly "no retry ever happened" to the
     * reader. So before trusting the cached verdict, probe once more with the
     * cache bypassed.
     */
    if (!results.some((result) => result.available) && !this.reprobed) {
      this.reprobed = true;
      resetProbeCache();
      this.probePromise = null;
      logger.info(
        MODULE,
        "auto mode: cached probe reports no available provider, re-probing",
      );
      results = await this.probe();
    }
    const byId = new Map(results.map((result) => [result.providerId, result]));
    for (const entry of this.entries) {
      const result = byId.get(entry.provider.id);
      if (!result) {
        continue;
      }
      if (result.available) {
        markProbeOk(entry.provider.id);
      } else {
        markProbeDown(entry.provider.id);
      }
    }
    const available = results.filter((result) => result.available).length;
    logger.info(
      MODULE,
      `auto mode probe: ${available}/${results.length} provider(s) available ` +
        `[${results.map((r) => `${r.providerId}=${r.available ? "ok" : "fail"}`).join(" ")}]`,
    );
  }

  private async runProbe(): Promise<ProbeResult[]> {
    return Promise.all(
      this.entries.map((entry) =>
        probeProvider(entry.provider, entry.model, this.probeTimeoutMs, true),
      ),
    );
  }

  private describeUnavailable(): string {
    const failed = this.entries.map((entry) => entry.provider.label).join(", ");
    return `No translation provider is available (tried: ${failed}). Check the network or start a local service.`;
  }
}

// --- construction -----------------------------------------------------------

/** Builds the dispatcher for the currently selected translation source. */
export async function createDispatcher(): Promise<Dispatcher> {
  const settings = getTranslationSettings();
  const selected = settings.providerId;

  if (selected === "auto") {
    return createAutoDispatcher(settings);
  }
  if (!isProviderId(selected)) {
    throw new TranslationError(
      "config_missing",
      `Unknown translation provider: ${selected}`,
    );
  }
  const provider = await createProviderById(selected, settings);
  logger.info(MODULE, `using provider ${selected}`);
  return new SingleProviderDispatcher(
    provider,
    providerModel(selected),
    settings.probeTimeoutMs,
  );
}

async function createAutoDispatcher(
  settings: TranslationSettings,
): Promise<Dispatcher> {
  const order = getAutoOrder().filter(isProviderId);
  const entries: Array<{ provider: TranslationProvider; model: string }> = [];
  for (const id of order) {
    try {
      const provider = await createProviderById(id, settings);
      entries.push({ provider, model: providerModel(id) });
    } catch (error) {
      logger.debug(MODULE, `auto mode skips ${id}: ${errorMessage(error)}`);
    }
  }
  if (!entries.length) {
    throw new TranslationError(
      "config_missing",
      "No translation provider is configured. Add an API key or choose a free provider.",
    );
  }
  logger.info(
    MODULE,
    `auto mode pool: ${entries.map((entry) => entry.provider.id).join(", ")}`,
  );
  return new AutoDispatcher(
    entries,
    settings.probeTimeoutMs,
    settings.timeoutMs,
  );
}

/**
 * Probes every catalogue backend, regardless of the current selection, so the
 * settings pane can show which sources work on this machine.
 */
export async function probeAllProviders(): Promise<ProbeResult[]> {
  const settings = getTranslationSettings();
  // Probed in parallel: the settings pane wants every source at once, and each
  // probe carries its own timeout, so the slowest one sets the total time.
  return Promise.all(
    PROVIDER_DESCRIPTORS.map(async (descriptor): Promise<ProbeResult> => {
      let provider: TranslationProvider;
      try {
        provider = await createProviderById(descriptor.id, settings);
      } catch (error) {
        return {
          providerId: descriptor.id,
          label: providerLabel(descriptor.id),
          available: false,
          detail: errorMessage(error),
          ms: 0,
        };
      }
      return probeProvider(
        provider,
        providerModel(descriptor.id),
        settings.probeTimeoutMs,
        false,
      );
    }),
  );
}

// --- helpers ----------------------------------------------------------------

/**
 * Formula meanings are useful only to models that can follow prompt context.
 * Machine-translation providers keep the original placeholder-only request.
 */
function requestForProvider(
  provider: TranslationProvider,
  request: TranslationRequest,
  model: string,
  signal = request.signal,
): TranslationRequest {
  const { formulaMap, ...providerRequest } = request;
  const richFormulaMode =
    provider.kind === "llm" &&
    !!request.richSourceText &&
    !!request.richUserPrompt;
  return {
    ...providerRequest,
    model,
    signal,
    sourceText: richFormulaMode ? request.richSourceText! : request.sourceText,
    systemPrompt: richFormulaMode
      ? (request.richSystemPrompt ?? request.systemPrompt)
      : request.systemPrompt,
    expectsStructured: richFormulaMode,
    userPrompt: richFormulaMode
      ? request.richUserPrompt!
      : provider.kind === "llm" && formulaMap
        ? withFormulaMap(request.userPrompt, formulaMap)
        : request.userPrompt,
  };
}

/** Fatal for a single backend: retrying it inside the pool is pointless. */
function isProviderFatal(error: TranslationError): boolean {
  return (
    error.code === "auth_failed" ||
    error.code === "insufficient_balance" ||
    error.code === "config_missing"
  );
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout?.();
      reject(
        new TranslationError(
          "timeout",
          `${label} did not respond within ${ms} ms`,
        ),
      );
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
