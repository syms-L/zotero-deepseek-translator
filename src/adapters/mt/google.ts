import { TranslationError } from "../../core/errors";
import type { TranslationRequest } from "../translation-provider";
import { ensureOk, httpRequest, parseJson } from "./http";
import { googleLang } from "./lang-codes";
import { MtProvider, type MtProviderOptions } from "./mt-base";

/**
 * Google Translate through the public `translate_a/single` endpoint.
 *
 * This is the endpoint the Google Translate web page and browser extension use.
 * It needs no account, which is why it is one of the "free" sources - and also
 * why it can break without notice and is not covered by any SLA. The `tk`
 * parameter is a request token Google computes in its own JavaScript; the
 * algorithm below is a faithful port of it (originally adapted by
 * zotero-pdf-translate), because a request without a valid `tk` is rejected.
 */

export interface GoogleOptions extends MtProviderOptions {
  endpoint: string;
}

/**
 * The public endpoint is served through the same gateways as the web app, which
 * reject some library user agents outright. A browser UA plus the matching
 * referer keeps the free door open.
 */
const GOOGLE_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Referer: "https://translate.google.com/",
};

export class GoogleProvider extends MtProvider {
  readonly id = "google";
  readonly label = "Google Translate (free)";
  readonly requiresExternalConfig = false;

  constructor(private readonly google: GoogleOptions) {
    super(google);
  }

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const base = this.google.endpoint.replace(/\/+$/, "");
    const params = [
      "client=gtx",
      `sl=${googleLang(request.sourceLang)}`,
      `tl=${googleLang(request.targetLang)}`,
      "hl=en",
      "dt=t",
      "dt=bd",
      "source=bh",
      "ssel=0",
      "tsel=0",
      "kc=1",
      `tk=${googleToken(text)}`,
      `q=${encodeURIComponent(text)}`,
    ].join("&");
    const url = `${base}/translate_a/single?${params}`;

    const xhr = await httpRequest({
      method: "GET",
      url,
      headers: GOOGLE_HEADERS,
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });
    ensureOk(xhr, this.label);

    const payload = parseJson<unknown>(xhr, this.label);
    const segments = Array.isArray(payload) ? (payload[0] as unknown) : null;
    if (!Array.isArray(segments)) {
      throw new TranslationError(
        "server_error",
        "Google returned an unexpected response shape",
      );
    }
    let out = "";
    for (const segment of segments) {
      if (Array.isArray(segment) && typeof segment[0] === "string") {
        out += segment[0];
      }
    }
    if (!out.trim()) {
      throw new TranslationError(
        "empty_response",
        "Google returned an empty translation",
      );
    }
    return out;
  }
}

/** Port of Google's `tk` request token generator. */
function googleToken(text: string): string {
  const e = utf8Bytes(text);
  const b = 406644;
  const b1 = 3293161072;
  let a = b;
  for (let i = 0; i < e.length; i++) {
    a += e[i];
    a = rl(a, "+-a^+6");
  }
  a = rl(a, "+-3^+b+-f");
  a ^= b1 || 0;
  if (a < 0) {
    a = (a & 0x7fffffff) + 0x80000000;
  }
  a %= 1e6;
  return `${a.toString()}.${a ^ b}`;
}

function utf8Bytes(text: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push((code >> 6) | 0xc0);
      out.push((code & 0x3f) | 0x80);
    } else if (
      (code & 0xfc00) === 0xd800 &&
      i + 1 < text.length &&
      (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00
    ) {
      code = 0x10000 + ((code & 0x3ff) << 10) + (text.charCodeAt(++i) & 0x3ff);
      out.push((code >> 18) | 0xf0);
      out.push(((code >> 12) & 0x3f) | 0x80);
      out.push(((code >> 6) & 0x3f) | 0x80);
      out.push((code & 0x3f) | 0x80);
    } else {
      out.push((code >> 12) | 0xe0);
      out.push(((code >> 6) & 0x3f) | 0x80);
      out.push((code & 0x3f) | 0x80);
    }
  }
  return out;
}

/** Port of Google's `RL` helper (a small bit mixer). */
function rl(a: number, b: string): number {
  for (let c = 0; c < b.length - 2; c += 3) {
    const ch = b.charAt(c + 2);
    const d = ch >= "a" ? ch.charCodeAt(0) - 87 : Number(ch);
    const shifted = b.charAt(c + 1) === "+" ? a >>> d : a << d;
    a = b.charAt(c) === "+" ? (a + shifted) & 0xffffffff : a ^ shifted;
  }
  return a;
}
