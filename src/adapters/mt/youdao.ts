import { TranslationError } from "../../core/errors";
import type { TranslationRequest } from "../translation-provider";
import { ensureOk, httpRequest, parseJson } from "./http";
import { MtProvider, type MtProviderOptions } from "./mt-base";

/**
 * Youdao's web demo endpoint - free and key-less.
 *
 * This is the same endpoint zotero-pdf-translate uses: the public demo behind
 * fanyi.youdao.com. The old `http://fanyi.youdao.com/translate` open endpoint now
 * redirects to an error page, so `aidemo.youdao.com/trans` is what is left. It is
 * unofficial and can be rate limited, which is why every source is probed before
 * a page is translated.
 */

export interface YoudaoOptions extends MtProviderOptions {
  endpoint: string;
}

interface YoudaoResponse {
  errorCode?: string | number;
  code?: string | number;
  msg?: string;
  translation?: string[];
}

export class YoudaoProvider extends MtProvider {
  readonly id = "youdao";
  readonly label = "有道翻译（免费）";
  readonly requiresExternalConfig = false;

  constructor(private readonly youdao: YoudaoOptions) {
    super(youdao);
  }

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const params = new URLSearchParams({
      from: youdaoLang(request.sourceLang),
      to: youdaoLang(request.targetLang),
      q: text,
    });
    const xhr = await httpRequest({
      method: "POST",
      url: this.youdao.endpoint,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);

    const payload = parseJson<YoudaoResponse>(xhr, this.label);
    if (
      payload.code !== undefined &&
      String(payload.code) !== "0" &&
      String(payload.code) !== "200"
    ) {
      throw new TranslationError(
        "provider_unavailable",
        `Youdao web demo rejected request (${payload.code}: ${payload.msg ?? ""})`,
      );
    }
    if (payload.errorCode && String(payload.errorCode) !== "0") {
      throw new TranslationError(
        "server_error",
        `Youdao error code ${payload.errorCode}`,
      );
    }
    const parts = Array.isArray(payload.translation) ? payload.translation : [];
    const translated = parts.join("\n").trim();
    if (!translated) {
      throw new TranslationError(
        "empty_response",
        "Youdao returned an empty translation",
      );
    }
    return translated;
  }
}

/** Youdao's web API wants zh-CHS/zh-CHT rather than zh-CN/zh-TW. */
export function youdaoLang(code: string): string {
  switch (code) {
    case "zh-CN":
    case "zh-SG":
    case "zh-Hans":
      return "zh-CHS";
    case "zh-TW":
    case "zh-HK":
    case "zh-MO":
    case "zh-Hant":
      return "zh-CHT";
    case "":
      return "auto";
    default:
      return code.split("-")[0];
  }
}
