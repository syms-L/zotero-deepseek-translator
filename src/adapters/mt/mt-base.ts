import { logger } from "../../core/logger";
import { TranslationError } from "../../core/errors";
import { validateTranslation } from "../response-validation";
import { raceCancellation, sleep, withRetry } from "../retry";
import {
  Cancellation,
  type CancellationSignal,
  type TranslationProvider,
  type TranslationRequest,
  type TranslationResponse,
} from "../translation-provider";
import { joinChunks, splitIntoChunks } from "./chunk";

const MODULE = "mt";

export interface MtProviderOptions {
  timeoutMs: number;
  maxRetries: number;
  /** Texts longer than this are split before they are sent. */
  chunkChars: number;
  /** Minimum spacing between two request starts, in ms (rate limiting). */
  minIntervalMs: number;
  /** Language used by the connection test (a tiny "hello" translation). */
  probeSourceLang?: string;
  probeTargetLang?: string;
}

/**
 * Base class for every machine-translation backend.
 *
 * Its only job is the layer the individual services should not each re-implement:
 *  1. **chunking** - split long text on sentence boundaries (`chunkChars`);
 *  2. **rate limiting** - never start two requests to the same service closer
 *     together than `minIntervalMs`, even when several page workers call in
 *     parallel;
 *  3. **retry + backoff** - retry only the failures that can succeed later,
 *     abort immediately on cancellation.
 *
 * A concrete backend therefore only implements `requestChunk`: a single HTTP
 * round trip for one already-sized chunk of text.
 */
export abstract class MtProvider implements TranslationProvider {
  readonly kind = "mt" as const;
  readonly defaultModel = "";
  readonly requiresSecret = false;
  abstract readonly id: string;
  abstract readonly label: string;
  abstract readonly requiresExternalConfig: boolean;
  /** Optional hard per-request character cap enforced by the backend. */
  protected readonly maxChunkChars?: number;

  /** Promise chain used to space request starts out (see `acquire`). */
  private gate: Promise<void> = Promise.resolve();
  private lastRequestAt = 0;

  constructor(protected readonly options: MtProviderOptions) {}

  async translate(request: TranslationRequest): Promise<TranslationResponse> {
    const effectiveChunkChars = this.maxChunkChars
      ? Math.min(this.options.chunkChars, this.maxChunkChars)
      : this.options.chunkChars;
    const chunks = splitIntoChunks(request.sourceText, effectiveChunkChars);
    const parts: string[] = [];
    for (const chunk of chunks) {
      request.signal.throwIfCancelled();
      const translated = await this.translateChunk(chunk, request);
      /**
       * Free endpoints answer with their error text and a 200 status. Without
       * this check that text is stored as the translation and drawn on the page.
       */
      const verdict = validateTranslation({
        sourceText: chunk,
        targetText: translated,
        provider: this.id,
        providerKind: "mt",
        targetLang: request.targetLang,
      });
      if (!verdict.valid) {
        logger.warn(
          MODULE,
          `${this.id}: rejected a response (${verdict.reason})`,
        );
        throw new TranslationError("invalid_response", verdict.reason);
      }
      parts.push(translated);
    }
    return {
      targetText: joinChunks(parts),
      model: this.id,
      finishReason: "stop",
    };
  }

  async testConnection(): Promise<{ model: string; detail: string }> {
    const startedAt = Date.now();
    const response = await this.translate({
      sourceText: "Hello world",
      systemPrompt: "",
      userPrompt: "",
      sourceLang: this.options.probeSourceLang ?? "auto",
      targetLang: this.options.probeTargetLang ?? "zh-CN",
      signal: new Cancellation(),
    });
    const elapsed = Date.now() - startedAt;
    return {
      model: this.id,
      detail: `${response.targetText.slice(0, 40)} (${elapsed} ms)`,
    };
  }

  /** One HTTP round trip for one chunk. Concrete backends implement this. */
  protected abstract requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string>;

  private translateChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    return withRetry(() => this.requestChunkWithGate(text, request), {
      maxRetries: this.options.maxRetries,
      signal: request.signal,
      onRetry: (attempt, error, delay) =>
        logger.warn(
          MODULE,
          `${this.id}: attempt ${attempt + 1} failed (${error.code}), retrying in ${delay} ms`,
        ),
    });
  }

  private async requestChunkWithGate(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const release = await this.acquire(request.signal);
    try {
      return await this.requestChunk(text, request);
    } finally {
      release();
    }
  }

  /**
   * Enforces the minimum interval between request starts.
   *
   * Several page workers share one provider instance, so the spacing has to be
   * enforced here rather than by the caller. The gate is a promise chain: each
   * acquirer waits for the previous one and releases immediately, so requests
   * may overlap in flight but never start closer together than `minIntervalMs`.
   */
  private async acquire(signal: CancellationSignal): Promise<() => void> {
    const prior = this.gate;
    let release!: () => void;
    this.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      /**
       * Waiting for the previous request has to be cancellable as well: the
       * request in front can be the very one the reader is trying to stop, and a
       * wait that ignored the signal left the page stuck behind it with the
       * cancel button doing nothing.
       */
      await raceCancellation(prior, signal);
      const wait = this.lastRequestAt + this.options.minIntervalMs - Date.now();
      if (wait > 0) {
        await sleep(wait, signal);
      }
      this.lastRequestAt = Date.now();
    } catch (error) {
      // The next waiter is chained on `this.gate`; failing to release it here
      // would deadlock every later request, so release before propagating.
      release();
      throw error;
    }
    return release;
  }
}
