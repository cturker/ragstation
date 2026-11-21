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
  it("waiting callers of different tenants take turns; one tenant's burst does not go first as a block", async () => {
    const semaphore = new Semaphore(1);
    await semaphore.acquire(1000);
    const order: string[] = [];
    const wait = (name: string, tenant: string) => semaphore.acquire(1000, { fairnessKey: tenant }).then(() => {
      order.push(name);
      semaphore.release();
    });
    const all = [wait("a1", "A"), wait("a2", "A"), wait("a3", "A"), wait("b1", "B"), wait("b2", "B")];
    assert.equal(semaphore.waiting, 5);
    semaphore.release();
    await Promise.all(all);
    assert.deepEqual(order, ["a1", "b1", "a2", "b2", "a3"]);
    assert.equal(semaphore.inUse, 0);
    assert.equal(semaphore.waiting, 0);
  });

  it("an aborted caller leaves its tenant's queue without disturbing the others", async () => {
    const semaphore = new Semaphore(1);
    await semaphore.acquire(1000);
    const controller = new AbortController();
    const gone = semaphore.acquire(1000, { fairnessKey: "A", abortSignal: controller.signal });
    const kept = semaphore.acquire(1000, { fairnessKey: "B" });
    controller.abort();
    await assert.rejects(gone, (error: unknown) => error instanceof Error && error.name === "AbortError");
    assert.equal(semaphore.waiting, 1);
    semaphore.release();
    await kept;
    assert.equal(semaphore.inUse, 1);
    semaphore.release();
    assert.equal(semaphore.inUse, 0);
  });
});
