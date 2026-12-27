import { TranslationError } from "../../core/errors";
import { logger } from "../../core/logger";
import type { TranslationRequest } from "../translation-provider";
import { ensureOk, httpRequest, parseJson } from "./http";
import { MtProvider, type MtProviderOptions } from "./mt-base";

/**
 * 海词 (dict.cn) translation - free and key-less.
 *
 * dict.cn hands out a temporary Microsoft Translator `appId` to its own web page
 * (`capi.dict.cn/fanyi.php`, which requires the fanyi.dict.cn referer), and that
 * appId is then used against Microsoft's legacy TranslateArray endpoint. This is
 * exactly how zotero-pdf-translate's `haici` source works; the appId is cached
 * for an hour so a page of segments asks for it once.
 */

export interface HaiciOptions extends MtProviderOptions {
  appIdEndpoint: string;
  translateEndpoint: string;
}

interface TranslateArrayEntry {
  TranslatedText?: string;
}

const MODULE = "mt";
const APP_ID_TTL_MS = 60 * 60 * 1000;

export class HaiciProvider extends MtProvider {
  readonly id = "haici";
  readonly label = "海词（免费）";
  readonly requiresExternalConfig = false;

  private appId = "";
  private appIdAt = 0;

  constructor(private readonly haici: HaiciOptions) {
    super(haici);
  }

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const appId = await this.resolveAppId(request);
    const url =
      `${this.haici.translateEndpoint}?appId=${encodeURIComponent(appId)}` +
      `&from=${encodeURIComponent(base(request.sourceLang))}` +
      `&to=${encodeURIComponent(base(request.targetLang))}` +
      `&texts=${encodeURIComponent(JSON.stringify([text]))}`;
    const xhr = await httpRequest({
      method: "GET",
      url,
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);

    const payload = parseJson<TranslateArrayEntry[] | { error?: string }>(
      xhr,
      this.label,
    );
    if (!Array.isArray(payload)) {
      throw new TranslationError(
        "server_error",
        `海词 returned an unexpected response: ${JSON.stringify(payload).slice(0, 120)}`,
      );
    }
    const translated = payload
      .map((entry) => entry?.TranslatedText ?? "")
      .join("")
      .trim();
    if (!translated) {
      throw new TranslationError(
        "empty_response",
        "海词 returned an empty translation",
      );
    }
    return translated;
  }

  /** Fetches and caches the temporary appId dict.cn hands to its own page. */
  private async resolveAppId(request: TranslationRequest): Promise<string> {
    if (this.appId && Date.now() - this.appIdAt < APP_ID_TTL_MS) {
      return this.appId;
    }
    const xhr = await httpRequest({
      method: "GET",
      url: this.haici.appIdEndpoint,
      headers: { Referer: "http://fanyi.dict.cn/" },
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);
    const match = /"(.+?)"/.exec(xhr.responseText ?? "");
    if (!match) {
      throw new TranslationError(
        "provider_unavailable",
        "海词 did not return an appId",
      );
    }
    this.appId = match[1];
    this.appIdAt = Date.now();
    logger.debug(MODULE, "haici: obtained a temporary appId");
    return this.appId;
  }
}

function base(code: string): string {
  if (!code || code === "auto") {
    return "auto";
  }
  return code.split("-")[0];
}
