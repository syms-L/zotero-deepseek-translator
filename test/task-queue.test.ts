import { assert } from "chai";
import { TranslationQueue, type QueueTask } from "../src/core/task-queue";

function makeDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("translation queue preemption and promotion", function () {
  it("cancels stale current-page tasks (running and queued) when jumping back to page 1", async function () {
    const queue = new TranslationQueue(() => 1);
    const cancelled: string[] = [];
    const started: string[] = [];
    const p8Done = makeDeferred();

    const makeTask = (
      attachmentID: number,
      pageIndex: number,
      priority: QueueTask["priority"],
      gate?: ReturnType<typeof makeDeferred>,
    ): QueueTask => {
      const id = `${attachmentID}:${pageIndex}`;
      return {
        id,
        attachmentID,
        pageIndex,
        priority,
        run: async () => {
          started.push(id);
          if (gate) {
            await gate.promise;
          }
        },
        cancel: () => {
          cancelled.push(id);
          gate?.resolve();
        },
      };
    };

    // Reader lands on page 8 (running), then scrolls past page 5 (queued),
    // while another attachment's task and an explicit user task also exist.
    assert.isTrue(queue.enqueue(makeTask(1, 7, "current", p8Done)));
    assert.isTrue(queue.enqueue(makeTask(1, 4, "current")));
    assert.isTrue(queue.enqueue(makeTask(1, 3, "user")));
    assert.isTrue(queue.enqueue(makeTask(2, 2, "current")));

    // Reader rapidly scrolls back to page 1 (index 0).
    const dropped = queue.cancelStaleCurrent(1, 0);
    assert.equal(dropped, 2);
    assert.includeMembers(cancelled, ["1:7", "1:4"]);
    assert.notInclude(cancelled, "1:3");
    assert.notInclude(cancelled, "2:2");

    // Enqueue page 1 as current; it should run ahead of user/other tasks once p8 yields.
    assert.isTrue(queue.enqueue(makeTask(1, 0, "current")));
    await new Promise((r) => setTimeout(r, 20));
    assert.include(started, "1:0");
  });

  it("promotes a queued prefetch task to current priority when the reader navigates to it", function () {
    const queue = new TranslationQueue(() => 1);
    const gate = makeDeferred();
    queue.enqueue({
      id: "1:7",
      attachmentID: 1,
      pageIndex: 7,
      priority: "current",
      run: () => gate.promise,
      cancel: () => gate.resolve(),
    });
    queue.enqueue({
      id: "1:2",
      attachmentID: 1,
      pageIndex: 2,
      priority: "user",
      run: async () => {},
      cancel: () => {},
    });
    queue.enqueue({
      id: "1:0",
      attachmentID: 1,
      pageIndex: 0,
      priority: "prefetch",
      run: async () => {},
      cancel: () => {},
    });

    assert.equal(queue.snapshot().next?.pageIndex, 2);
    assert.isTrue(queue.promote("1:0", "current"));
    assert.equal(queue.snapshot().next?.pageIndex, 0);
    assert.equal(queue.snapshot().next?.priority, "current");
    gate.resolve();
  });
});
