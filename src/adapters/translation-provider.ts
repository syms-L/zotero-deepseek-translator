/**
 * The only thing the translation service knows about a model vendor.
 * Business code must never see a vendor response shape (requirement 7.1).
 *
 * Two families of backends implement this one interface:
 *  - `llm`: prompt driven chat models (DeepSeek, a local OpenAI-compatible
 *           server). They translate from `systemPrompt` + `userPrompt`.
 *  - `mt` : classic machine-translation HTTP services (Google, Bing,
 *           LibreTranslate, ...). They translate `sourceText` directly and
 *           ignore the prompts.
 *
 * The interface stays deliberately small - a backend is "give me this text in
 * that language", nothing more. Chunking, rate limiting and retry are layered
 * on top (see mt/mt-base.ts), so a new backend only has to describe a single
 * HTTP round trip.
 */

/** `llm` = prompt driven chat model; `mt` = machine translation service. */
export type ProviderKind = "llm" | "mt";

export interface TranslationRequest {
  /** The text that must be translated. */
  sourceText: string;
  /** Unmasked paragraph for prompt-driven formula-aware translation. */
  richSourceText?: string;
  /** Prompt for `llm` backends; ignored by `mt` backends. */
  systemPrompt: string;
  /** Prompt for `llm` backends; ignored by `mt` backends. */
  userPrompt: string;
  /** Formula-aware prompt used instead of the placeholder-only prompt by LLMs. */
  richUserPrompt?: string;
  /** System prompt variant that permits `$...$` math markup. */
  richSystemPrompt?: string;
  /**
   * Placeholder-to-formula map. The dispatcher adds it to `userPrompt` only for
   * prompt-driven backends; `mt` backends never receive it.
   */
  formulaMap?: string;
  /** True when the prompt requests the structured translation+MathML response. */
  expectsStructured?: boolean;
  /** Source language code, e.g. "en" or "auto". Used by `mt` backends. */
  sourceLang: string;
  /** Target language code, e.g. "zh-CN". Used by `mt` backends. */
  targetLang: string;
  /**
   * Model id for `llm` backends. The dispatcher fills it in per provider, so a
   * caller that translates through a dispatcher leaves it undefined.
   */
  model?: string;
  /** Cancels the in-flight HTTP request when the user cancels. */
  signal: CancellationSignal;
  maxOutputTokens?: number;
}

export interface TranslationResponse {
  targetText: string;
  model: string;
  finishReason: string | null;
  structuredExpected?: boolean;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
  };
}

/**
 * Cancellation has to work across `Zotero.HTTP.request`, which cancels through
 * a callback rather than an AbortSignal (verified in http.js), so the provider
 * receives this small object instead.
 */
export interface CancellationSignal {
  readonly cancelled: boolean;
  /** Registers a callback invoked when cancellation is requested. */
  onCancel(callback: () => void): void;
  throwIfCancelled(): void;
}

export interface TranslationProvider {
  readonly id: string;
  readonly label: string;
  /** Default model id for this provider. */
  readonly defaultModel: string;
  /** `llm` backends use prompts; `mt` backends translate text directly. */
  readonly kind: ProviderKind;
  /** Whether an API key / secret must be configured before it can be used. */
  readonly requiresSecret: boolean;
  /** Whether the user must run or install something (Docker, local server). */
  readonly requiresExternalConfig: boolean;
  translate(request: TranslationRequest): Promise<TranslationResponse>;
  /** Cheap call used by the "test connection" action. */
  testConnection(
    model: string,
    signal?: CancellationSignal,
  ): Promise<{ model: string; detail: string }>;
}

/** A minimal CancellationSignal implementation. */
export class Cancellation implements CancellationSignal {
  private callbacks: Array<() => void> = [];
  private isCancelled = false;

  get cancelled(): boolean {
    return this.isCancelled;
  }

  onCancel(callback: () => void): void {
    if (this.isCancelled) {
      callback();
      return;
    }
    this.callbacks.push(callback);
  }

  throwIfCancelled(): void {
    if (this.isCancelled) {
      throw new DOMException("The operation was cancelled", "AbortError");
    }
  }

  cancel(): void {
    if (this.isCancelled) {
      return;
    }
    this.isCancelled = true;
    for (const callback of this.callbacks) {
      try {
        callback();
      } catch {
        /* a failing canceller must not stop the others */
      }
    }
    this.callbacks = [];
  }
}
