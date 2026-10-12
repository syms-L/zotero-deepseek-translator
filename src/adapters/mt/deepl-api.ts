import { TranslationError } from "../../core/errors";
import type { TranslationRequest } from "../translation-provider";
import { requireCredential } from "./auth-http";
import { ensureOk, httpRequest, parseJson } from "./http";
import { deeplLang } from "./lang-codes";
import { MtProvider, type MtProviderOptions } from "./mt-base";

/**
 * DeepL's official API.
 *
 * The difference from the key-less DeepLX source is stability and quality: this
 * one needs a key from deepl.com (free tier included) and works over HTTPS with
 * a documented contract. The free and paid hosts differ (`api-free.deepl.com`
 * vs `api.deepl.com`), which is what the endpoint preference is for.
 */

export interface DeeplApiOptions extends MtProviderOptions {
  endpoint: string;
}

interface DeeplResponse {
  translations?: Array<{ text?: string }>;
  message?: string;
}

export class DeeplApiProvider extends MtProvider {
  readonly id = "deeplapi";
  readonly label = "DeepL API（需密钥）";
  readonly requiresExternalConfig = true;

  constructor(private readonly deepl: DeeplApiOptions) {
    super(deepl);
  }

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const key = requireCredential("provider.deepl.key", "DeepL API key");
    const body = new URLSearchParams({
      text,
      target_lang: deeplLang(request.targetLang).toUpperCase(),
    });
    if (request.sourceLang && request.sourceLang !== "auto") {
      body.set("source_lang", deeplLang(request.sourceLang).toUpperCase());
    }
    const xhr = await httpRequest({
      method: "POST",
      url: this.deepl.endpoint,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `DeepL-Auth-Key ${key}`,
      },
      body: body.toString(),
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);
    const payload = parseJson<DeeplResponse>(xhr, this.label);
    const translated = payload.translations?.[0]?.text?.trim();
    if (!translated) {
      throw new TranslationError(
        "empty_response",
        payload.message ?? "DeepL returned an empty translation",
      );
    }
    return translated;
  }
}
