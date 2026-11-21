import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EmbeddingScheduler, type EmbedKind } from "../src/embeddings/scheduler.js";
import { QueueTimeoutError } from "../src/http/semaphore.js";

type Call = { kind: EmbedKind; texts: string[]; signal: AbortSignal; finish: (error?: Error) => void };

/** A backend whose calls finish only when the test says so; vectors are [text length]. */
function manualBackend() {
  const calls: Call[] = [];
  const backend = (texts: string[], kind: EmbedKind, signal: AbortSignal) => new Promise<number[][]>((resolve, reject) => {
    calls.push({
      kind,
      texts,
      signal,
      finish: (error) => (error ? reject(error) : resolve(texts.map((text) => [text.length]))),
    });
  });
  return { calls, backend };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("EmbeddingScheduler", () => {
  it("sends queries before waiting document batches and merges the queries that wait together", async () => {
    const { calls, backend } = manualBackend();
    const scheduler = new EmbeddingScheduler(backend, { exclusive: true });
    const doc1 = scheduler.embedDocuments(["d1"], { jobId: "a" });
    const doc2 = scheduler.embedDocuments(["d2"], { jobId: "a" });
    const waits: string[] = [];
    const q1 = scheduler.embedQuery("q1", { onWaiting: (reason) => waits.push(`q1:${reason}`) });
    const q2 = scheduler.embedQuery("qq2", { onWaiting: (reason) => waits.push(`q2:${reason}`) });
    assert.deepEqual(waits, ["q1:indexing", "q2:indexing"]);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].texts, ["d1"]);
    assert.deepEqual(scheduler.status().queued, { query: 2, document: 1 });

    calls[0].finish();
    await tick();
    // Both queries in ONE call, before the second document batch.
    assert.equal(calls.length, 2);
    assert.equal(calls[1].kind, "query");
    assert.deepEqual(calls[1].texts, ["q1", "qq2"]);
    calls[1].finish();
    assert.deepEqual(await q1, [2]);
    assert.deepEqual(await q2, [3]);
    await tick();
    assert.deepEqual(calls[2].texts, ["d2"]);
    calls[2].finish();
    assert.deepEqual(await doc1, [[2]]);
    assert.deepEqual(await doc2, [[2]]);
  });

  it("caps a merged call at maxMergedQueries", async () => {
    const { calls, backend } = manualBackend();
    const scheduler = new EmbeddingScheduler(backend, { exclusive: true, maxMergedQueries: 2 });
    const blocker = scheduler.embedDocuments(["d"]);
    const queries = ["a", "b", "c"].map((text) => scheduler.embedQuery(text));
    calls[0].finish();
    await tick();
    assert.deepEqual(calls[1].texts, ["a", "b"]);
    calls[1].finish();
    await tick();
    assert.deepEqual(calls[2].texts, ["c"]);
    calls[2].finish();
    await Promise.all([blocker, ...queries]);
  });

  it("merges up to 16 waiting searches into one call by default (no other limit in front of the queue)", async () => {
    const { calls, backend } = manualBackend();
    const scheduler = new EmbeddingScheduler(backend, { exclusive: true });
    const blocker = scheduler.embedDocuments(["d"]);
    const queries = Array.from({ length: 20 }, (_value, index) => scheduler.embedQuery(`q${index}`));
    calls[0].finish();
    await tick();
    assert.equal(calls[1].texts.length, 16);
    calls[1].finish();
    await tick();
    assert.equal(calls[2].texts.length, 4);
    calls[2].finish();
    await Promise.all([blocker, ...queries]);
  });

  it("setMaxDocumentCalls changes the document calls in flight of an external target at run time", async () => {
    const { calls, backend } = manualBackend();
    const scheduler = new EmbeddingScheduler(backend, { exclusive: false, maxDocumentCalls: 1 });
    const docs = ["d1", "d2", "d3"].map((text) => scheduler.embedDocuments([text]));
    assert.equal(calls.length, 1);
    scheduler.setMaxDocumentCalls(3);
    assert.equal(calls.length, 3, "the waiting batches start at once");
    assert.equal(scheduler.maxDocumentCalls, 3);
    calls.forEach((call) => call.finish());
    await Promise.all(docs);
    const exclusive = new EmbeddingScheduler(backend, { exclusive: true });
    exclusive.setMaxDocumentCalls(4);
    assert.equal(exclusive.maxDocumentCalls, 1, "the built-in model stays at one call");
  });

  it("takes document batches from the jobs in turn (round-robin), not in arrival order", async () => {
    const { calls, backend } = manualBackend();
    const scheduler = new EmbeddingScheduler(backend, { exclusive: true });
    const big = ["b1", "b2", "b3", "b4"].map((text) => scheduler.embedDocuments([text], { jobId: "big" }));
    const small = ["s1", "s2"].map((text) => scheduler.embedDocuments([text], { jobId: "small" }));
    assert.equal(scheduler.status().waitingJobs, 2);
    const order: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      await tick();
      order.push(calls[i].texts[0]);
      calls[i].finish();
    }
    assert.deepEqual(order, ["b1", "b2", "s1", "b3", "s2", "b4"]);
    await Promise.all([...big, ...small]);
  });

  it("sends a waiting document batch once queries kept an exclusive target busy for the starvation limit", async () => {
    let now = 0;
    const { calls, backend } = manualBackend();
    const scheduler = new EmbeddingScheduler(backend, { exclusive: true, documentStarvationMs: 1000, now: () => now });
    const first = scheduler.embedQuery("q0");
    const doc = scheduler.embedDocuments(["d"], { jobId: "job" });
    // Queries keep coming; each call takes 400 ms.
    const queries: Array<Promise<number[]>> = [first];
    const kinds: EmbedKind[] = [];
    for (let i = 1; i <= 4; i += 1) {
      queries.push(scheduler.embedQuery(`q${i}`));
      await tick();
      const call = calls[calls.length - 1];
      kinds.push(call.kind);
      now += 400;
      call.finish();
    }
    // 0-400 q0, 400-800 q1, 800-1200 q2: at 1200 the batch has waited 1200 ms > 1000, so it goes before q3.
    assert.deepEqual(kinds, ["query", "query", "query", "document"]);
    await tick();
    calls[calls.length - 1].finish();
    await doc;
    await Promise.all(queries);
  });

  it("a query that gives up while queued leaves the queue and is never sent", async () => {
    const { calls, backend } = manualBackend();
    const scheduler = new EmbeddingScheduler(backend, { exclusive: true });
    const blocker = scheduler.embedDocuments(["d"]);
    const controller = new AbortController();
    const abandoned = scheduler.embedQuery("gone", { signal: controller.signal });
    const kept = scheduler.embedQuery("kept");
    controller.abort();
    await assert.rejects(abandoned, { name: "AbortError" });
    assert.deepEqual(scheduler.status().queued, { query: 1, document: 0 });
    calls[0].finish();
    await tick();
    assert.deepEqual(calls[1].texts, ["kept"]);
    calls[1].finish();
    await Promise.all([blocker, kept]);
  });

  it("in a merged call, one caller giving up does not affect the others; the call is aborted only when all gave up", async () => {
    const { calls, backend } = manualBackend();
    const scheduler = new EmbeddingScheduler(backend, { exclusive: false });
    const blocker = scheduler.embedQuery("first");
    const a = new AbortController();
    const b = new AbortController();
    const qa = scheduler.embedQuery("aa", { signal: a.signal });
    const qb = scheduler.embedQuery("bbb", { signal: b.signal });
    calls[0].finish();
    await blocker;
    await tick();
    assert.deepEqual(calls[1].texts, ["aa", "bbb"]);
    a.abort();
    await assert.rejects(qa, { name: "AbortError" });
    assert.equal(calls[1].signal.aborted, false);
    calls[1].finish();
    assert.deepEqual(await qb, [3]);

    const c = new AbortController();
    const d = new AbortController();
    const qc = scheduler.embedQuery("c", { signal: c.signal });
    const qd = scheduler.embedQuery("d", { signal: d.signal });
    await tick();
    c.abort();
    d.abort();
    await assert.rejects(qc, { name: "AbortError" });
    await assert.rejects(qd, { name: "AbortError" });
    assert.equal(calls[2].signal.aborted, true, "every caller gave up: the request to the service is cancelled");
    calls[2].finish(new Error("aborted"));
  });

  it("a cancelled job's waiting batch leaves the queue", async () => {
    const { calls, backend } = manualBackend();
    const scheduler = new EmbeddingScheduler(backend, { exclusive: true });
    const running = scheduler.embedDocuments(["r"], { jobId: "other" });
    const job = new AbortController();
    const waiting = scheduler.embedDocuments(["w"], { jobId: "cancelled", signal: job.signal });
    job.abort();
    await assert.rejects(waiting, { name: "AbortError" });
    assert.equal(scheduler.status().queued.document, 0);
    calls[0].finish();
    await running;
    await tick();
    assert.equal(calls.length, 1);
  });

  it("an external target runs queries beside document batches, with maxParallelRequests document calls", async () => {
    const { calls, backend } = manualBackend();
    const scheduler = new EmbeddingScheduler(backend, { exclusive: false, maxDocumentCalls: 2 });
    const docs = ["d1", "d2", "d3"].map((text, index) => scheduler.embedDocuments([text], { jobId: `job-${index}` }));
    assert.equal(calls.length, 2, "two document calls at once");
    const waits: string[] = [];
    const query = scheduler.embedQuery("q", { onWaiting: (reason) => waits.push(reason) });
    assert.equal(calls.length, 3, "the query does not wait for the document lane");
    assert.equal(calls[2].kind, "query");
    assert.deepEqual(waits, []);
    assert.deepEqual(scheduler.status().inFlight, { query: 1, document: 2 });
    calls[2].finish();
    await query;
    calls[0].finish();
    await tick();
    assert.equal(calls.length, 4);
    calls[1].finish();
    calls[3].finish();
    await Promise.all(docs);
  });

  it("a failed call rejects every caller in it and the queue goes on", async () => {
    const { calls, backend } = manualBackend();
    const scheduler = new EmbeddingScheduler(backend, { exclusive: true });
    const blocker = scheduler.embedDocuments(["d"]);
    const q1 = scheduler.embedQuery("1");
    const q2 = scheduler.embedQuery("2");
    calls[0].finish(new Error("model failed"));
    await assert.rejects(blocker, /model failed/);
    await tick();
    calls[1].finish(new Error("service down"));
    await assert.rejects(q1, /service down/);
    await assert.rejects(q2, /service down/);
    const after = scheduler.embedQuery("after");
    await tick();
    calls[2].finish();
    assert.deepEqual(await after, [5]);
  });
});

describe("EmbeddingScheduler queue timeout and backend swap", () => {
  it("takes a query that waited past its budget out of the queue with a QueueTimeoutError", async () => {
    const { calls, backend } = manualBackend();
    const scheduler = new EmbeddingScheduler(backend, { exclusive: true });
    const blocker = scheduler.embedDocuments(["d1"], { jobId: "a" });
    const startedAt = Date.now() - 40; // 40 ms already spent waiting for a semaphore slot
    const late = scheduler.embedQuery("q1", { queueTimeout: { startedAt, timeoutMs: 60 } });
    await assert.rejects(late, (error: unknown) => {
      assert.ok(error instanceof QueueTimeoutError);
      assert.equal(error.timeoutMs, 60);
      assert.ok(error.waitedMs >= 55, `waitedMs ${error.waitedMs}`);
      return true;
    });
    assert.deepEqual(scheduler.status().queued, { query: 0, document: 0 });
    calls[0].finish();
    await blocker;
    await tick();
    assert.equal(calls.length, 1, "the timed-out query is never sent");
  });

  it("does not time out a query that was sent within its budget", async () => {
    const { calls, backend } = manualBackend();
    const scheduler = new EmbeddingScheduler(backend, { exclusive: true });
    const blocker = scheduler.embedDocuments(["d1"]);
    const query = scheduler.embedQuery("q1", { queueTimeout: { startedAt: Date.now(), timeoutMs: 50 } });
    calls[0].finish();
    await blocker;
    await tick();
    assert.equal(calls[1].kind, "query");
    await new Promise((resolve) => setTimeout(resolve, 80)); // past the budget, but the call is running
    calls[1].finish();
    assert.deepEqual(await query, [2]);
  });

  it("sends later calls with a replaced backend and keeps its queue", async () => {
    const first = manualBackend();
    const second = manualBackend();
    const scheduler = new EmbeddingScheduler(first.backend, { exclusive: false });
    const running = scheduler.embedDocuments(["d1"]);
    const queued = scheduler.embedDocuments(["d2"]);
    scheduler.setBackend(second.backend);
    first.calls[0].finish();
    assert.deepEqual(await running, [[2]]);
    await tick();
    assert.equal(first.calls.length, 1);
    assert.deepEqual(second.calls[0].texts, ["d2"]);
    second.calls[0].finish();
    assert.deepEqual(await queued, [[2]]);
  });
});
