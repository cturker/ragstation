import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyConfigEnvOverrides, parseConfig, resolveConfig, resolveSettingSources } from "../src/config.js";

/** Loads a config the way the server does: file, then env overrides, then resolve (with the file for the sources). */
function load(fileConfig: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) {
  return resolveConfig(parseConfig(applyConfigEnvOverrides(fileConfig, env)), "test.yaml", process.cwd(), { env, fileConfig });
}

describe("server-wide concurrency settings", () => {
  it("are set from .env (RAG_*) over the config file over the defaults, and say where each value comes from", () => {
    const resolved = load(
      { limits: { maxConcurrentIndexJobs: 3 }, rateLimit: { maxRequestsPerMinute: 120 } },
      {
        RAG_QUEUE_TIMEOUT_MS: "15000",
        RAG_RATE_LIMIT_PER_MINUTE: "30",
        RAG_EMBEDDING_MAX_PARALLEL_REQUESTS: "4",
        RAG_CHAT_MAX_PARALLEL_REQUESTS: "2",
      },
    );
    assert.equal(resolved.queueTimeoutMs, 15000);
    assert.equal(resolved.maxConcurrentIndexJobs, 3);
    assert.equal(resolved.rateLimitMaxRequestsPerWindow, 30);
    assert.equal(resolved.rateLimitWindowMs, 60000);
    assert.equal(resolved.rateLimitEnabled, true);
    assert.equal(resolved.embedding.maxParallelRequests, 4);
    assert.equal(resolved.chat.maxParallelRequests, 2);
    assert.deepEqual(resolved.settingSources, {
      queueTimeoutMs: "env",
      maxConcurrentIndexJobs: "config",
      builtinThreads: "default",
      rateLimitPerMinute: "env",
      serverEmbeddingMaxParallelRequests: "env",
      serverChatMaxParallelRequests: "env",
    });
  });

  it("have defaults: 30 s queue wait, 2 index jobs, 60 requests per minute, 1 request at a time per server service", () => {
    const resolved = load({});
    assert.equal(resolved.queueTimeoutMs, 30000);
    assert.equal(resolved.maxConcurrentIndexJobs, 2);
    assert.equal(resolved.rateLimitMaxRequestsPerWindow, 60);
    assert.equal(resolved.embedding.maxParallelRequests, 1);
    assert.equal(resolved.chat.maxParallelRequests, 1);
    assert.ok(Object.values(resolved.settingSources).every((source) => source === "default"));
  });

  it("RAG_RATE_LIMIT_PER_MINUTE=0 turns the rate limiter off", () => {
    const resolved = load({}, { RAG_RATE_LIMIT_PER_MINUTE: "0" });
    assert.equal(resolved.rateLimitEnabled, false);
  });

  it("an empty env variable does not count as set", () => {
    assert.equal(resolveSettingSources({}, { RAG_QUEUE_TIMEOUT_MS: "  " }).queueTimeoutMs, "default");
  });

  it("rejects invalid values and the removed settings", () => {
    assert.throws(() => load({}, { RAG_MAX_CONCURRENT_INDEX_JOBS: "two" }), /Invalid RAG_MAX_CONCURRENT_INDEX_JOBS/);
    assert.throws(() => load({ chat: { maxParallelRequests: 0 } }), /Invalid config file/);
    assert.throws(() => load({ embedding: { maxParallelRequests: 65 } }), /Invalid config file/);
    assert.throws(() => load({ rateLimit: { maxRequestsPerMinute: -1 } }), /Invalid config file/);
    // Removed: the embedding/generation semaphores and the global document-batch limit (now per service), and the
    // old rate-limit keys (now one value per minute).
    for (const limits of [{ maxConcurrentEmbeddings: 5 }, { maxConcurrentGenerations: 2 }, { maxConcurrentDocumentBatches: 1 }]) {
      assert.throws(() => load({ limits }), /Invalid config file/, JSON.stringify(limits));
    }
    for (const rateLimit of [{ enabled: true }, { windowMs: 60000 }, { maxRequestsPerWindow: 60 }]) {
      assert.throws(() => load({ rateLimit }), /Invalid config file/, JSON.stringify(rateLimit));
    }
  });
});
