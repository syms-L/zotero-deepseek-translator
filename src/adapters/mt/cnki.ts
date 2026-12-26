import { TranslationError } from "../../core/errors";
import { logger } from "../../core/logger";
import { aesEcbEncrypt, base64UrlEncode, utf8Bytes } from "../../utils/crypto";
import type { TranslationRequest } from "../translation-provider";
import { ensureOk, httpRequest, parseJson } from "./http";
import { MtProvider, type MtProviderOptions } from "./mt-base";

/**
 * 中国知网 (CNKI) 学术翻译 - free and key-less.
 *
 * dict.cnki.net hands its own front end a token (`getToken`) and accepts the
 * text AES-ECB encrypted with a constant key that lives in that front end's
 * JavaScript. There is no user account and no API key involved; this is the same
 * mechanism zotero-pdf-translate's `cnki` source uses.
 *
 * Two things to know about it: the service caps a request at ~800 characters,
 * and it answers a suspicious caller with `isInputVerificationCode`, which means
 * "go solve a captcha on the web site" - reported as a normal error, not retried.
 */

export interface CnkiOptions extends MtProviderOptions {
  tokenEndpoint: string;
  translateEndpoint: string;
}

interface CnkiTokenResponse {
  code?: number;
  data?: string;
}

interface CnkiTranslationResponse {
  data?: {
    mResult?: string;
    isInputVerificationCode?: boolean;
  };
}

/** The key dict.cnki.net's own page uses, and the service's text limit. */
const TEXT_KEY = "4e87183cfd3a45fe";
const MAX_CHARS = 800;
const TOKEN_TTL_MS = 300 * 1000;

export class CnkiProvider extends MtProvider {
  readonly id = "cnki";
  readonly label = "知网翻译（免费）";
  readonly requiresExternalConfig = false;
  protected override readonly maxChunkChars = MAX_CHARS;

  private token = "";
  private tokenAt = 0;

  constructor(private readonly cnki: CnkiOptions) {
    super(cnki);
  }

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    if (text.length > MAX_CHARS) {
      throw new TranslationError(
        "bad_request",
        `CNKI single chunk exceeds ${MAX_CHARS} characters (${text.length})`,
      );
    }
    const token = await this.resolveToken(request);
    const encrypted = base64UrlEncode(await aesEcbEncrypt(text, TEXT_KEY));
    const xhr = await httpRequest({
      method: "POST",
      url: this.cnki.translateEndpoint,
      headers: {
        "Content-Type": "application/json;charset=UTF-8",
        Token: token,
      },
      body: JSON.stringify({ words: encrypted, translateType: null }),
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);

    const payload = parseJson<CnkiTranslationResponse>(xhr, this.label);
    if (payload.data?.isInputVerificationCode) {
      throw new TranslationError(
        "rate_limited",
        "CNKI 要求人工验证，请稍后再试（可先改用其他来源）",
      );
    }
    const translated = payload.data?.mResult?.trim();
    if (!translated) {
      throw new TranslationError(
        "empty_response",
        "CNKI returned an empty translation",
      );
    }
    return translated;
  }

  /** Tokens are short-lived and handed out by the service itself. */
  private async resolveToken(request: TranslationRequest): Promise<string> {
    if (this.token && Date.now() - this.tokenAt < TOKEN_TTL_MS) {
      return this.token;
    }
    const xhr = await httpRequest({
      method: "GET",
      url: this.cnki.tokenEndpoint,
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);
    const payload = parseJson<CnkiTokenResponse>(xhr, this.label);
    if (!payload.data) {
      throw new TranslationError(
        "server_error",
        `CNKI did not return a token (code ${payload.code ?? "?"})`,
      );
    }
    this.token = payload.data;
    this.tokenAt = Date.now();
    logger.debug(MODULE, "cnki: obtained a token");
    return this.token;
  }
}

const MODULE = "mt";

/** Kept for symmetry with the other adapters; CNKI takes the text as-is. */
export function cnkiBytes(text: string): Uint8Array {
  return utf8Bytes(text);
}
