import { TranslationError, codeFromStatus } from "../../core/errors";
import type { TranslationRequest } from "../translation-provider";
import { httpRequest, parseJson } from "./http";
import { bingLang } from "./lang-codes";
import { MtProvider, type MtProviderOptions } from "./mt-base";

/**
 * MyMemory, an official free translation API.
 *
 * The anonymous quota is small (a few thousand characters a day per IP) and is
 * raised substantially when a contact email is supplied. Requests are therefore
 * kept short (`chunkChars`) and spaced out (`minIntervalMs`), and quota errors
 * are surfaced with an actionable hint instead of a raw status code.
 */

export interface MyMemoryOptions extends MtProviderOptions {
  email: string;
}

interface MyMemoryResponse {
  responseStatus?: number | string;
  responseDetails?: string;
  responseData?: { translatedText?: string };
}

export class MyMemoryProvider extends MtProvider {
  readonly id = "mymemory";
  readonly label = "MyMemory (free)";
  readonly requiresExternalConfig = false;

  constructor(private readonly myMemory: MyMemoryOptions) {
    super(myMemory);
  }

  protected async requestChunk(
    text: string,
    request: TranslationRequest,
  ): Promise<string> {
    const rawSource = (request.sourceLang ?? "").trim().toLowerCase();
    const from =
      !rawSource || rawSource === "auto"
        ? "Autodetect"
        : bingLang(request.sourceLang);
    const langpair = `${from}|${bingLang(request.targetLang)}`;
    const email = this.myMemory.email.trim();
    const de = email ? `&de=${encodeURIComponent(email)}` : "";
    const url =
      "https://api.mymemory.translated.net/get" +
      `?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(langpair)}${de}`;

    const xhr = await httpRequest({
      method: "GET",
      url,
      responseType: "text",
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
    });

    if (xhr.status !== 200) {
      throw new TranslationError(
        codeFromStatus(xhr.status),
        describeQuota(xhr.status, xhr.responseText ?? ""),
        { status: xhr.status },
      );
    }

    const payload = parseJson<MyMemoryResponse>(xhr, this.label);
    const bodyStatus = Number(payload.responseStatus);
    if (Number.isFinite(bodyStatus) && bodyStatus >= 400) {
      const detail =
        payload.responseDetails ||
        payload.responseData?.translatedText ||
        `HTTP ${bodyStatus}`;
      throw new TranslationError(
        bodyStatus === 429 ? "rate_limited" : "bad_request",
        `MyMemory (${bodyStatus}): ${detail.slice(0, 140)}`,
      );
    }
    const translated = payload.responseData?.translatedText;
    if (!translated || !translated.trim()) {
      throw new TranslationError(
        "empty_response",
        payload.responseDetails
          ? `MyMemory: ${payload.responseDetails}`
          : "MyMemory returned an empty translation",
      );
    }
    if (
      /invalid\s+(?:source|target)\s+language|please\s+select\s+two\s+distinct\s+languages/i.test(
        translated,
      )
    ) {
      throw new TranslationError(
        "bad_request",
        `MyMemory: ${translated.slice(0, 120)}`,
      );
    }
    return translated;
  }
}

function describeQuota(status: number, body: string): string {
  if (status === 429 || status === 403) {
    return (
      "MyMemory quota exceeded. Set a contact email in the plugin settings to " +
      "raise the daily limit, or pick another provider."
    );
  }
  // MyMemory repeats errors inside the JSON body in ALL CAPS.
  try {
    const parsed = JSON.parse(body) as MyMemoryResponse;
    if (parsed.responseDetails) {
      return `MyMemory: ${parsed.responseDetails}`;
    }
  } catch {
    /* fall through to the generic message */
  }
  return `MyMemory returned HTTP ${status}`;
}
