import { logger } from "../../core/logger";
import { TranslationError } from "../../core/errors";
import { SerialExecutor } from "../../utils/serial-executor";
import { validateTranslation } from "../response-validation";
import { sleep, withRetry } from "../retry";
import {
  Cancellation,
  type CancellationSignal,
  type TranslationProvider,
  type TranslationRequest,
  type TranslationResponse,
} from "../translation-provider";
import { joinChunks, splitIntoChunks } from "./chunk";

const MODULE = "mt";

/** Picks a short probe phrase that actually matches the configured source language. */
function probePayload(
  sourceLang?: string,
  targetLang?: string,
): { text: string; sourceLang: string; targetLang: string } {
  const src = sourceLang && sourceLang !== "auto" ? sourceLang : "en";
  const tgt = targetLang || "zh-CN";
  const srcBase = src.split("-")[0].toLowerCase();
  const tgtBase = tgt.split("-")[0].toLowerCase();
  // If user configured source === target, probe with a distinct pair so connectivity
  // is tested instead of triggering same-language echo or MyMemory 403 errors.
  if (srcBase === tgtBase) {
    return srcBase === "en"
      ? { text: "你好世界", sourceLang: "zh-CN", targetLang: tgt }
      : { text: "Hello world", sourceLang: "en", targetLang: tgt };
  }
  switch (srcBase) {
    case "zh":
      return { text: "你好世界", sourceLang: src, targetLang: tgt };
    case "ja":
      return { text: "こんにちは世界", sourceLang: src, targetLang: tgt };
    case "de":
      return { text: "Hallo Welt", sourceLang: src, targetLang: tgt };
    case "fr":
      return { text: "Bonjour le monde", sourceLang: src, targetLang: tgt };
    default:
      return { text: "Hello world", sourceLang: src, targetLang: tgt };
  }
}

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

  /** Serializes only request-start pacing so HTTP calls may overlap in flight. */
  private readonly startGate = new SerialExecutor();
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

  async testConnection(
    _model?: string,
    signal?: CancellationSignal,
  ): Promise<{ model: string; detail: string }> {
    const startedAt = Date.now();
    const probe = probePayload(
      this.options.probeSourceLang,
      this.options.probeTargetLang,
    );
    const response = await this.translate({
      sourceText: probe.text,
      systemPrompt: "",
      userPrompt: "",
      sourceLang: probe.sourceLang,
      targetLang: probe.targetLang,
      signal: signal ?? new Cancellation(),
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
    // Only pace the request start; release immediately so in-flight HTTP calls
    // can overlap according to `perf.concurrency`, and cancelled waiters never
    // break the rate-limit spacing for later callers.
    await this.paceStart(request.signal);
    return this.requestChunk(text, request);
  }

  private paceStart(signal: CancellationSignal): Promise<void> {
    return this.startGate.run(async () => {
      signal.throwIfCancelled();
      const wait = this.lastRequestAt + this.options.minIntervalMs - Date.now();
      if (wait > 0) {
        await sleep(wait, signal);
      }
      signal.throwIfCancelled();
      this.lastRequestAt = Date.now();
    });
  }
}
