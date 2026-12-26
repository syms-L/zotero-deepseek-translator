import { TranslationError } from "../../core/errors";
import { requireCredential } from "./auth-http";
import type { TranslationRequest } from "../translation-provider";
import { ensureOk, httpRequest, parseJson } from "./http";
import { MtProvider, type MtProviderOptions } from "./mt-base";
import { youdaoLang } from "./youdao";

/**
 * 有道智云 (Youdao Cloud) translation API.
 *
 * Documented signing: `sign = sha256(appKey + truncate(q) + salt + curtime +
 * secret)` where `truncate` keeps the first and last ten characters for long
 * input. SHA-256 comes from WebCrypto, so no extra dependency is needed.
 */

export interface YoudaoApiOptions extends MtProviderOptions {
  endpoint: string;
}

interface YoudaoApiResponse {
  errorCode?: string;
  translation?: string[];
}

export class YoudaoApiProvider extends MtProvider {
  readonly id = "youdaoapi";
  readonly label = "有道智云（需密钥）";
  readonly requiresExternalConfig = true;

  constructor(private readonly youdao: YoudaoApiOptions) {
    super(youdao);
  }

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const appKey = requireCredential(
      "provider.youdaoapi.appkey",
      "Youdao appKey",
    );
    const secret = requireCredential(
      "provider.youdaoapi.secret",
      "Youdao appSecret",
    );
    const salt = crypto.randomUUID();
    const curtime = String(Math.floor(Date.now() / 1000));
    const truncated =
      text.length > 20
        ? `${text.slice(0, 10)}${text.length}${text.slice(-10)}`
        : text;
    const sign = await sha256(
      `${appKey}${truncated}${salt}${curtime}${secret}`,
    );
    const body = new URLSearchParams({
      q: text,
      from: youdaoLang(request.sourceLang),
      to: youdaoLang(request.targetLang),
      appKey,
      salt,
      sign,
      signType: "v3",
      curtime,
    });
    const xhr = await httpRequest({
      method: "POST",
      url: this.youdao.endpoint,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);
    const payload = parseJson<YoudaoApiResponse>(xhr, this.label);
    if (payload.errorCode && payload.errorCode !== "0") {
      throw new TranslationError(
        classifyYoudaoApiError(payload.errorCode),
        `有道智云 error ${payload.errorCode}`,
      );
    }
    const translated = (payload.translation ?? []).join("\n").trim();
    if (!translated) {
      throw new TranslationError(
        "empty_response",
        "有道智云 returned an empty translation",
      );
    }
    return translated;
  }
}

/** Maps Youdao Cloud API errorCode values to typed TranslationError codes. */
function classifyYoudaoApiError(
  code: string,
): "auth_failed" | "insufficient_balance" | "rate_limited" | "bad_request" {
  switch (code) {
    case "108":
    case "110":
    case "111":
    case "202":
    case "203":
      return "auth_failed";
    case "401":
      return "insufficient_balance";
    case "411":
    case "412":
      return "rate_limited";
    default:
      return "bad_request";
  }
}

async function sha256(value: string): Promise<string> {
  const subtle = (
    globalThis as unknown as {
      crypto: {
        subtle: {
          digest(algorithm: string, data: ArrayBuffer): Promise<ArrayBuffer>;
        };
      };
    }
  ).crypto.subtle;
  const digest = await subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value).buffer as ArrayBuffer,
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
