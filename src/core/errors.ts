import type { TranslationErrorCode } from "./types";

/**
 * One error type for everything the translation pipeline can fail with, so the
 * UI, the retry logic and the log all agree on what happened.
 */
export class TranslationError extends Error {
  readonly code: TranslationErrorCode;
  /** HTTP status, when the failure came from a response. */
  readonly status?: number;
  /** Server-supplied Retry-After in milliseconds, when present and sane. */
  readonly retryAfterMs?: number;

  constructor(
    code: TranslationErrorCode,
    message: string,
    options: { status?: number; retryAfterMs?: number; cause?: unknown } = {},
  ) {
    super(message);
    this.name = "TranslationError";
    this.code = code;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
  }
}

/**
 * Only these are worth trying again. Retrying a bad request, a bad key or an
 * empty balance just wastes time and quota - which is exactly what requirement
 * 7.4 asks for.
 */
const RETRYABLE: ReadonlySet<TranslationErrorCode> = new Set([
  "network",
  "timeout",
  "rate_limited",
  "server_error",
  "empty_response",
  // Free services occasionally answer 200 with an error sentence instead of a
  // translation; one more attempt usually clears it.
  "invalid_response",
]);

export function isRetryable(error: unknown): boolean {
  return error instanceof TranslationError && RETRYABLE.has(error.code);
}

/**
 * Maps an HTTP status to our error vocabulary.
 * DeepSeek documents 400/401/402/422/429/500/503 (see docs/compatibility.md).
 */
export function codeFromStatus(status: number): TranslationErrorCode {
  switch (status) {
    case 400:
    case 404:
    case 422:
      return "bad_request";
    case 401:
    case 403:
      return "auth_failed";
    case 402:
      return "insufficient_balance";
    case 429:
      return "rate_limited";
    default:
      return status >= 500 ? "server_error" : "unknown";
  }
}

/** Parses a Retry-After header; ignores values we would not want to wait for. */
export function parseRetryAfter(
  value: string | null | undefined,
  maxMs = 60_000,
): number | undefined {
  if (!value) {
    return undefined;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    const ms = seconds * 1000;
    return ms <= maxMs ? ms : maxMs;
  }
  const date = Date.parse(value);
  if (Number.isFinite(date)) {
    const ms = date - Date.now();
    return ms > 0 && ms <= maxMs ? ms : undefined;
  }
  return undefined;
}
