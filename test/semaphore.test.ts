import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { QueueTimeoutError, Semaphore } from "../src/http/semaphore.js";
import { OperationTimeoutError } from "../src/observability/timeout.js";

describe("Semaphore", () => {
  it("counts slots in use and callers waiting", async () => {
    const semaphore = new Semaphore(1);
    assert.equal(semaphore.limit, 1);
    await semaphore.acquire(1000);
    assert.equal(semaphore.inUse, 1);
    assert.equal(semaphore.waiting, 0);
    const second = semaphore.acquire(1000);
    assert.equal(semaphore.waiting, 1);
    semaphore.release();
    await second;
    assert.equal(semaphore.inUse, 1);
    assert.equal(semaphore.waiting, 0);
    semaphore.release();
    assert.equal(semaphore.inUse, 0);
  });

  it("calls onQueued only when the caller has to wait", async () => {
    const semaphore = new Semaphore(1);
    let queued = 0;
    await semaphore.acquire(1000, { onQueued: () => { queued += 1; } });
    assert.equal(queued, 0);
    const waiting = semaphore.acquire(1000, { onQueued: () => { queued += 1; } });
    assert.equal(queued, 1);
    semaphore.release();
    await waiting;
    semaphore.release();
  });

  it("bounds only the wait: a QueueTimeoutError says how long the caller waited", async () => {
    const semaphore = new Semaphore(1);
    // The task holding the slot runs longer than the queue timeout and still finishes.
    const holder = semaphore.run(() => new Promise((resolve) => setTimeout(() => resolve("done"), 150)), 50);
    await assert.rejects(semaphore.run(async () => "never", 50), (error: unknown) => {
      assert.ok(error instanceof QueueTimeoutError);
      assert.ok(error instanceof OperationTimeoutError, "older timeout checks still match");
      assert.equal(error.timeoutMs, 50);
      assert.ok(error.waitedMs >= 45, `waitedMs ${error.waitedMs}`);
      return true;
    });
    assert.equal(semaphore.waiting, 0, "a timed-out caller leaves the queue");
    assert.equal(await holder, "done");
    assert.equal(semaphore.inUse, 0);
  });

  it("an aborted caller leaves the queue", async () => {
    const semaphore = new Semaphore(1);
    await semaphore.acquire(1000);
    const controller = new AbortController();
    const waiting = semaphore.acquire(1000, { abortSignal: controller.signal });
    assert.equal(semaphore.waiting, 1);
    controller.abort();
    await assert.rejects(waiting, (error: unknown) => error instanceof Error && error.name === "AbortError");
    assert.equal(semaphore.waiting, 0);
    semaphore.release();
    assert.equal(semaphore.inUse, 0);
  });
});
