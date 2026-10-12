import { TranslationError } from "../../core/errors";
import {
  aesEcbDecrypt,
  aesEcbEncrypt,
  base64Decode,
  base64Encode,
} from "../../utils/crypto";
import type { TranslationRequest } from "../translation-provider";
import { ensureOk, httpRequest, parseJson } from "./http";
import { MtProvider, type MtProviderOptions } from "./mt-base";

/**
 * 金山词霸 (iCiba) - free and key-less.
 *
 * The web translator signs each request with constants that live in its own
 * JavaScript: `sign = base64(AES-ECB(md5(client + authUser + LI + text)[0..16]))`,
 * where the AES key itself is hidden in an obfuscated string. Answers come back
 * AES-ECB encrypted with a second constant. None of it is a user credential -
 * zotero-pdf-translate's `iciba` source does exactly this - but it is also the
 * most fragile of the free sources, since the constants can change with any
 * site update and every source is probed before use.
 */

export interface IcibaOptions extends MtProviderOptions {
  endpoint: string;
}

interface IcibaResponse {
  status?: number;
  content?: string | { out?: string };
  message?: string;
  error?: string;
}

const LI = "6dVjYLFyzfkFkk";
const AUTH_USER = "key_web_new_fanyi";
const CLIENT = "6";
const CONTENT_KEY = "aahc3TfyfCEmER33";
/** The sign key, as the site encodes it; see `decodeKey`. */
const OBFUSCATED_KEY =
  "%5C%C2%80%C2%9A%C2%A8%C2%B6%C2%B8y%C2%9B%C2%B2%C2%8F%7C%7F%C2%97%C3%88%C2%A9d";

export class IcibaProvider extends MtProvider {
  readonly id = "iciba";
  readonly label = "金山词霸（免费）";
  readonly requiresExternalConfig = false;

  constructor(private readonly iciba: IcibaOptions) {
    super(iciba);
  }

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const sign = await signFor(text);
    const url =
      `${this.iciba.endpoint}?c=trans&m=fy&client=${CLIENT}` +
      `&auth_user=${encodeURIComponent(AUTH_USER)}` +
      `&sign=${encodeURIComponent(sign)}`;
    const body = new URLSearchParams({
      from: base(request.sourceLang),
      to: base(request.targetLang),
      q: text,
    }).toString();

    const xhr = await httpRequest({
      method: "POST",
      url,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);

    const payload = parseJson<IcibaResponse>(xhr, this.label);
    if (payload.status !== 1) {
      throw new TranslationError(
        "server_error",
        `金山词霸: ${payload.message ?? payload.error ?? JSON.stringify(payload).slice(0, 120)}`,
      );
    }
    if (typeof payload.content === "string") {
      const decrypted = await aesEcbDecrypt(
        base64Decode(payload.content),
        CONTENT_KEY,
      );
      const parsed = JSON.parse(decrypted) as { out?: string };
      if (!parsed.out?.trim()) {
        throw new TranslationError(
          "empty_response",
          "金山词霸 returned an empty translation",
        );
      }
      return parsed.out;
    }
    const inline = payload.content?.out?.trim();
    if (!inline) {
      throw new TranslationError(
        "empty_response",
        "金山词霸 returned an empty translation",
      );
    }
    return inline;
  }
}

/**
 * The request signature.
 *
 * `md5` comes from Zotero itself (the sandbox has no Node crypto), and only its
 * first sixteen characters are used - the site's own quirk.
 */
async function signFor(text: string): Promise<string> {
  const md5 = (
    Zotero as unknown as {
      Utilities?: {
        Internal?: { md5?: (value: string, base64: boolean) => string };
      };
    }
  ).Utilities?.Internal?.md5;
  if (typeof md5 !== "function") {
    throw new TranslationError(
      "config_missing",
      "This Zotero build does not expose Utilities.Internal.md5, which 金山词霸 requires",
    );
  }
  const seed = md5(`${CLIENT}${AUTH_USER}${LI}${text}`, false).slice(0, 16);
  const key = decodeKey(OBFUSCATED_KEY);
  return base64Encode(await aesEcbEncrypt(seed, key));
}

/**
 * Recovers the AES key from the string the site ships: every character after
 * the first is the previous character's code plus its own, so subtracting
 * cumulatively rebuilds the original.
 */
function decodeKey(value: string): string {
  const decoded = decodeURIComponent(value);
  if (!decoded) {
    return "";
  }
  const result = [String.fromCharCode(decoded.charCodeAt(0) - decoded.length)];
  for (let i = 1; i < decoded.length; i++) {
    result.push(
      String.fromCharCode(decoded.charCodeAt(i) - result[i - 1].charCodeAt(0)),
    );
  }
  return result.join("");
}

function base(code: string): string {
  if (!code || code === "auto") {
    return "auto";
  }
  return code.split("-")[0];
}
