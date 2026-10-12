import { TranslationError } from "../../core/errors";
import type { TranslationRequest } from "../translation-provider";
import { readCredential, requireCredential } from "./auth-http";
import { ensureOk, httpRequest, parseJson } from "./http";
import { bingLang } from "./lang-codes";
import { MtProvider, type MtProviderOptions } from "./mt-base";

/**
 * Microsoft Translator (Azure Cognitive Services).
 *
 * Needs a subscription key; the region header is optional for global resources
 * and required for regional ones, so it is a preference rather than a constant.
 */

export interface MicrosoftOptions extends MtProviderOptions {
  endpoint: string;
}

interface MicrosoftResponse {
  translations?: Array<{ text?: string }>;
}

export class MicrosoftProvider extends MtProvider {
  readonly id = "microsoft";
  readonly label = "微软翻译（需密钥）";
  readonly requiresExternalConfig = true;

  constructor(private readonly microsoft: MicrosoftOptions) {
    super(microsoft);
  }

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const key = requireCredential(
      "provider.microsoft.key",
      "Microsoft Translator key",
    );
    const region = readCredential("provider.microsoft.region");
    const params = new URLSearchParams({
      "api-version": "3.0",
      to: bingLang(request.targetLang),
    });
    if (request.sourceLang && request.sourceLang !== "auto") {
      params.set("from", bingLang(request.sourceLang));
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Ocp-Apim-Subscription-Key": key,
    };
    if (region) {
      headers["Ocp-Apim-Subscription-Region"] = region;
    }
    const xhr = await httpRequest({
      method: "POST",
      url: `${this.microsoft.endpoint}?${params.toString()}`,
      headers,
      body: JSON.stringify([{ Text: text }]),
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);
    const payload = parseJson<MicrosoftResponse[]>(xhr, this.label);
    const translated = payload[0]?.translations?.[0]?.text?.trim();
    if (!translated) {
      throw new TranslationError(
        "empty_response",
        "Microsoft Translator returned an empty translation",
      );
    }
    return translated;
  }
}
