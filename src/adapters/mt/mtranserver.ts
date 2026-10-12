import { TranslationError } from "../../core/errors";
import type { TranslationRequest } from "../translation-provider";
import { ensureOk, httpRequest, parseJson } from "./http";
import { mtranserverLang } from "./lang-codes";
import { MtProvider, type MtProviderOptions } from "./mt-base";

/**
 * MTranServer - a lightweight self-hosted translation server
 * (https://github.com/xxnuo/MTranServer). Offline, fast and small enough to run
 * on a laptop, which makes it a good local fallback.
 */

export interface MtranserverOptions extends MtProviderOptions {
  endpoint: string;
  /** Optional bearer/authorization token, sent as-is. */
  token?: string;
}

interface MtranserverResponse {
  result?: string;
}

export class MtranserverProvider extends MtProvider {
  readonly id = "mtranserver";
  readonly label = "MTranServer (local)";
  readonly requiresExternalConfig = true;

  constructor(private readonly server: MtranserverOptions) {
    super(server);
  }

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (this.server.token) {
      headers.authorization = this.server.token;
    }

    const xhr = await httpRequest({
      method: "POST",
      url: this.server.endpoint,
      headers,
      body: JSON.stringify({
        text,
        from: mtranserverLang(request.sourceLang),
        to: mtranserverLang(request.targetLang),
      }),
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);

    const payload = parseJson<MtranserverResponse>(xhr, this.label);
    if (!payload.result || !payload.result.trim()) {
      throw new TranslationError(
        "empty_response",
        "MTranServer returned an empty translation",
      );
    }
    return payload.result;
  }
}
