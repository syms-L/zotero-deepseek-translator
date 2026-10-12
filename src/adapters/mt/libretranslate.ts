import { TranslationError } from "../../core/errors";
import type { TranslationRequest } from "../translation-provider";
import { ensureOk, httpRequest, parseJson } from "./http";
import { libreLang } from "./lang-codes";
import { MtProvider, type MtProviderOptions } from "./mt-base";

/**
 * LibreTranslate - the self-hosted option.
 *
 * The user runs the server (usually `docker run ... libretranslate`), so this
 * backend is marked as needing external configuration. It is entirely offline
 * once running, which makes it the zero-cost fallback that does not depend on
 * any third party staying up.
 */

export interface LibreTranslateOptions extends MtProviderOptions {
  endpoint: string;
  /** Optional API key for instances that require one. */
  apiKey?: string;
}

interface LibreTranslateResponse {
  translatedText?: string;
  error?: string;
}

export class LibreTranslateProvider extends MtProvider {
  readonly id = "libretranslate";
  readonly label = "LibreTranslate (local)";
  readonly requiresExternalConfig = true;

  constructor(private readonly libre: LibreTranslateOptions) {
    super(libre);
  }

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const endpoint = this.libre.endpoint.replace(/\/+$/, "");
    const body: Record<string, string> = {
      q: text,
      source: libreLang(request.sourceLang),
      target: libreLang(request.targetLang),
      format: "text",
    };
    if (this.libre.apiKey) {
      body.api_key = this.libre.apiKey;
    }

    const xhr = await httpRequest({
      method: "POST",
      url: `${endpoint}/translate`,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);

    const payload = parseJson<LibreTranslateResponse>(xhr, this.label);
    if (payload.error) {
      throw new TranslationError(
        "bad_request",
        `LibreTranslate: ${payload.error}`,
      );
    }
    if (!payload.translatedText || !payload.translatedText.trim()) {
      throw new TranslationError(
        "empty_response",
        "LibreTranslate returned an empty translation",
      );
    }
    return payload.translatedText;
  }
}
