import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { config, type ResolvedConfig } from "../src/config.js";
import { clearEmbeddingInstances, getEmbeddings, type EmbeddingTarget } from "../src/embeddings/index.js";
import { embeddingSchedulers } from "../src/embeddings/scheduler.js";
import { RagQueryError, retrieveSources, retryAfterSeconds } from "../src/rag.js";

/**
 * The wait in the embedding model's queue (not only the wait for a semaphore slot) is bounded by
 * limits.queueTimeoutMs, and a query that gave up (timeout) leaves that queue and is never sent.
 */

const EMBED_URL = "http://embed-queue.test/v1";

/** A fetch whose embedding calls hang until released; counts the texts it was sent. */
function hangingFetch() {
  const sentTexts: string[][] = [];
  const releases: Array<() => void> = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { input: string[] };
    sentTexts.push(body.input);
    await new Promise<void>((resolve, reject) => {
      releases.push(resolve);
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    });
    return new Response(JSON.stringify({ data: body.input.map((_text, index) => ({ index, embedding: [1, 0, 0] })) }), { status: 200 });
  }) as typeof fetch;
  return { sentTexts, releases, fetchImpl };
}

function target(serviceId: string): EmbeddingTarget {
  return {
    provider: "openai-compatible",
    model: "queue-model",
    serviceId,
    connection: { serviceId, baseUrl: EMBED_URL, version: "v1" },
  };
}

function options(runtimeConfig: ResolvedConfig, embeddingTarget: EmbeddingTarget) {
  return {
    collectionName: "queue-test",
    embeddingProvider: "openai-compatible" as const,
    embeddingModel: "queue-model",
    embeddingTarget,
    runtimeConfig,
    collectionVerified: true,
  };
}

describe("Retry-After of a queue timeout", () => {
  it("is a tenth of limits.queueTimeoutMs in seconds, between 1 and 10", () => {
    assert.equal(retryAfterSeconds(100), 1);
    assert.equal(retryAfterSeconds(5_000), 1);
    assert.equal(retryAfterSeconds(15_000), 2);
    assert.equal(retryAfterSeconds(30_000), 3);
    assert.equal(retryAfterSeconds(60_000), 6);
    assert.equal(retryAfterSeconds(100_000), 10);
    assert.equal(retryAfterSeconds(600_000), 10);
  });
});

describe("query embedding queue limits", () => {
  it("answers 503 MODEL_BACKPRESSURE when a search waits in the model's queue longer than queueTimeoutMs", async (t) => {
    const fake = hangingFetch();
    t.mock.method(globalThis, "fetch", fake.fetchImpl);
    const runtimeConfig: ResolvedConfig = { ...config, queueTimeoutMs: 100, ragTimeoutMs: 10_000 };
    const embeddingTarget = target("svc-queue-timeout");
    try {
      // The first search holds the service's query lane; the second waits in the scheduler's queue.
      const first = retrieveSources("first", options(runtimeConfig, embeddingTarget)).catch((error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const startedAt = Date.now();
      await assert.rejects(retrieveSources("second", options(runtimeConfig, embeddingTarget)), (error: unknown) => {
        assert.ok(error instanceof RagQueryError);
        assert.equal(error.code, "MODEL_BACKPRESSURE");
        assert.equal(error.statusCode, 503);
        assert.equal(error.details?.stage, "queued");
        assert.ok(Number(error.details?.waitedMs) >= 90, `waitedMs ${error.details?.waitedMs}`);
        assert.equal(error.retryAfterSeconds, 1);
        assert.equal(error.details?.retryAfterSeconds, 1);
        return true;
      });
      assert.ok(Date.now() - startedAt < 2000, "bounded by queueTimeoutMs, not ragTimeoutMs");
      fake.releases.forEach((release) => release());
      await first;
      assert.deepEqual(fake.sentTexts, [["first"]], "the timed-out search was never sent");
    } finally {
      fake.releases.forEach((release) => release());
      clearEmbeddingInstances();
    }
  });

  it("takes a search that hit ragTimeoutMs out of the model's queue", async (t) => {
    const fake = hangingFetch();
    t.mock.method(globalThis, "fetch", fake.fetchImpl);
    const runtimeConfig: ResolvedConfig = { ...config, queueTimeoutMs: 10_000, ragTimeoutMs: 150 };
    const embeddingTarget = target("svc-rag-timeout");
    try {
      // A search without a timeout holds the service's query lane until released.
      // (Created first with a long HTTP timeout; the cached client is then shared with the search below.)
      const holder = getEmbeddings({ ...runtimeConfig, ragTimeoutMs: 10_000 }, embeddingTarget).embedQuery("holder");
      await new Promise((resolve) => setTimeout(resolve, 20));
      await assert.rejects(retrieveSources("second", options(runtimeConfig, embeddingTarget)), RagQueryError);
      const entry = embeddingSchedulers().find((scheduler) => scheduler.target.serviceId === "svc-rag-timeout");
      assert.equal(entry?.scheduler.status().queued.query, 0, "no longer queued");
      fake.releases.forEach((release) => release());
      await holder;
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(fake.sentTexts, [["holder"]], "the timed-out search was never sent");
    } finally {
      fake.releases.forEach((release) => release());
      clearEmbeddingInstances();
    }
  });

  it("keeps one scheduler per service and model when its URL or key changes", async (t) => {
    const fake = hangingFetch();
    t.mock.method(globalThis, "fetch", fake.fetchImpl);
    const runtimeConfig: ResolvedConfig = { ...config, queueTimeoutMs: 10_000, ragTimeoutMs: 10_000 };
    try {
      for (const version of ["v1", "v2", "v3"]) {
        const embeddingTarget = { ...target("svc-edited"), connection: { serviceId: "svc-edited", baseUrl: `${EMBED_URL}/${version}`, version } };
        const pending = retrieveSources("q", options(runtimeConfig, embeddingTarget)).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 10));
        fake.releases.forEach((release) => release());
        await pending;
      }
      const entries = embeddingSchedulers().filter((scheduler) => scheduler.target.serviceId === "svc-edited");
      assert.equal(entries.length, 1);
    } finally {
      fake.releases.forEach((release) => release());
      clearEmbeddingInstances();
    }
  });
});
