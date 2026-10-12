import { TranslationError } from "../../core/errors";
import type { TranslationRequest } from "../translation-provider";
import { ensureOk, httpRequest, parseJson } from "./http";
import { MtProvider, type MtProviderOptions } from "./mt-base";

/**
 * 火山引擎 (Volcengine) web translation - free and key-less.
 *
 * The endpoint is the one the Volcengine browser extension uses; it needs no
 * account. Same shape as zotero-pdf-translate's `huoshanweb` source.
 */

export interface HuoshanOptions extends MtProviderOptions {
  endpoint: string;
}

interface HuoshanResponse {
  translation?: string;
  message?: string;
}

export class HuoshanProvider extends MtProvider {
  readonly id = "huoshan";
  readonly label = "火山翻译（免费）";
  readonly requiresExternalConfig = false;

  constructor(private readonly huoshan: HuoshanOptions) {
    super(huoshan);
  }

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const xhr = await httpRequest({
      method: "POST",
      url: this.huoshan.endpoint,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_language: base(request.sourceLang),
        target_language: base(request.targetLang),
        text,
      }),
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);

    const payload = parseJson<HuoshanResponse>(xhr, this.label);
    const translated = payload.translation?.trim();
    if (!translated) {
      throw new TranslationError(
        "empty_response",
        payload.message
          ? `Volcengine: ${payload.message}`
          : "Volcengine returned an empty translation",
      );
    }
    return translated;
  }
}

function base(code: string): string {
  if (!code || code === "auto") {
    return "auto";
  }
  return code.split("-")[0];
}
