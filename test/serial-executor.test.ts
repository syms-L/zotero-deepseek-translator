import { assert } from "chai";
import { SerialExecutor } from "../src/utils/serial-executor";

describe("serial executor", function () {
  it("starts each task after the previous one finishes", async function () {
    const executor = new SerialExecutor();
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = executor.run(async () => {
      events.push("first:start");
      await gate;
      events.push("first:end");
    });
    const second = executor.run(async () => {
      events.push("second");
    });
    await Promise.resolve();
    assert.deepEqual(events, ["first:start"]);

    release();
    await Promise.all([first, second]);
    assert.deepEqual(events, ["first:start", "first:end", "second"]);
  });

  it("continues after a task rejects", async function () {
    const executor = new SerialExecutor();
    let ran = false;

    try {
      await executor.run(async () => {
        throw new Error("expected");
      });
    } catch {
      // The next task still has to run after the failure.
    }
    await executor.run(async () => {
      ran = true;
    });
    assert.isTrue(ran);
  });
});
