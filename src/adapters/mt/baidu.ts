import { TranslationError } from "../../core/errors";
import type { TranslationRequest } from "../translation-provider";
import { requireCredential } from "./auth-http";
import { ensureOk, httpRequest, parseJson } from "./http";
import { MtProvider, type MtProviderOptions } from "./mt-base";

/**
 * 百度翻译开放平台.
 *
 * Documented request: `sign = md5(appid + q + salt + key)`, which is why the
 * adapter needs MD5 - available from Zotero itself. Reachable from mainland
 * China, where most of the free sources above are not.
 */

export interface BaiduOptions extends MtProviderOptions {
  endpoint: string;
}

interface BaiduResponse {
  trans_result?: Array<{ dst?: string }>;
  error_code?: string;
  error_msg?: string;
}

export class BaiduProvider extends MtProvider {
  readonly id = "baidu";
  readonly label = "百度翻译（需密钥）";
  readonly requiresExternalConfig = true;

  constructor(private readonly baidu: BaiduOptions) {
    super(baidu);
  }

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const appId = requireCredential("provider.baidu.appid", "Baidu appid");
    const key = requireCredential("provider.baidu.key", "Baidu key");
    const salt = String(Date.now());
    const sign = md5(`${appId}${text}${salt}${key}`);
    const body = new URLSearchParams({
      q: text,
      from: baiduLang(request.sourceLang),
      to: baiduLang(request.targetLang) || "zh",
      appid: appId,
      salt,
      sign,
    });
    const xhr = await httpRequest({
      method: "POST",
      url: this.baidu.endpoint,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);
    const payload = parseJson<BaiduResponse>(xhr, this.label);
    if (payload.error_code && payload.error_code !== "52000") {
      const code = classifyBaiduError(payload.error_code);
      throw new TranslationError(
        code,
        `百度翻译 ${payload.error_code}: ${payload.error_msg ?? ""}`,
        payload.error_code === "54005" ? { retryAfterMs: 3000 } : {},
      );
    }
    const translated = (payload.trans_result ?? [])
      .map((entry) => entry.dst ?? "")
      .join("\n")
      .trim();
    if (!translated) {
      throw new TranslationError(
        "empty_response",
        "百度翻译 returned an empty translation",
      );
    }
    return translated;
  }
}

/** Maps Baidu Translate business error codes to typed TranslationError codes. */
export function classifyBaiduError(
  code: string,
):
  | "timeout"
  | "server_error"
  | "auth_failed"
  | "insufficient_balance"
  | "rate_limited"
  | "bad_request" {
  switch (code) {
    case "52001":
      return "timeout";
    case "52002":
      return "server_error";
    case "52003":
    case "54001":
    case "58000":
    case "58002":
    case "90107":
      return "auth_failed";
    case "54004":
      return "insufficient_balance";
    case "54003":
    case "54005":
      return "rate_limited";
    default:
      return "bad_request";
  }
}

/** Baidu wants "auto" for detection and plain base codes otherwise. */
function baiduLang(code: string): string {
  if (!code || code === "auto") {
    return "auto";
  }
  const base = code.split("-")[0];
  return base === "zh" ? "zh" : base;
}

/** Zotero ships MD5; the plugin sandbox has no crypto module of its own. */
function md5(value: string): string {
  const fn = (
    Zotero as unknown as {
      Utilities?: {
        Internal?: { md5?: (text: string, base64: boolean) => string };
      };
    }
  ).Utilities?.Internal?.md5;
  if (typeof fn !== "function") {
    throw new TranslationError(
      "config_missing",
      "This Zotero build does not expose Utilities.Internal.md5, which 百度翻译 requires",
    );
  }
  return fn(value, false);
}
