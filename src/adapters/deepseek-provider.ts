import {
  TranslationError,
  codeFromStatus,
  parseRetryAfter,
} from "../core/errors";
import { logger } from "../core/logger";
import { validateTranslation } from "./response-validation";
import { raceCancellation, withRetry } from "./retry";
import type {
  CancellationSignal,
  TranslationProvider,
  TranslationRequest,
  TranslationResponse,
} from "./translation-provider";
import { DEFAULT_MODEL } from "../storage/credential-store";

/**
 * DeepSeek, through its OpenAI-compatible endpoint.
 *
 * Why an own HTTP call instead of the `openai` SDK: the SDK targets Node and
 * would drag Node-only modules into a Gecko sandbox, while the compatible API
 * is a single POST. It also lets retry, timeout and cancellation live in one
 * testable place (docs/architecture.md, decision D2).
 *
 * Verified against the live API: `https://api.deepseek.com/chat/completions`,
 * models `deepseek-flash` / `deepseek-v4-pro`, and 400/401/402/422/429/500/503
 * as the error vocabulary.
 */

const MODULE = "deepseek";

export interface DeepSeekOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  maxRetries: number;
  /** DeepSeek enables thinking mode by default; translation does not need it. */
  thinkingEnabled: boolean;
  reasoningEffort: string;
}

interface ChatCompletionResponse {
  model?: string;
  choices?: Array<{
    message?: { content?: string | null };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
  error?: { message?: string; code?: string };
}

export class DeepSeekProvider implements TranslationProvider {
  readonly id = "deepseek";
  readonly label = "DeepSeek";
  readonly defaultModel = DEFAULT_MODEL;
  readonly kind = "llm" as const;
  readonly requiresSecret = true;
  readonly requiresExternalConfig = false;

  constructor(private readonly options: DeepSeekOptions) {}

  async translate(request: TranslationRequest): Promise<TranslationResponse> {
    const body: Record<string, unknown> = {
      model: request.model ?? this.defaultModel,
      messages: [
        { role: "system", content: request.systemPrompt },
        { role: "user", content: request.userPrompt },
      ],
      stream: false,
    };
    if (request.maxOutputTokens) {
      body.max_tokens = request.maxOutputTokens;
    }
    if (request.expectsStructured) {
      body.response_format = { type: "json_object" };
    }
    // Thinking mode doubles latency and output cost for a task that does not
    // benefit from it; it is opt-in in the settings. Standard chat mode uses a
    // low temperature for stable academic terminology and reliable JSON output.
    body.thinking = {
      type: this.options.thinkingEnabled ? "enabled" : "disabled",
    };
    if (this.options.thinkingEnabled) {
      body.reasoning_effort = this.options.reasoningEffort;
    } else {
      body.temperature = 0.2;
    }

    let responseFormatFallbackUsed = false;
    let truncationExpanded = false;
    return withRetry(
      async () => {
        try {
          return await this.callOnce(body, request);
        } catch (error) {
          // Some third-party OpenAI-compatible gateways reject response_format
          // with HTTP 400; drop it once and retry seamlessly.
          if (
            !responseFormatFallbackUsed &&
            body.response_format &&
            error instanceof TranslationError &&
            error.code === "bad_request"
          ) {
            responseFormatFallbackUsed = true;
            delete body.response_format;
            logger.warn(
              MODULE,
              "gateway rejected response_format=json_object, retrying without it",
            );
            return await this.callOnce(body, request);
          }
          // If a dense math paragraph hit max_tokens, expand once up to 8192
          // instead of failing the segment outright.
          if (
            !truncationExpanded &&
            error instanceof TranslationError &&
            error.code === "truncated_response"
          ) {
            const currentCap =
              typeof body.max_tokens === "number" ? body.max_tokens : 2048;
            if (currentCap < 8192) {
              truncationExpanded = true;
              body.max_tokens = Math.min(8192, Math.max(2048, currentCap * 2));
              logger.warn(
                MODULE,
                `response truncated at ${currentCap} tokens, retrying with max_tokens=${body.max_tokens}`,
              );
              return await this.callOnce(body, request);
            }
          }
          throw error;
        }
      },
      {
        maxRetries: this.options.maxRetries,
        signal: request.signal,
        onRetry: (attempt, error, delay) =>
          logger.warn(
            MODULE,
            `attempt ${attempt + 1}/${this.options.maxRetries + 1} failed (${
              error.code
            }), retrying in ${delay} ms`,
          ),
      },
    );
  }

  async testConnection(
    model: string,
    signal?: CancellationSignal,
  ): Promise<{ model: string; detail: string }> {
    const response = await this.translate({
      sourceText: "",
      systemPrompt: "Reply with the single word: ok",
      userPrompt: "ping",
      sourceLang: "en",
      targetLang: "en",
      model: model || this.defaultModel,
      signal:
        signal ??
        (new (class {
          cancelled = false;
          onCancel(): void {}
          throwIfCancelled(): void {}
        })() as CancellationSignal),
      maxOutputTokens: 8,
    });
    return {
      model: response.model,
      detail: response.targetText.slice(0, 40),
    };
  }

  private async callOnce(
    body: Record<string, unknown>,
    request: TranslationRequest,
  ): Promise<TranslationResponse> {
    const url = `${this.options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    let cancelRequest: (() => void) | null = null;
    /**
     * A cancel that arrives before Zotero has handed us its canceller is
     * remembered and delivered as soon as the canceller arrives; otherwise it
     * was dropped and the request kept the page waiting.
     */
    let cancelRequested = request.signal.cancelled;
    request.signal.onCancel(() => {
      cancelRequested = true;
      cancelRequest?.();
    });

    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let xhr: XMLHttpRequest;
    try {
      // Must be called as a method: Zotero.HTTP.request() internally uses
      // `this._requestInternal`, so detaching it (e.g. assigning it to a local)
      // fails with "this._requestInternal is not a function".
      //
      // The cast only adds `noRetryOnThrottle`, which exists at runtime
      // (verified in chrome/content/zotero/xpcom/http.js) but is missing from
      // the zotero-types declarations.
      const options = {
        body: JSON.stringify(body),
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.options.apiKey}`,
        },
        responseType: "text",
        timeout: this.options.timeoutMs,
        // We classify statuses and do our own retrying; Zotero's own 429/5xx
        // retry would stack on top of ours and duplicate requests.
        successCodes: false,
        errorDelayMax: 0,
        noRetryOnThrottle: true,
        logBodyLength: 0,
        cancellerReceiver: (cancel: () => void) => {
          cancelRequest = cancel;
          if (cancelRequested) {
            cancel();
          }
        },
      } as unknown as Parameters<typeof Zotero.HTTP.request>[2];
      /**
       * A deadline of our own: a gateway that accepts the connection and then
       * answers nothing is not guaranteed to trip the XHR timeout, and a page
       * must never wait on it.
       */
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          cancelRequest?.();
          reject(
            new Error(
              `The request timed out after ${this.options.timeoutMs} ms`,
            ),
          );
        }, this.options.timeoutMs);
      });
      xhr = await raceCancellation(
        Promise.race([Zotero.HTTP.request("POST", url, options), deadline]),
        request.signal,
      );
    } catch (error) {
      request.signal.throwIfCancelled();
      const message = error instanceof Error ? error.message : String(error);
      const isTimeout = /timeout|timed out|NS_BINDING_ABORTED/i.test(message);
      logger.warn(
        MODULE,
        `HTTP request to ${url} failed: ${message}` +
          (error instanceof Error && error.stack
            ? ` | ${error.stack.split("\n")[1] ?? ""}`
            : ""),
      );
      throw new TranslationError(
        isTimeout ? "timeout" : "network",
        isTimeout ? "The request timed out" : "The request could not be sent",
      );
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }

    request.signal.throwIfCancelled();
    const elapsed = Date.now() - startedAt;

    if (xhr.status !== 200) {
      const detail = extractErrorMessage(xhr.responseText ?? "");
      throw new TranslationError(
        codeFromStatus(xhr.status),
        detail || `HTTP ${xhr.status}`,
        {
          status: xhr.status,
          retryAfterMs: parseRetryAfter(xhr.getResponseHeader("Retry-After")),
        },
      );
    }

    let payload: ChatCompletionResponse;
    try {
      payload = JSON.parse(xhr.responseText ?? "") as ChatCompletionResponse;
    } catch {
      throw new TranslationError(
        "empty_response",
        "The response was not valid JSON",
      );
    }

    const choice = payload.choices?.[0];
    const text = choice?.message?.content ?? "";
    const finishReason = choice?.finish_reason ?? null;
    logger.debug(
      MODULE,
      `response in ${elapsed} ms: model=${payload.model ?? "?"} finish=${finishReason ?? "?"} ` +
        `chars=${text.length} prompt=${payload.usage?.prompt_tokens ?? "?"} completion=${payload.usage?.completion_tokens ?? "?"}`,
    );

    if (!text.trim()) {
      throw new TranslationError(
        "empty_response",
        "The model returned an empty translation",
      );
    }
    if (finishReason === "length") {
      // Partial output must never be treated as a finished translation.
      throw new TranslationError(
        "truncated_response",
        "The translation was cut off by the output limit",
      );
    }

    /**
     * An OpenAI-compatible gateway can answer 200 with a proxy error page or an
     * error sentence in `content`; both would otherwise be drawn on the page.
     */
    const verdict = validateTranslation({
      sourceText: request.sourceText,
      targetText: text,
      provider: this.id,
      providerKind: "llm",
      targetLang: request.targetLang,
      allowStructured: !!request.expectsStructured,
    });
    if (!verdict.valid) {
      logger.warn(MODULE, `rejected a response (${verdict.reason})`);
      throw new TranslationError("invalid_response", verdict.reason);
    }

    return {
      targetText: text.trim(),
      model: payload.model ?? request.model ?? this.defaultModel,
      finishReason,
      structuredExpected: request.expectsStructured,
      usage: {
        promptTokens: payload.usage?.prompt_tokens,
        completionTokens: payload.usage?.completion_tokens,
      },
    };
  }
}

function extractErrorMessage(responseText: string): string {
  try {
    const parsed = JSON.parse(responseText) as ChatCompletionResponse;
    const message = parsed.error?.message;
    return typeof message === "string" ? message : "";
  } catch {
    return "";
  }
}
