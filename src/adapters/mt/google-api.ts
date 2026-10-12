import { TranslationError } from "../../core/errors";
import type { TranslationRequest } from "../translation-provider";
import { requireCredential } from "./auth-http";
import { ensureOk, httpRequest, parseJson } from "./http";
import { googleLang } from "./lang-codes";
import { MtProvider, type MtProviderOptions } from "./mt-base";

/**
 * Google Cloud Translation with an API key.
 *
 * The paid counterpart of the key-less `translate_a/single` source: an API key
 * from a Google Cloud project, a documented contract and no token fingerprinting.
 */

export interface GoogleApiOptions extends MtProviderOptions {
  endpoint: string;
}

interface GoogleApiResponse {
  data?: { translations?: Array<{ translatedText?: string }> };
  error?: { message?: string };
}

export class GoogleApiProvider extends MtProvider {
  readonly id = "googleapi";
  readonly label = "Google Cloud 翻译（需密钥）";
  readonly requiresExternalConfig = true;

  constructor(private readonly google: GoogleApiOptions) {
    super(google);
  }

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const key = requireCredential("provider.google.key", "Google API key");
    const body = new URLSearchParams({
      q: text,
      target: googleLang(request.targetLang),
      format: "text",
    });
    if (request.sourceLang && request.sourceLang !== "auto") {
      body.set("source", googleLang(request.sourceLang));
    }
    const xhr = await httpRequest({
      method: "POST",
      url: `${this.google.endpoint}?key=${encodeURIComponent(key)}`,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);
    const payload = parseJson<GoogleApiResponse>(xhr, this.label);
    const translated = payload.data?.translations?.[0]?.translatedText?.trim();
    if (!translated) {
      throw new TranslationError(
        "empty_response",
        payload.error?.message ?? "Google Cloud returned an empty translation",
      );
    }
    return translated;
  }
}
