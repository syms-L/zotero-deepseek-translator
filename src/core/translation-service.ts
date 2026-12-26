import { createDispatcher, type Dispatcher } from "../adapters/dispatcher";
import { parseRichTranslationResponse } from "../adapters/response-validation";
import { Cancellation } from "../adapters/translation-provider";
import { segmentCacheKey } from "./cache-keys";
import { dropCached, putCached } from "../storage/translation-cache";
import { getDocument } from "./document-service";
import { findSegmentNeighbors, type SegmentNeighbors } from "./continuation";
import { TranslationError } from "./errors";
import { logger } from "./logger";
import {
  buildFormulaMap,
  buildRichSystemPrompt,
  buildSystemPrompt,
  buildUserPrompt,
} from "./prompt";
import { TranslationQueue, type TaskPriority } from "./task-queue";
import {
  hasUnrestoredSpans,
  assignFormulaPlaceholders,
  protectSymbolSpans,
  repairFormulaPromptText,
  restoreSymbolSpans,
  stripLatexMarkup,
} from "./text-segmenter";
import {
  getTranslationSettings,
  isPluginEnabled,
  targetLanguageName,
} from "./settings";
import { getString } from "../utils/locale";
import { appendViewLog } from "./view-log";
import type {
  AttachmentDocument,
  InlineFormulaRun,
  PageRecord,
  SegmentRecord,
  TranslationErrorCode,
} from "./types";

export { parseRichTranslationResponse };

/**
 * Translates pages of an extracted document.
 *
 * Every page becomes a task on the one global queue (`task-queue.ts`), which owns
 * the concurrency limit and the priorities, so the page the reader is looking at
 * is never behind a prefetch and two pages cannot each start their own pool.
 * Finished segments go into the persistent cache and into the page model, which
 * is what makes a restart resume instead of re-translating.
 *
 * Only `paragraph` segments are sent to the model. `formula` and `table`
 * segments are kept verbatim - see text-segmenter.ts and pdf-blocks.ts for why.
 */

const MODULE = "translation";

/**
 * Concurrency is read per pump so a settings change applies to the next task.
 */
export const translationQueue = new TranslationQueue(
  () => getTranslationSettings().concurrency,
);

/** Cancellation handles by task id, so a queued page can be stopped too. */
const cancellations = new Map<string, Cancellation>();
/** Completion promises by task id, so a second caller joins instead of forking. */
const pending = new Map<string, Promise<PageProgress>>();

/**
 * Global semaphore enforcing `perf.concurrency` across all running page tasks.
 *
 * Without this, `TranslationQueue` (up to N pages) multiplied by each page's
 * worker pool (up to N workers) launched up to N*N concurrent API requests.
 */
class GlobalConcurrencyGate {
  private inFlight = 0;
  private waiters: Array<{
    resolve: () => void;
    reject: (err: unknown) => void;
    settled: boolean;
  }> = [];

  async acquire(signal: Cancellation): Promise<void> {
    signal.throwIfCancelled();
    const limit = Math.max(1, getTranslationSettings().concurrency);
    if (this.inFlight < limit) {
      this.inFlight++;
      return;
    }
    return new Promise<void>((resolve, reject) => {
      const waiter = { resolve, reject, settled: false };
      signal.onCancel(() => {
        if (waiter.settled) {
          return;
        }
        waiter.settled = true;
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) {
          this.waiters.splice(idx, 1);
        }
        reject(new TranslationError("cancelled", "Translation was cancelled"));
      });
      this.waiters.push(waiter);
    });
  }

  release(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    const limit = Math.max(1, getTranslationSettings().concurrency);
    while (this.inFlight < limit && this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (next.settled) {
        continue;
      }
      next.settled = true;
      this.inFlight++;
      next.resolve();
    }
  }
}

const concurrencyGate = new GlobalConcurrencyGate();

/**
 * Notifies views that a page's translation state changed.
 *
 * The view must redraw when a translation finishes, and the translation can be
 * started from more than one place (the workspace button, a future queue). Going
 * through the service means the UI never misses the final state, which is
 * exactly what happened while testing: a caller that invoked the service
 * directly got no redraw at the end and the page kept showing partial results.
 */
type PageUpdateListener = (attachmentID: number, pageIndex: number) => void;
const listeners = new Set<PageUpdateListener>();

export function onPageUpdated(listener: PageUpdateListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notifyPageUpdated(attachmentID: number, pageIndex: number): void {
  for (const listener of listeners) {
    try {
      listener(attachmentID, pageIndex);
    } catch {
      /* a broken listener must not break the translation */
    }
  }
}

export interface PageProgress {
  total: number;
  done: number;
  failed: number;
  running: boolean;
  /** Set when the whole page stopped because of one fatal error. */
  error?: { code: TranslationErrorCode; message: string };
}

export interface TranslatePageCallbacks {
  onProgress?(progress: PageProgress): void;
  onSegmentUpdated?(segment: SegmentRecord): void;
}

function key(attachmentID: number, pageIndex: number): string {
  return `${attachmentID}:${pageIndex}`;
}

export function isTranslating(
  attachmentID: number,
  pageIndex: number,
): boolean {
  return (
    translationQueue.has(key(attachmentID, pageIndex)) ||
    cancellations.has(key(attachmentID, pageIndex))
  );
}

export function cancelPageTranslation(
  attachmentID: number,
  pageIndex: number,
): boolean {
  const id = key(attachmentID, pageIndex);
  // Cancelling a *queued* page is the case requirement 8.5 is about: it must
  // never start, and it must not leave a task behind that would start later.
  const cancelled = translationQueue.cancel(id) || cancellations.has(id);
  cancellations.get(id)?.cancel();
  if (!cancelled) {
    return false;
  }
  logger.info(MODULE, `translation cancelled for page ${pageIndex + 1}`);
  return true;
}

export function cancelAllTranslations(): void {
  translationQueue.cancelAll();
  for (const cancellation of [...cancellations.values()]) {
    cancellation.cancel();
  }
  cancellations.clear();
  pending.clear();
}

/** Stops stale automatic `current`-page tasks once the reader leaves them. */
export function cancelStaleCurrent(
  attachmentID: number,
  activePageIndex: number,
): number {
  const cancelled = translationQueue.cancelStaleCurrent(
    attachmentID,
    activePageIndex,
  );
  if (cancelled) {
    logger.info(
      MODULE,
      `cancelled ${cancelled} stale current-page task(s) for attachment ${attachmentID}`,
    );
  }
  return cancelled;
}

/** Stops the background prefetches (queued or running) for an attachment. */
export function cancelPrefetch(attachmentID?: number): number {
  const cancelled = translationQueue.cancelPrefetch(attachmentID);
  if (cancelled) {
    logger.info(MODULE, `cancelled ${cancelled} prefetch task(s)`);
  }
  return cancelled;
}

export function queueSnapshot() {
  return translationQueue.snapshot();
}

/** Lets views follow the queue without polling. */
export function onQueueChanged(listener: () => void): () => void {
  return translationQueue.onChange(() => listener());
}

export interface EnqueueOptions extends TranslatePageCallbacks {
  priority?: TaskPriority;
  /**
   * Wipe the page's previous results first: the reader asked for a clean
   * re-translation, not a fill-in of what is still missing. Only the explicit
   * "translate this page" path sets it - prefetches and auto-translate must
   * never discard finished work.
   */
  reset?: boolean;
}

/**
 * Schedules a page and returns a promise for its completion.
 *
 * Callers that do not want to wait (prefetch, the workspace's page-change hook)
 * can ignore the promise; the queue keeps running and the view is notified
 * through `onPageUpdated` either way.
 */
export function enqueuePageTranslation(
  attachmentID: number,
  pageIndex: number,
  options: EnqueueOptions = {},
): Promise<PageProgress> {
  if (!isPluginEnabled()) {
    return Promise.resolve(currentProgress(attachmentID, pageIndex));
  }
  const id = key(attachmentID, pageIndex);
  const priority = options.priority ?? "user";
  const existing = pending.get(id);
  if (existing) {
    translationQueue.promote(id, priority);
    return existing;
  }
  const cancellation = new Cancellation();
  cancellations.set(id, cancellation);
  let settle!: (progress: PageProgress) => void;
  let fail!: (error: unknown) => void;
  let settled = false;
  let started = false;
  const completion = new Promise<PageProgress>((resolve, reject) => {
    settle = (progress) => {
      if (!settled) {
        settled = true;
        resolve(progress);
      }
    };
    fail = (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
  });
  pending.set(id, completion);

  const resetTranslatingSegments = (): void => {
    const page = getDocument(attachmentID)?.pages[pageIndex];
    if (!page) {
      return;
    }
    let changed = false;
    for (const segment of page.segments) {
      if (segment.status === "translating") {
        segment.status = "pending";
        changed = true;
      }
    }
    if (changed) {
      notifyPageUpdated(attachmentID, pageIndex);
    }
  };

  const cleanup = (): void => {
    if (cancellations.get(id) === cancellation) {
      cancellations.delete(id);
    }
    if (pending.get(id) === completion) {
      pending.delete(id);
    }
    resetTranslatingSegments();
  };

  const accepted = translationQueue.enqueue({
    id,
    attachmentID,
    pageIndex,
    priority,
    run: async () => {
      started = true;
      try {
        const progress = await runPageTranslation(
          attachmentID,
          pageIndex,
          options,
          cancellation,
        );
        settle(progress);
      } catch (error) {
        fail(error);
        throw error;
      } finally {
        cleanup();
      }
    },
    cancel: () => {
      cancellation.cancel();
      // If the task was still waiting in the queue and will never enter `run()`,
      // clean up maps and settle immediately so the page never stays stuck as
      // "translating" forever.
      if (!started) {
        cleanup();
        settle(currentProgress(attachmentID, pageIndex));
      }
    },
  });
  if (!accepted) {
    // Something already holds the id (a running task that is not in `pending`,
    // e.g. a burst of calls before the map was set): report the current state
    // rather than starting a second request for the same page.
    cleanup();
    return Promise.resolve(currentProgress(attachmentID, pageIndex));
  }
  return completion;
}

/** Awaits a page's translation, scheduling it at user priority if needed. */
export function translatePage(
  attachmentID: number,
  pageIndex: number,
  callbacks: TranslatePageCallbacks = {},
  options: { reset?: boolean } = {},
): Promise<PageProgress> {
  return enqueuePageTranslation(attachmentID, pageIndex, {
    ...callbacks,
    priority: "user",
    reset: options.reset,
  });
}

/**
 * Re-translates only the segments of a page that failed.
 *
 * The toolbar button resets the whole page, which is wrong once most of it has
 * translated: one paragraph that hit a throttled service should not cost the
 * reader the other eleven. This clears the failed segments back to `pending` and
 * re-queues the page; the regular path skips everything already `done` and
 * drops nothing from the cache.
 */
export function retryFailedSegments(
  attachmentID: number,
  pageIndex: number,
  callbacks: TranslatePageCallbacks = {},
): Promise<PageProgress> {
  const page = getDocument(attachmentID)?.pages[pageIndex];
  if (page) {
    for (const segment of page.segments) {
      if (segment.status === "failed") {
        segment.status = "pending";
        segment.errorCode = null;
        segment.targetText = null;
      }
    }
  }
  return enqueuePageTranslation(attachmentID, pageIndex, {
    ...callbacks,
    priority: "user",
  });
}

/**
 * Pre-translates the pages around the one on screen.
 *
 * Nearest first, and never the page itself or anything already finished or
 * already queued (requirement 8.4). The radius comes from the settings, default
 * 2 pages each way (requirement 6.2).
 */
export function prefetchAround(
  attachmentID: number,
  pageIndex: number,
  radius: number,
): number {
  const document_ = getDocument(attachmentID);
  if (!document_ || radius <= 0) {
    return 0;
  }
  let queued = 0;
  for (let distance = 1; distance <= radius; distance++) {
    for (const index of [pageIndex + distance, pageIndex - distance]) {
      if (index < 0 || index >= document_.pageCount) {
        continue;
      }
      const page = document_.pages[index];
      if (!page || page.status === "done") {
        continue;
      }
      const id = key(attachmentID, index);
      if (translationQueue.has(id) || pending.has(id)) {
        continue;
      }
      void enqueuePageTranslation(attachmentID, index, {
        priority: "prefetch",
      }).catch(() => {
        /* a prefetch failure must never surface as a page error */
      });
      queued++;
    }
  }
  if (queued) {
    logger.debug(
      MODULE,
      `prefetching ${queued} page(s) around ${pageIndex + 1}`,
    );
  }
  return queued;
}

function currentProgress(
  attachmentID: number,
  pageIndex: number,
): PageProgress {
  const page = getDocument(attachmentID)?.pages[pageIndex];
  const translateReferences = getTranslationSettings().translateReferences;
  const prose = (page?.segments ?? []).filter(
    (s) =>
      s.kind === "paragraph" || (s.kind === "reference" && translateReferences),
  );
  return {
    total: prose.length,
    done: prose.filter((s) => s.status === "done").length,
    failed: prose.filter((s) => s.status === "failed").length,
    running: isTranslating(attachmentID, pageIndex),
  };
}

async function runPageTranslation(
  attachmentID: number,
  pageIndex: number,
  callbacks: EnqueueOptions,
  cancellation: Cancellation,
): Promise<PageProgress> {
  const document_ = getDocument(attachmentID);
  if (!document_) {
    throw new TranslationError(
      "unknown",
      "The text of this PDF has not been extracted yet",
    );
  }
  const page = document_.pages[pageIndex];
  if (!page) {
    throw new TranslationError("unknown", `No page ${pageIndex}`);
  }

  const settings = getTranslationSettings();
  // The dispatcher owns backend selection: it may be a single explicit provider
  // or the automatic pool. The service below never learns which one it got.
  const dispatcher = await createDispatcher();
  appendViewLog(
    "info",
    getString("log-page-start", {
      args: { page: pageIndex + 1, provider: dispatcher.label },
    }),
    attachmentID,
  );
  const promptOptions = {
    targetLanguage: targetLanguageName(settings.targetLang),
    sourceLanguage: settings.sourceLang,
    customPrompt: settings.systemPrompt,
    translateReferences: settings.translateReferences,
  };
  const systemPrompt = buildSystemPrompt(promptOptions);
  const richSystemPrompt = buildRichSystemPrompt(promptOptions);
  const documentTopic = extractDocumentTopic(document_);
  const cachingEnabled = settings.cacheEnabled;

  /**
   * References join the queue only when the user asks for them
   * (`translateReferences`): by default the reader wants the citation intact and
   * untranslated, and each entry would otherwise be its own request.
   */
  const translatable = (segment: SegmentRecord): boolean =>
    segment.kind === "paragraph" ||
    (segment.kind === "reference" && settings.translateReferences);
  /**
   * An explicit re-translation: wipe the page's results (and their cache
   * entries) so a page that finished wrongly can be redone from scratch. The
   * cache must go too - restoring the same broken text would be pointless.
   */
  if (callbacks.reset) {
    const droppedKeys: string[] = [];
    for (const segment of page.segments) {
      if (!translatable(segment)) {
        continue;
      }
      const neighbors = findSegmentNeighbors(document_, segment);
      droppedKeys.push(
        segmentCacheKey(document_, page, segment, {
          systemPrompt,
          contextKey: neighbors.cacheDiscriminator,
        }),
      );
      segment.status = "pending";
      segment.targetText = null;
      segment.renderText = null;
      segment.richTextMode = false;
    }
    if (droppedKeys.length) {
      dropCached(document_.attachmentKey, droppedKeys);
    }
    page.doneCount = 0;
    page.status = "pending";
  }
  const allTranslatable = page.segments.filter(translatable);
  const queue = allTranslatable.filter((segment) => segment.status !== "done");

  const progress: PageProgress = {
    total: allTranslatable.length,
    done: allTranslatable.filter((segment) => segment.status === "done").length,
    failed: 0,
    running: queue.length > 0,
  };
  const emit = () => callbacks.onProgress?.({ ...progress });
  const emitAll = () => {
    emit();
    notifyPageUpdated(attachmentID, pageIndex);
  };
  emitAll();

  if (!queue.length) {
    progress.running = false;
    emitAll();
    return progress;
  }

  let fatal: TranslationError | null = null;
  const workers = Array.from(
    { length: Math.max(1, Math.min(settings.concurrency, queue.length)) },
    async () => {
      while (queue.length) {
        if (cancellation.cancelled || fatal) {
          return;
        }
        const segment = queue.shift();
        if (!segment) {
          return;
        }
        try {
          const neighbors = findSegmentNeighbors(document_, segment);
          await translateSegment({
            dispatcher,
            systemPrompt,
            richSystemPrompt,
            documentTopic,
            page,
            segment,
            documentKey: document_.attachmentKey,
            cacheKey: cachingEnabled
              ? segmentCacheKey(document_, page, segment, {
                  systemPrompt,
                  contextKey: neighbors.cacheDiscriminator,
                })
              : null,
            neighbors,
            provider: dispatcher.id,
            settings,
            cancellation,
            callbacks,
          });
          progress.done++;
        } catch (error) {
          if (cancellation.cancelled) {
            return;
          }
          const translationError =
            error instanceof TranslationError
              ? error
              : new TranslationError(
                  "unknown",
                  error instanceof Error ? error.message : String(error),
                );
          progress.failed++;
          segment.status = "failed";
          segment.errorCode = translationError.code;
          segment.updatedAt = Date.now();
          callbacks.onSegmentUpdated?.(segment);
          appendViewLog(
            "error",
            getString("log-segment-failed", {
              args: {
                page: pageIndex + 1,
                ordinal: segment.ordinal + 1,
                message: `${translationError.message} [${translationError.code}]`,
              },
            }),
            attachmentID,
          );
          logger.warn(
            MODULE,
            `segment ${segment.ordinal + 1} of page ${pageIndex + 1} failed: ` +
              `${translationError.code} - ${translationError.message}`,
          );
          // A bad key or an empty balance will fail every remaining request, so
          // stop the page instead of burning quota on certain failures. Single-
          // segment `bad_request` stays local so one awkward paragraph does not
          // abort the rest of the page.
          if (
            translationError.code === "provider_unavailable" ||
            translationError.code === "auth_failed" ||
            translationError.code === "insufficient_balance" ||
            translationError.code === "config_missing"
          ) {
            fatal = translationError;
            return;
          }
        } finally {
          emitAll();
        }
      }
    },
  );

  try {
    await Promise.all(workers);
  } finally {
    progress.running = false;
  }

  // Formulas and tables are deliberately never translated, so they must not
  // count as outstanding work - otherwise a page with an equation would report
  // "partial" forever.
  const prose = page.segments.filter(translatable);
  const doneCount = prose.filter((s) => s.status === "done").length;
  const failedCount = prose.filter((s) => s.status === "failed").length;
  page.doneCount = doneCount;
  page.status =
    doneCount === prose.length
      ? "done"
      : doneCount > 0
        ? "partial"
        : failedCount > 0
          ? "failed"
          : "pending";
  page.updatedAt = Date.now();
  document_.updatedAt = page.updatedAt;

  if (fatal) {
    progress.error = {
      code: (fatal as TranslationError).code,
      message: (fatal as TranslationError).message,
    };
    appendViewLog(
      "error",
      getString("log-page-fatal", {
        args: {
          page: pageIndex + 1,
          message: `${(fatal as TranslationError).message} [${(fatal as TranslationError).code}]`,
        },
      }),
      attachmentID,
    );
  }
  emitAll();
  appendViewLog(
    "info",
    cancellation.cancelled
      ? getString("log-page-cancelled", { args: { page: pageIndex + 1 } })
      : getString("log-page-done", {
          args: { page: pageIndex + 1, done: doneCount, total: prose.length },
        }),
    attachmentID,
  );
  logger.info(
    MODULE,
    // Counted against prose: formulas and tables are never sent to the model, so
    // counting them would report a finished page as incomplete.
    `page ${pageIndex + 1} of ${document_.attachmentKey}: ${doneCount}/${prose.length} prose segment(s) translated` +
      (cancellation.cancelled ? " (cancelled)" : ""),
  );
  return progress;
}

interface TranslateSegmentArgs {
  dispatcher: Dispatcher;
  systemPrompt: string;
  richSystemPrompt: string;
  documentTopic: string;
  page: PageRecord;
  segment: SegmentRecord;
  /** Attachment key, for the cache. */
  documentKey: string;
  /** Cache key of this segment, or null when caching is off. */
  cacheKey: string | null;
  /** Which backend this dispatcher is, for the cache's metadata. */
  provider: string;
  neighbors: SegmentNeighbors;
  settings: ReturnType<typeof getTranslationSettings>;
  cancellation: Cancellation;
  callbacks: TranslatePageCallbacks;
}

/**
 * Extracts a concise paper title / opening abstract anchor from page 1 so
 * paragraphs on later pages keep consistent domain terminology.
 */
function extractDocumentTopic(document_: AttachmentDocument): string {
  const firstPage = document_.pages[0];
  if (!firstPage) {
    return "";
  }
  const snippets: string[] = [];
  let chars = 0;
  for (const segment of firstPage.segments) {
    if (segment.kind !== "paragraph") {
      continue;
    }
    const text = segment.sourceText.replace(/\s+/g, " ").trim();
    if (text.length < 15) {
      continue;
    }
    snippets.push(text);
    chars += text.length;
    if (snippets.length >= 2 || chars >= 220) {
      break;
    }
  }
  return snippets.join(" | ").slice(0, 280);
}

/** Finds the nearest preceding prose segment that already has a translation. */
function findRecentTranslatedProse(
  page: PageRecord,
  ordinal: number,
  neighbors: SegmentNeighbors,
): SegmentRecord | null {
  if (neighbors.previous?.segment.targetText) {
    return neighbors.previous.segment;
  }
  for (let i = ordinal - 1; i >= 0 && ordinal - i <= 5; i--) {
    const candidate = page.segments[i];
    if (candidate?.kind === "paragraph" && candidate.targetText) {
      return candidate;
    }
  }
  return neighbors.previous?.segment ?? null;
}

async function translateSegment(args: TranslateSegmentArgs): Promise<void> {
  const {
    dispatcher,
    systemPrompt,
    richSystemPrompt,
    documentTopic,
    page,
    segment,
    settings,
  } = args;

  segment.status = "translating";
  segment.attempts++;
  segment.updatedAt = Date.now();
  args.callbacks.onSegmentUpdated?.(segment);

  const continuationPrevious =
    args.neighbors.previousContinues && args.neighbors.previous
      ? args.neighbors.previous.segment
      : null;
  const continuationNext =
    args.neighbors.nextContinues && args.neighbors.next
      ? args.neighbors.next.segment
      : null;
  const contextPrevious =
    settings.contextMaxChars > 0
      ? (continuationPrevious ??
        findRecentTranslatedProse(page, segment.ordinal, args.neighbors))
      : null;
  const contextNext =
    settings.contextMaxChars > 0
      ? (continuationNext ?? args.neighbors.next?.segment ?? null)
      : null;
  const sharedContext = {
    documentTopic:
      settings.contextMaxChars > 0 && documentTopic ? documentTopic : undefined,
    previous: contextPrevious
      ? {
          sourceText: contextPrevious.sourceText,
          targetText: contextPrevious.targetText,
        }
      : undefined,
    nextSourceText: contextNext?.sourceText,
    continuation:
      args.neighbors.previousContinues || args.neighbors.nextContinues,
    maxContextChars: settings.contextMaxChars,
  };
  /**
   * Formulas and inline mathematics are masked before the text leaves the
   * plugin and put back afterwards.
   *
   * Machine-translation backends rewrite or drop anything they do not recognise
   * as a word, which is how a symbol came back as a tofu box or a stray glyph.
   * They translate `sourceText` only and ignore every prompt, so the instruction
   * route cannot cover them; replacing the spans with a plain marker does, and
   * it works for the LLM providers too. The context around the segment stays
   * unmasked: it is only background for the model and is never rewritten here.
   */
  const { text: maskedSource, spans } = protectSymbolSpans(segment.sourceText);
  assignFormulaPlaceholders(segment.inlineFormulas ?? [], spans);
  const formulaMap = buildFormulaMap(spans, segment.inlineFormulas ?? []);
  const userPrompt = buildUserPrompt({
    sourceText: maskedSource,
    ...sharedContext,
  });
  const repairedRichSource = repairFormulaPromptText(segment.sourceText);
  const richUserPrompt =
    buildUserPrompt({
      sourceText: repairedRichSource,
      ...sharedContext,
    }) +
    '\n\nReturn a single valid JSON object only: {"translation": "..."}. Format genuine inline math with KaTeX $...$ delimiters and double-escape all LaTeX backslashes.';

  const baseMaxTokens = Math.max(
    settings.thinkingEnabled ? 4096 : 1024,
    Math.round(Math.max(maskedSource.length, repairedRichSource.length) * 2.5),
  );
  await concurrencyGate.acquire(args.cancellation);
  let response;
  try {
    response = await dispatcher.translate({
      sourceText: maskedSource,
      richSourceText: segment.sourceText,
      systemPrompt,
      richSystemPrompt,
      userPrompt,
      richUserPrompt,
      formulaMap,
      sourceLang: settings.sourceLang,
      targetLang: settings.targetLang,
      signal: args.cancellation,
      // Generous budget so JSON + KaTeX LaTeX expansion (or thinking mode) does
      // not prematurely hit finish_reason="length".
      maxOutputTokens: Math.min(8192, baseMaxTokens),
    });
  } finally {
    concurrencyGate.release();
  }

  args.cancellation.throwIfCancelled();
  const rich = response.structuredExpected
    ? parseRichTranslationResponse(response.targetText)
    : null;
  if (response.structuredExpected && !rich) {
    throw new TranslationError(
      "invalid_response",
      "The model did not return the requested rich-text translation JSON",
    );
  }
  /**
   * Clean the model's own markup first, then restore the shielded symbols - in
   * that order so the cleanup can never touch text that came from the PDF.
   */
  const structured =
    spans.length && !rich && response.structuredExpected
      ? parseStructuredFormulaResponse(response.targetText, spans.length)
      : null;
  const renderText = rich
    ? rich.translation
    : stripLatexMarkup(structured?.translation ?? response.targetText);
  const restored = rich
    ? plainTextFromRich(rich.translation)
    : restoreSymbolSpans(renderText, spans);
  if (spans.length && hasUnrestoredSpans(restored)) {
    // The backend dropped or mangled a marker, so a formula came back missing.
    // Keep the translation (it is still readable) but leave a trace to explain
    // the gap instead of failing silently.
    logger.warn(
      MODULE,
      `provider ${args.provider} left ${spans.length} symbol placeholder(s) unrestored on page ${page.pageIndex + 1} segment ${segment.ordinal}`,
    );
  }
  segment.targetText = restored;
  segment.renderText = renderText;
  segment.richTextMode = !!rich;
  if (structured) {
    applyFormulaMathML(
      segment.inlineFormulas ?? [],
      spans,
      structured.formulas,
    );
  }
  segment.status = "done";
  segment.errorCode = null;
  segment.updatedAt = Date.now();

  /**
   * Store the finished translation. Written through the cache's coalescing
   * writer, so a page's worth of segments costs one file write (requirement 9.5:
   * an interrupted run must not lose what already succeeded).
   */
  if (args.cacheKey) {
    putCached(args.documentKey, args.cacheKey, {
      targetText: segment.targetText,
      renderText: segment.renderText ?? undefined,
      richTextMode: segment.richTextMode,
      provider: args.provider,
      model: response.model,
      createdAt: Date.now(),
      formulaMathML: segment.inlineFormulas
        ?.filter((formula) => formula.mathml)
        .reduce<Record<string, string>>((result, formula) => {
          result[formula.text] = formula.mathml ?? "";
          return result;
        }, {}),
    });
  }
  args.callbacks.onSegmentUpdated?.(segment);
}

interface StructuredFormulaResponse {
  translation: string;
  formulas: Record<string, string>;
}

/** Converts a rich KaTeX string into readable plain text for search/fallback. */
function plainTextFromRich(richText: string): string {
  const sentinel = "\uE000";
  const escaped = richText.replace(/\\\$/g, sentinel);
  const unwrapped = escaped
    .replace(/\$\$([\s\S]*?)\$\$/g, "$1")
    .replace(/\$([^$\n]+?)\$/g, "$1");
  return stripLatexMarkup(unwrapped).replaceAll(sentinel, "$");
}

export function parseStructuredFormulaResponse(
  text: string,
  placeholderCount: number,
): StructuredFormulaResponse | null {
  const candidate = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const object = parsed as Record<string, unknown>;
  if (typeof object.translation !== "string" || !object.formulas) {
    return null;
  }
  if (
    !object.formulas ||
    typeof object.formulas !== "object" ||
    Array.isArray(object.formulas)
  ) {
    return null;
  }
  const formulas: Record<string, string> = {};
  for (let index = 0; index < placeholderCount; index++) {
    const mathml = (object.formulas as Record<string, unknown>)[String(index)];
    if (
      typeof mathml !== "string" ||
      !/<math(?:\s|>)/i.test(mathml) ||
      !/<\/math>/i.test(mathml) ||
      !object.translation.includes(`\u27e6${index}\u27e7`)
    ) {
      return null;
    }
    formulas[String(index)] = mathml;
  }
  return { translation: object.translation, formulas };
}

function applyFormulaMathML(
  formulas: readonly InlineFormulaRun[],
  spans: readonly string[],
  mathml: Record<string, string>,
): void {
  for (let index = 0; index < spans.length; index++) {
    const normalized = spans[index].replace(/\s+/g, "");
    const formula =
      formulas.find(
        (candidate) => candidate.text.replace(/\s+/g, "") === normalized,
      ) ?? formulas[index];
    if (formula) {
      formula.mathml = mathml[String(index)];
    }
  }
}

export function summarize(document_: AttachmentDocument): string {
  const pages = document_.pages;
  const done = pages.filter((page) => page.status === "done").length;
  return `${done}/${pages.length} page(s) translated`;
}
