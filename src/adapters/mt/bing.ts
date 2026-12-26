import { TranslationError } from "../../core/errors";
import type { TranslationRequest } from "../translation-provider";
import { ensureOk, httpRequest, parseJson } from "./http";
import { bingLang } from "./lang-codes";
import { MtProvider } from "./mt-base";

/**
 * Bing / Microsoft Translator through the endpoint the Edge browser uses
 * (`edge.microsoft.com/translate/translatetext`). No account and no key, but it
 * identifies callers by User-Agent, so the request pretends to be Edge - the
 * same technique zotero-pdf-translate uses.
 */

const EDGE_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/113.0.0.0 Safari/537.36 Edg/113.0.1774.42";

interface BingResponse {
  0?: { translations?: Array<{ text?: string }> };
}

export class BingProvider extends MtProvider {
  readonly id = "bing";
  readonly label = "Bing Translator (free)";
  readonly requiresExternalConfig = false;

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const rawSource = (request.sourceLang ?? "").trim().toLowerCase();
    const to = bingLang(request.targetLang);
    const params = new URLSearchParams({
      to,
      isEnterpriseClient: "false",
    });
    if (rawSource && rawSource !== "auto") {
      params.set("from", bingLang(request.sourceLang));
    }
    const url = `https://edge.microsoft.com/translate/translatetext?${params.toString()}`;

    const xhr = await httpRequest({
      method: "POST",
      url,
      headers: {
        "content-type": "application/json",
        "User-Agent": EDGE_USER_AGENT,
      },
      body: JSON.stringify([text]),
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);

    const payload = parseJson<BingResponse>(xhr, this.label);
    const translated = payload?.[0]?.translations?.[0]?.text;
    if (!translated || !translated.trim()) {
      throw new TranslationError(
        "empty_response",
        "Bing returned an empty translation",
      );
    }
    return translated;
  }
}
