import { TranslationError } from "../../core/errors";
import type { TranslationRequest } from "../translation-provider";
import { ensureOk, httpRequest, parseJson } from "./http";
import { googleLang } from "./lang-codes";
import { MtProvider, type MtProviderOptions } from "./mt-base";

/**
 * Lingva - an open source front end for Google Translate.
 *
 * Free and key-less, with a documented API (`GET /api/v1/<source>/<target>/<text>`
 * returning `{"translation": "..."}`), and it accepts `auto` as the source
 * language. Like the other key-less sources it is unofficial: the public
 * instance can be rate limited or blocked, which is exactly what the settings
 * pane's "test all sources" probe is for. Self-hosted instances work by pointing
 * the endpoint at them.
 */

export interface LingvaOptions extends MtProviderOptions {
  endpoint: string;
}

interface LingvaResponse {
  translation?: string;
  error?: string;
}

export class LingvaProvider extends MtProvider {
  readonly id = "lingva";
  readonly label = "Lingva (free, Google backend)";
  readonly requiresExternalConfig = false;

  constructor(private readonly lingva: LingvaOptions) {
    super(lingva);
  }

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const base = this.lingva.endpoint.replace(/\/+$/, "");
    const source = googleLang(request.sourceLang);
    const target = googleLang(request.targetLang);
    const url = `${base}/api/v1/${encodeURIComponent(source)}/${encodeURIComponent(
      target,
    )}/${encodeURIComponent(text)}`;

    const xhr = await httpRequest({
      method: "GET",
      url,
      headers: { Accept: "application/json" },
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    if (xhr.status === 403) {
      throw new TranslationError(
        "provider_unavailable",
        `Lingva instance blocked the request (HTTP 403)`,
      );
    }
    ensureOk(xhr, this.label);

    const payload = parseJson<LingvaResponse>(xhr, this.label);
    if (payload.error) {
      throw new TranslationError(
        "provider_unavailable",
        `Lingva: ${payload.error}`,
      );
    }
    const translated = payload.translation?.trim();
    if (!translated) {
      throw new TranslationError(
        "empty_response",
        "Lingva returned an empty translation",
      );
    }
    return translated;
  }
}
