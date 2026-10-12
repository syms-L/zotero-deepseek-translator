import { TranslationError, isRetryable } from "../core/errors";
import type { CancellationSignal } from "./translation-provider";

/**
 * Shared retry / backoff helpers.
 *
 * Every backend - the DeepSeek LLM provider and each machine-translation
 * service - needs the same behaviour: retry only the failures that can succeed
 * later, honour a server supplied `Retry-After`, add jitter so parallel workers
 * do not synchronize their retries into a thundering herd, and abort at once
 * when the user cancels.
 */

/** Wraps an arbitrary thrown value in a `TranslationError`. */
export function toTranslationError(error: unknown): TranslationError {
  if (error instanceof TranslationError) {
    return error;
  }
  return new TranslationError(
    "unknown",
    error instanceof Error ? error.message : String(error),
  );
}

/** True when the error is a cancellation rather than a service failure. */
export function isAbortError(error: unknown): boolean {
  /**
   * The add-on sandbox has no global `DOMException` (same as `Event` and
   * `ResizeObserver`), so a plain `instanceof` threw a ReferenceError inside the
   * error handler - which is how several sources reported the useless
   * "DOMException is not defined" instead of their real failure.
   */
  return (
    typeof DOMException !== "undefined" &&
    error instanceof DOMException &&
    error.name === "AbortError"
  );
}

/** Exponential backoff with jitter, honouring a sane `Retry-After`. */
export function backoffDelay(attempt: number, error: TranslationError): number {
  if (error.retryAfterMs !== undefined) {
    return error.retryAfterMs;
  }
  const base = Math.min(30_000, 500 * 2 ** attempt);
  return Math.round(base * (0.7 + Math.random() * 0.6));
}

/** An AbortError that does not depend on the sandbox exposing `DOMException`. */
function abortError(): Error {
  const error = new Error("The operation was cancelled");
  error.name = "AbortError";
  return error;
}

/**
 * Settles with `promise`, or rejects as soon as `signal` is cancelled.
 *
 * Cancellation has to be *authoritative*. An operation can be waiting on
 * something that will never settle - a socket the server accepted and then
 * ignored, a slot in a rate-limiting queue held by such a request - and
 * `Zotero.HTTP.request` only learns how to abort once the request object exists.
 * Racing the wait against the signal means the caller returns the moment the
 * reader cancels, whatever the transport is doing; the abandoned operation is
 * left to its own timeout.
 */
export function raceCancellation<T>(
  promise: Promise<T>,
  signal: CancellationSignal,
): Promise<T> {
  if (signal.cancelled) {
    // Still watch it, so a late rejection is not reported as unhandled.
    promise.then(undefined, () => {});
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    promise.then(
      (value) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      },
      (error: unknown) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      },
    );
    signal.onCancel(() => {
      if (!settled) {
        settled = true;
        reject(abortError());
      }
    });
  });
}

/** Cancellable sleep. Rejects with an AbortError the moment the user cancels. */
export function sleep(ms: number, signal: CancellationSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        signal.throwIfCancelled();
        resolve();
      } catch (error) {
        reject(error);
      }
    }, ms);
    signal.onCancel(() => {
      clearTimeout(timer);
      const abort = new Error("The operation was cancelled");
      abort.name = "AbortError";
      reject(abort);
    });
  });
}

export interface RetryOptions {
  /** Extra attempts after the first. 0 means "do not retry". */
  maxRetries: number;
  signal: CancellationSignal;
  /** Called just before sleeping, for logging. */
  onRetry?: (attempt: number, error: TranslationError, delayMs: number) => void;
}

/**
 * Runs `fn`, retrying only the failures that are worth retrying.
 *
 * Non-retryable errors (a bad key, an empty balance, a malformed request) are
 * re-thrown at once: retrying them only wastes time and quota (requirement 7.4).
 * Cancellation is never treated as a service failure.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  let lastError: TranslationError | null = null;
  for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
    options.signal.throwIfCancelled();
    try {
      return await fn();
    } catch (error) {
      if (isAbortError(error) || options.signal.cancelled) {
        throw error;
      }
      const translationError = toTranslationError(error);
      lastError = translationError;
      if (!isRetryable(translationError) || attempt === options.maxRetries) {
        throw translationError;
      }
      const delay = backoffDelay(attempt, translationError);
      options.onRetry?.(attempt, translationError, delay);
      await sleep(delay, options.signal);
    }
  }
  // Unreachable: the loop either returns or throws.
  throw lastError ?? new TranslationError("unknown", "retry loop finished");
}
