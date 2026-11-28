import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import type { CollectionRegistry, IndexJob } from "../src/collections/types.js";
import { config } from "../src/config.js";
import { createIndexJobRunner, waitingForSlotMessage, WAITING_FOR_SLOT_EVENT_MESSAGE } from "../src/indexing/jobRunner.js";
import type { buildPhysicalCollection } from "../src/indexing/buildPhysicalCollection.js";

const context = { tenantId: "t", userId: "u", requestId: "r" };
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function queuedJob(registry: CollectionRegistry, name: string) {
  const collection = await registry.createCollection(context, {
    displayName: name,
    embeddingModel: "m",
    distanceMetric: "l2",
    chunkSize: 500,
    chunkOverlap: 50,
    retrievalK: 5,
    retrievalDistanceThreshold: 1,
  });
  return registry.beginIndexJob(context, collection.id);
}

/** A physical build per job that finishes when the test says so (and stops on abort). */
function controlledBuilds() {
  const started: string[] = [];
  const finishers = new Map<string, () => void>();
  const build = (async (input: Parameters<typeof buildPhysicalCollection>[0]) => {
    started.push(input.jobId!);
    await new Promise<void>((resolve, reject) => {
      finishers.set(input.jobId!, resolve);
      input.signal?.addEventListener("abort", () => reject(new Error("Build aborted")), { once: true });
    });
    return { indexedFileCount: 1, parsedSourceDocumentCount: 1, chunkCount: 1 };
  }) as unknown as typeof buildPhysicalCollection;
  return { started, finish: (jobId: string) => finishers.get(jobId)?.(), build };
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string) {
  for (let i = 0; i < 200; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for: ${label}`);
}

describe("index job queue (limits.maxConcurrentIndexJobs)", () => {
  const registries: CollectionRegistry[] = [];
  afterEach(() => {
    registries.splice(0).forEach((registry) => registry.close?.());
  });

  function setup(maxConcurrent: number) {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    registries.push(registry);
    const builds = controlledBuilds();
    const runner = createIndexJobRunner({
      registry,
      runtimeConfig: config,
      maxConcurrent,
      log: () => {},
      jobDeps: { buildPhysicalCollection: builds.build },
    });
    return { registry, builds, runner };
  }

  it("runs at most maxConcurrent jobs; the others wait in order with a queue position and a waiting event", async () => {
    const { registry, builds, runner } = setup(2);
    const jobs: IndexJob[] = [];
    for (const name of ["one", "two", "three", "four"]) jobs.push(await queuedJob(registry, name));
    jobs.forEach((job) => runner.start(job.id));

    await waitFor(() => builds.started.length === 2, "two jobs started");
    assert.deepEqual(builds.started, [jobs[0].id, jobs[1].id]);
    assert.deepEqual(runner.status!(), { running: 2, queued: 2, maxConcurrent: 2 });
    assert.equal(runner.queuePosition!(jobs[0].id), null);
    assert.equal(runner.queuePosition!(jobs[2].id), 1);
    assert.equal(runner.queuePosition!(jobs[3].id), 2);
    assert.equal((await registry.getJob(jobs[2].id))?.status, "queued");

    const events = await registry.listJobEvents(context, jobs[3].id);
    const waiting = events.find((event) => event.code === "JOB_WAITING_FOR_SLOT");
    assert.ok(waiting, "the waiting job records why it waits");
    assert.equal(waiting.message, "Waiting for a free index slot.", "the event message is static");
    assert.equal(waiting.message, WAITING_FOR_SLOT_EVENT_MESSAGE);
    assert.deepEqual(waiting.details, { queuePosition: 2, runningJobs: 2, maxConcurrentIndexJobs: 2 });
    // The live message is computed from the current queue.
    assert.equal(waitingForSlotMessage(3, 2), "Waiting for 3 other index jobs (2 run at a time).");

    // A finished job frees its slot for the next one in the queue.
    builds.finish(jobs[1].id);
    await waitFor(() => builds.started.length === 3, "third job started");
    assert.equal(builds.started[2], jobs[2].id);
    assert.equal(runner.queuePosition!(jobs[3].id), 1);

    builds.finish(jobs[0].id);
    builds.finish(jobs[2].id);
    await waitFor(() => builds.started.length === 4, "fourth job started");
    builds.finish(jobs[3].id);
    await runner.drain();
    for (const job of jobs) assert.equal((await registry.getJob(job.id))?.status, "succeeded");
  });

  it("reads the number of jobs at once live: raising it starts waiting jobs", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    registries.push(registry);
    const builds = controlledBuilds();
    const runtimeConfig = { ...config, maxConcurrentIndexJobs: 1 };
    const runner = createIndexJobRunner({ registry, runtimeConfig, log: () => {}, jobDeps: { buildPhysicalCollection: builds.build } });
    const jobs: IndexJob[] = [];
    for (const name of ["one", "two", "three"]) jobs.push(await queuedJob(registry, name));
    jobs.forEach((job) => runner.start(job.id));
    await waitFor(() => builds.started.length === 1, "one job started");
    assert.deepEqual(runner.status!(), { running: 1, queued: 2, maxConcurrent: 1 });

    runtimeConfig.maxConcurrentIndexJobs = 3;
    runner.pump!();
    await waitFor(() => builds.started.length === 3, "the waiting jobs started");
    assert.deepEqual(runner.status!(), { running: 3, queued: 0, maxConcurrent: 3 });
    jobs.forEach((job) => builds.finish(job.id));
    await runner.drain();
  });

  it("cancelling a waiting job takes it out of the queue; it never starts", async () => {
    const { registry, builds, runner } = setup(1);
    const first = await queuedJob(registry, "first");
    const second = await queuedJob(registry, "second");
    const third = await queuedJob(registry, "third");
    [first, second, third].forEach((job) => runner.start(job.id));
    await waitFor(() => builds.started.length === 1, "first started");

    await runner.abort(second.id);
    assert.equal((await registry.getJob(second.id))?.status, "cancelled");
    assert.equal(runner.queuePosition!(second.id), null);
    assert.equal(runner.queuePosition!(third.id), 1);

    builds.finish(first.id);
    await waitFor(() => builds.started.length === 2, "third started");
    assert.deepEqual(builds.started, [first.id, third.id]);
    builds.finish(third.id);
    await runner.drain();
  });

  it("never fails a queued job as stale; only running jobs without a heartbeat are", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    registries.push(registry);
    const waiting = await queuedJob(registry, "waiting");
    const running = await queuedJob(registry, "running");
    await registry.markIndexJobRunning(running.id);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(await registry.failStaleJobs(10), 1);
    assert.equal((await registry.getJob(running.id))?.status, "failed");
    assert.equal((await registry.getJob(waiting.id))?.status, "queued");
  });

  it("marks waiting jobs alive while they wait", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    registries.push(registry);
    const builds = controlledBuilds();
    const beats: string[] = [];
    const record = registry.recordIndexJobHeartbeat.bind(registry);
    registry.recordIndexJobHeartbeat = async (jobId: string) => {
      beats.push(jobId);
      return record(jobId);
    };
    const runner = createIndexJobRunner({
      registry,
      runtimeConfig: config,
      maxConcurrent: 1,
      heartbeatIntervalMs: 20,
      log: () => {},
      jobDeps: { buildPhysicalCollection: builds.build },
    });
    const first = await queuedJob(registry, "first");
    const second = await queuedJob(registry, "second");
    runner.start(first.id);
    runner.start(second.id);
    await waitFor(() => beats.filter((id) => id === second.id).length >= 3, "waiting job heartbeats");
    builds.finish(first.id);
    await waitFor(() => builds.started.length === 2, "second started");
    builds.finish(second.id);
    await runner.drain();
  });

  it("after a restart, jobs still queued are resumed in their original order; shutdown leaves waiting jobs queued", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    registries.push(registry);
    const before = controlledBuilds();
    const runner = createIndexJobRunner({
      registry,
      runtimeConfig: config,
      maxConcurrent: 1,
      shutdownGraceMs: 50,
      log: () => {},
      jobDeps: { buildPhysicalCollection: before.build },
    });
    const jobs: IndexJob[] = [];
    for (const name of ["a", "b", "c"]) jobs.push(await queuedJob(registry, name));
    jobs.forEach((job) => runner.start(job.id));
    await waitFor(() => before.started.length === 1, "first started");
    await runner.shutdown();
    assert.equal((await registry.getJob(jobs[0].id))?.status, "failed", "the running job is interrupted");
    assert.equal((await registry.getJob(jobs[1].id))?.status, "queued", "waiting jobs are not failed");
    assert.equal((await registry.getJob(jobs[2].id))?.status, "queued");

    const after = controlledBuilds();
    const restarted = createIndexJobRunner({
      registry,
      runtimeConfig: config,
      maxConcurrent: 1,
      log: () => {},
      jobDeps: { buildPhysicalCollection: after.build },
    });
    assert.equal(await restarted.resumeQueued!(), 2);
    await waitFor(() => after.started.length === 1, "resumed job started");
    assert.deepEqual(after.started, [jobs[1].id]);
    assert.equal(restarted.queuePosition!(jobs[2].id), 1);
    after.finish(jobs[1].id);
    await waitFor(() => after.started.length === 2, "next resumed job started");
    assert.equal(after.started[1], jobs[2].id);
    after.finish(jobs[2].id);
    await restarted.drain();
    assert.equal((await registry.getJob(jobs[2].id))?.status, "succeeded");
  });

  it("resumeQueued with staleAfterMs only takes queued jobs that nobody marks alive", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    registries.push(registry);
    const orphan = await queuedJob(registry, "orphan");
    await new Promise((resolve) => setTimeout(resolve, 40));
    const fresh = await queuedJob(registry, "fresh");
    assert.deepEqual(await registry.listQueuedJobIds!({ staleBefore: new Date(Date.now() - 20).toISOString() }), [orphan.id]);
    assert.deepEqual(await registry.listQueuedJobIds!(), [orphan.id, fresh.id]);
    await tick();
  });
});
