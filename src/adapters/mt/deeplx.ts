import { TranslationError } from "../../core/errors";
import type { TranslationRequest } from "../translation-provider";
import { ensureOk, httpRequest, parseJson } from "./http";
import { deeplLang } from "./lang-codes";
import { MtProvider, type MtProviderOptions } from "./mt-base";

/**
 * DeepL through its own web front-end (`www2.deepl.com/jsonrpc`).
 *
 * This reproduces the request the DeepL browser extension sends: a JSON-RPC
 * `LMT_handle_texts` call with the extension's Origin/Referer and the peculiar
 * "method": spacing DeepL uses as a lightweight fingerprint. No account and no
 * key, but it is unofficial and can break. The endpoint can be pointed at a
 * self-hosted DeepLX server instead.
 */

export interface DeeplxOptions extends MtProviderOptions {
  endpoint: string;
}

interface DeeplxResponse {
  result?: { texts?: Array<{ text?: string }> };
  /** Standard self-hosted DeepLX (`POST /translate`) response field. */
  data?: string;
  code?: number;
  message?: string;
}

const EXTENSION_ORIGIN = "chrome-extension://cofdbpoegempjloogbagkncekinflcnj";
const DEEPL_DEPRECATED_NOTICE =
  /older version of deepl|update to the latest version|旧版本的\s*deepl/i;

export class DeeplxProvider extends MtProvider {
  readonly id = "deeplx";
  readonly label = "DeepL / DeepLX";
  readonly requiresExternalConfig = false;

  constructor(private readonly deeplx: DeeplxOptions) {
    super(deeplx);
  }

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const isOfficialJsonRpc = /deepl\.com\/jsonrpc/i.test(this.deeplx.endpoint);
    if (!isOfficialJsonRpc) {
      return this.requestSelfHostedDeeplx(text, request);
    }
    const id = 1000 * (Math.floor(Math.random() * 99999) + 8300000) + 1;
    const timestamp = Date.now();
    const iCounts = (text.match(/i/g) || []).length + 1;
    let body = JSON.stringify({
      jsonrpc: "2.0",
      method: "LMT_handle_texts",
      id,
      params: {
        texts: [{ text, requestAlternatives: 3 }],
        splitting: "newlines",
        lang: {
          source_lang_user_selected: deeplLang(request.sourceLang),
          target_lang: deeplLang(request.targetLang),
        },
        timestamp: timestamp - (timestamp % iCounts) + iCounts,
        commonJobParams: { wasSpoken: false, transcribe_as: "" },
      },
    });
    // DeepL's front-end sends the width of whitespace after "method" according
    // to a simple rule; the server checks it.
    body =
      (id + 5) % 29 === 0 || (id + 3) % 13 === 0
        ? body.replace('"method":"', '"method" : "')
        : body.replace('"method":"', '"method": "');

    const separator = this.deeplx.endpoint.includes("?") ? "&" : "?";
    const url = `${this.deeplx.endpoint}${separator}client=chrome-extension,1.28.0&method=LMT_handle_jobs`;

    const xhr = await httpRequest({
      method: "POST",
      url,
      headers: {
        Accept: "*/*",
        Authorization: "None",
        "Content-Type": "application/json",
        Origin: EXTENSION_ORIGIN,
        Referer: "https://www.deepl.com/",
        "User-Agent":
          "DeepLBrowserExtension/1.28.0 Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
          "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36",
      },
      body,
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);

    const payload = parseJson<DeeplxResponse>(xhr, this.label);
    const translated = payload.result?.texts?.[0]?.text;
    if (!translated || !translated.trim()) {
      throw new TranslationError(
        "empty_response",
        "DeepL returned an empty translation",
      );
    }
    if (DEEPL_DEPRECATED_NOTICE.test(translated)) {
      throw new TranslationError(
        "provider_unavailable",
        "DeepL web endpoint rejected the legacy client version; configure a self-hosted DeepLX endpoint or DeepL API key",
      );
    }
    return translated;
  }

  /** Standard open-source DeepLX protocol (`POST /translate`). */
  private async requestSelfHostedDeeplx(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const xhr = await httpRequest({
      method: "POST",
      url: this.deeplx.endpoint,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text,
        source_lang: deeplLang(request.sourceLang),
        target_lang: deeplLang(request.targetLang),
      }),
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);
    const payload = parseJson<DeeplxResponse>(xhr, this.label);
    if (typeof payload.code === "number" && payload.code >= 400) {
      throw new TranslationError(
        "provider_unavailable",
        `DeepLX error ${payload.code}: ${payload.message ?? ""}`,
      );
    }
    const translated =
      payload.data?.trim() || payload.result?.texts?.[0]?.text?.trim() || "";
    if (!translated) {
      throw new TranslationError(
        "empty_response",
        "DeepLX returned an empty translation",
      );
    }
    if (DEEPL_DEPRECATED_NOTICE.test(translated)) {
      throw new TranslationError(
        "provider_unavailable",
        "DeepLX upstream returned a deprecated-client notice",
      );
    }
    return translated;
  }
}
