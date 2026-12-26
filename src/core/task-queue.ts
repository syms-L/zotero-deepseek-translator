import { logger } from "./logger";

/**
 * The one place page translations are scheduled.
 *
 * Before this, every call translated its page immediately with its own worker
 * pool: flipping through a document could run three pages at once, each with
 * three workers, and a prefetch would compete with the page the reader is
 * looking at. Requirements 8.1-8.12 ask for the opposite - one global queue, one
 * concurrency limit, strict priorities - so every translation becomes a task
 * here and the queue decides when it runs.
 *
 * Priorities, highest first:
 *   1. `current`  - the page on screen, enqueued when the reader lands on it;
 *   2. `user`     - a page the reader asked for by name (toolbar, prefetch hit);
 *   3. `prefetch` - neighbouring pages, so the next flip is instant.
 *
 * Tasks are deduplicated by id (`<attachment>:<page>`), which is what stops a
 * second click on "translate" from paying for the same page twice.
 */

export type TaskPriority = "current" | "user" | "prefetch";

const PRIORITY_RANK: Record<TaskPriority, number> = {
  current: 0,
  user: 1,
  prefetch: 2,
};

export interface QueueTask {
  /** `<attachmentID>:<pageIndex>`, the dedupe key. */
  id: string;
  attachmentID: number;
  pageIndex: number;
  priority: TaskPriority;
  /** Runs the work. The queue owns concurrency, not the task. */
  run(): Promise<void>;
  /** Stops the task; for a queued one the queue simply drops it. */
  cancel(): void;
}

export interface QueueSnapshot {
  pending: number;
  running: number;
  byPriority: Record<TaskPriority, number>;
  /** The page the queue will work on next, for the status line. */
  next: {
    attachmentID: number;
    pageIndex: number;
    priority: TaskPriority;
  } | null;
}

type Listener = (snapshot: QueueSnapshot) => void;

export class TranslationQueue {
  private tasks: QueueTask[] = [];
  private active = new Map<string, QueueTask>();
  private listeners = new Set<Listener>();
  private paused = false;

  constructor(private readonly concurrency: () => number) {}

  /**
   * Adds a task, or promotes an already-queued task if the new request has a
   * higher priority (e.g. a `prefetch` page the reader just navigated to).
   */
  enqueue(task: QueueTask): boolean {
    if (this.active.has(task.id)) {
      return false;
    }
    const existing = this.tasks.find((t) => t.id === task.id);
    if (existing) {
      if (PRIORITY_RANK[task.priority] < PRIORITY_RANK[existing.priority]) {
        existing.priority = task.priority;
        this.sort();
        this.emit();
        this.pump();
      }
      return false;
    }
    this.tasks.push(task);
    this.sort();
    logger.debug(
      "queue",
      `queued ${task.id} as ${task.priority} (${this.tasks.length} waiting)`,
    );
    this.emit();
    this.pump();
    return true;
  }

  /**
   * Raises the priority of a waiting task (e.g. when the reader scrolls onto a
   * page that was sitting at the back of the queue as a `prefetch`).
   */
  promote(id: string, priority: TaskPriority): boolean {
    const existing = this.tasks.find((t) => t.id === id);
    if (
      !existing ||
      PRIORITY_RANK[priority] >= PRIORITY_RANK[existing.priority]
    ) {
      return false;
    }
    existing.priority = priority;
    this.sort();
    this.emit();
    this.pump();
    return true;
  }

  has(id: string): boolean {
    return this.active.has(id) || this.tasks.some((task) => task.id === id);
  }

  /** Cancels a task whether it is running or still waiting. */
  cancel(id: string): boolean {
    const queued = this.tasks.findIndex((task) => task.id === id);
    if (queued >= 0) {
      const [task] = this.tasks.splice(queued, 1);
      task.cancel();
      this.emit();
      return true;
    }
    const running = this.active.get(id);
    if (running) {
      running.cancel();
      return true;
    }
    return false;
  }

  /** Drops queued tasks matching a predicate (used for background prefetches). */
  cancelWhere(
    predicate: (task: QueueTask) => boolean,
    cancelTasks = true,
  ): number {
    const removed: QueueTask[] = [];
    const kept: QueueTask[] = [];
    for (const task of this.tasks) {
      if (predicate(task)) {
        removed.push(task);
      } else {
        kept.push(task);
      }
    }
    this.tasks = kept;
    if (cancelTasks) {
      for (const task of removed) {
        task.cancel();
      }
    }
    if (removed.length) {
      this.emit();
    }
    return removed.length;
  }

  /**
   * Cancels stale automatic `current`-page translations for the same attachment
   * once the reader has scrolled away to another page. Finished segments stay
   * cached, while freeing concurrency slots immediately for the new page.
   */
  cancelStaleCurrent(attachmentID: number, activePageIndex: number): number {
    const matches = (task: QueueTask) =>
      task.priority === "current" &&
      task.attachmentID === attachmentID &&
      task.pageIndex !== activePageIndex;
    let cancelled = this.cancelWhere(matches);
    for (const task of [...this.active.values()]) {
      if (matches(task)) {
        task.cancel();
        cancelled++;
      }
    }
    return cancelled;
  }

  /** Prefetches are background work: this is the "stop the background" switch. */
  cancelPrefetch(attachmentID?: number): number {
    const matches = (task: QueueTask) =>
      task.priority === "prefetch" &&
      (attachmentID === undefined || task.attachmentID === attachmentID);
    let cancelled = this.cancelWhere(matches);
    // A page of prefetch is a hundred requests; leaving a running one alive
    // means the reader's next page waits minutes for work they moved past. What
    // it already translated stays cached, so stopping it costs nothing.
    for (const task of [...this.active.values()]) {
      if (matches(task)) {
        task.cancel();
        cancelled++;
      }
    }
    return cancelled;
  }

  /** Stops everything, running or queued. */
  cancelAll(): number {
    return this.cancelWhere(() => true);
  }

  /** For a shutdown: stop accepting work and cancel what is left. */
  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    this.pump();
  }

  snapshot(): QueueSnapshot {
    const byPriority: Record<TaskPriority, number> = {
      current: 0,
      user: 0,
      prefetch: 0,
    };
    for (const task of this.tasks) {
      byPriority[task.priority]++;
    }
    const next = this.tasks[0];
    return {
      pending: this.tasks.length,
      running: this.active.size,
      byPriority,
      next: next
        ? {
            attachmentID: next.attachmentID,
            pageIndex: next.pageIndex,
            priority: next.priority,
          }
        : null,
    };
  }

  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Highest priority first; within a priority, first come first served. */
  private sort(): void {
    this.tasks.sort(
      (a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority],
    );
  }

  private pump(): void {
    if (this.paused) {
      return;
    }
    while (
      this.active.size < Math.max(1, this.concurrency()) &&
      this.tasks.length
    ) {
      const task = this.pickNext();
      if (!task) {
        return;
      }
      this.active.set(task.id, task);
      this.emit();
      void task
        .run()
        .catch(() => {
          /* the task reports its own errors; the queue only tracks occupancy */
        })
        .finally(() => {
          this.active.delete(task.id);
          this.emit();
          this.pump();
        });
    }
  }

  /**
   * The highest-priority task that is allowed to start now.
   *
   * Prefetching may never occupy every slot: when it did, the reader's own page
   * waited behind four pages of background work, each of them a hundred
   * requests. At least one worker is therefore kept for current/user tasks.
   */
  private pickNext(): QueueTask | null {
    const concurrency = Math.max(1, this.concurrency());
    const prefetchRunning = [...this.active.values()].filter(
      (task) => task.priority === "prefetch",
    ).length;
    const prefetchLimit = Math.max(1, concurrency - 1);
    for (let i = 0; i < this.tasks.length; i++) {
      const task = this.tasks[i];
      if (task.priority === "prefetch" && prefetchRunning >= prefetchLimit) {
        continue;
      }
      this.tasks.splice(i, 1);
      return task;
    }
    return null;
  }

  private emit(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        /* a broken listener must not stop the queue */
      }
    }
  }
}
