import {
  TranslationError,
  codeFromStatus,
  parseRetryAfter,
} from "../../core/errors";
import { raceCancellation } from "../retry";
import type { CancellationSignal } from "../translation-provider";

/**
 * One HTTP call, with the same timeout / cancellation / error-classification
 * behaviour the DeepSeek provider uses.
 *
 * `successCodes: false` stops Zotero from throwing on a non-2xx status and
 * Zotero's own 429/5xx retry is disabled so it cannot stack on top of ours; the
 * status is classified into our error vocabulary instead. Verified against real
 * Zotero in stage 3 - see docs/verification/phase-3.md.
 */

export interface HttpRequestOptions {
  method: "GET" | "POST";
  url: string;
  headers?: Record<string, string>;
  body?: string;
  responseType?: "text" | "json";
  timeoutMs: number;
  signal: CancellationSignal;
}

export async function httpRequest(
  options: HttpRequestOptions,
): Promise<XMLHttpRequest> {
  let cancelRequest: (() => void) | null = null;
  /**
   * The reader can cancel before Zotero has handed us its canceller (it is
   * registered once the request object exists), and that cancel used to be
   * dropped: the page kept waiting on a request that was never aborted and the
   * cancel button looked dead. Remember it and deliver it the moment the
   * canceller arrives.
   */
  let cancelRequested = options.signal.cancelled;
  options.signal.onCancel(() => {
    cancelRequested = true;
    cancelRequest?.();
  });

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    // Must be called as a method: Zotero.HTTP.request() uses `this` internally.
    // `noRetryOnThrottle` exists at runtime but is missing from the typings.
    const requestOptions = {
      headers: options.headers,
      body: options.body,
      responseType: options.responseType ?? "text",
      timeout: options.timeoutMs,
      successCodes: false,
      errorDelayMax: 0,
      noRetryOnThrottle: true,
      logBodyLength: 0,
      cancellerReceiver: (cancel: () => void) => {
        cancelRequest = cancel;
        if (cancelRequested) {
          cancel();
        }
      },
    } as unknown as Parameters<typeof Zotero.HTTP.request>[2];
    /**
     * Our own deadline as well as the XHR timeout: a source that accepts the
     * connection and then answers nothing is not guaranteed to trip the XHR
     * timeout, and a page must never wait on it.
     */
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        cancelRequest?.();
        reject(
          new Error(`The request timed out after ${options.timeoutMs} ms`),
        );
      }, options.timeoutMs);
    });
    return await raceCancellation(
      Promise.race([
        Zotero.HTTP.request(options.method, options.url, requestOptions),
        deadline,
      ]),
      options.signal,
    );
  } catch (error) {
    options.signal.throwIfCancelled();
    const message = error instanceof Error ? error.message : String(error);
    const isTimeout = /timeout|timed out|NS_BINDING_ABORTED/i.test(message);
    throw new TranslationError(
      isTimeout ? "timeout" : "network",
      isTimeout
        ? "The request timed out"
        : `The request could not be sent: ${message}`,
    );
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/** Throws the classified error when the response status is not 2xx. */
export function ensureOk(xhr: XMLHttpRequest, service: string): void {
  if (xhr.status >= 200 && xhr.status < 300) {
    return;
  }
  throw new TranslationError(
    codeFromStatus(xhr.status),
    `${service} returned HTTP ${xhr.status}`,
    {
      status: xhr.status,
      retryAfterMs: parseRetryAfter(xhr.getResponseHeader("Retry-After")),
    },
  );
}

/** Parses a JSON body, mapping a parse failure to a service error. */
export function parseJson<T>(xhr: XMLHttpRequest, service: string): T {
  try {
    return JSON.parse(xhr.responseText ?? "") as T;
  } catch {
    throw new TranslationError(
      "empty_response",
      `${service} did not return valid JSON`,
    );
  }
}
