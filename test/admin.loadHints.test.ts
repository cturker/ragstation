import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

type LoadHints = (runtime: unknown, limits: unknown, names?: { embedding?: (id: string) => string; chat?: (id: string) => string }) => string[];

// The panel module is plain browser JavaScript without types; loaded by URL so the test type-check does not need them.
const panelModule = pathToFileURL(path.resolve(process.cwd(), "admin", "js", "loadHints.js")).href;
const { loadHints, NO_LOAD_HINTS } = (await import(panelModule)) as { loadHints: LoadHints; NO_LOAD_HINTS: string };

const limits = {
  queueTimeoutMs: { value: 30000, source: "default", env: "RAG_QUEUE_TIMEOUT_MS" },
  maxConcurrentIndexJobs: { value: 2, source: "default", env: "RAG_MAX_CONCURRENT_INDEX_JOBS" },
  builtinThreads: { value: 4, source: "default", env: "RAG_EMBEDDING_BUILTIN_THREADS" },
  serverEmbeddingMaxParallelRequests: { value: 1, source: "default", env: "RAG_EMBEDDING_MAX_PARALLEL_REQUESTS" },
  serverChatMaxParallelRequests: { value: 1, source: "default", env: "RAG_CHAT_MAX_PARALLEL_REQUESTS" },
};

const builtin = (overrides: object = {}) => ({
  target: { provider: "builtin", model: "gemma", serviceId: null },
  threads: 4, state: "ready", busyWith: null, queued: { query: 0, document: 0 }, waitingJobs: 0, ...overrides,
});
const external = (serviceId: string, model: string, inFlight: number, queuedDocuments: number, max: number) => ({
  target: { provider: "openai-compatible", model, serviceId },
  state: "ready", busyWith: inFlight > 0 ? "document" : null,
  queued: { query: 0, document: queuedDocuments }, inFlight: { query: 0, document: inFlight },
  maxParallelRequests: max, waitingJobs: queuedDocuments > 0 ? 1 : 0,
});
const runtime = (overrides: object = {}) => ({
  embeddingQueues: [builtin()],
  indexJobs: { running: 0, queued: 0, maxConcurrent: 2 },
  generation: [],
  ...overrides,
});

describe("panel load hints (Health -> Load right now)", () => {
  it("gives no hint when nothing waits, and none without runtime data", () => {
    assert.deepEqual(loadHints(runtime(), limits), []);
    assert.deepEqual(loadHints(null, limits), []);
    assert.equal(NO_LOAD_HINTS, "Nothing is waiting right now.");
  });

  it("names searches waiting behind index batches on the built-in model, and the operator's thread setting", () => {
    const hints = loadHints(runtime({ embeddingQueues: [builtin({ busyWith: "document", queued: { query: 3, document: 8 } })] }), limits);
    assert.equal(hints.length, 1);
    assert.match(hints[0], /Searches are waiting for index batches on the built-in model gemma/);
    assert.match(hints[0], /RAG_EMBEDDING_BUILTIN_THREADS \(set by the server operator, needs a restart\)/);
    // Searches waiting for another search's call, or indexing alone: no bottleneck to report.
    assert.deepEqual(loadHints(runtime({ embeddingQueues: [builtin({ busyWith: "query", queued: { query: 3, document: 0 } })] }), limits), []);
    assert.deepEqual(loadHints(runtime({ embeddingQueues: [builtin({ busyWith: "document", queued: { query: 0, document: 8 } })] }), limits), []);
  });

  it("says when the built-in model is still loading", () => {
    const hints = loadHints(runtime({ embeddingQueues: [builtin({ state: "loading", queued: { query: 2, document: 0 } })] }), limits);
    assert.equal(hints.length, 1);
    assert.match(hints[0], /The built-in model gemma is loading/);
  });

  it("reports an external service whose index call slots are all in use, adding up its models, by name", () => {
    const names = { embedding: (id: string) => (id === "svc1" ? "Team Ollama" : id) };
    const full = runtime({ embeddingQueues: [external("svc1", "a", 1, 0, 2), external("svc1", "b", 1, 4, 2)] });
    const hints = loadHints(full, limits, names);
    assert.equal(hints.length, 1);
    assert.match(hints[0], /All 2 index call slots of embedding service Team Ollama are in use/);
    assert.match(hints[0], /raise its maxParallelRequests in Embedding services/);
    // A free slot, or nothing waiting: no hint.
    assert.deepEqual(loadHints(runtime({ embeddingQueues: [external("svc1", "a", 1, 4, 2)] }), limits, names), []);
    assert.deepEqual(loadHints(runtime({ embeddingQueues: [external("svc1", "a", 2, 0, 2)] }), limits, names), []);
  });

  it("points the server's own embedding service to its env variable", () => {
    const hints = loadHints(runtime({ embeddingQueues: [external("server", "a", 1, 3, 1)] }), limits);
    assert.match(hints[0], /All 1 index call slot of embedding service server/);
    assert.match(hints[0], /RAG_EMBEDDING_MAX_PARALLEL_REQUESTS \(set by the server operator/);
  });

  it("reports index jobs waiting for a free slot only when the limit is reached", () => {
    const hints = loadHints(runtime({ indexJobs: { running: 2, queued: 1, maxConcurrent: 2 } }), limits);
    assert.equal(hints.length, 1);
    assert.match(hints[0], /^1 index job is waiting for a free slot \(limit 2, RAG_MAX_CONCURRENT_INDEX_JOBS\)/);
    assert.deepEqual(loadHints(runtime({ indexJobs: { running: 1, queued: 1, maxConcurrent: 2 } }), limits), []);
  });

  it("reports answers waiting for a chat service with the queue timeout, first, and who changes the limit", () => {
    const names = { chat: (id: string) => (id === "c1" ? "Team LLM" : id) };
    const hints = loadHints(runtime({
      indexJobs: { running: 2, queued: 2, maxConcurrent: 2 },
      generation: [
        { target: { serviceId: "c1" }, maxParallelRequests: 2, inFlight: 2, waiting: 3 },
        { target: { serviceId: "server" }, maxParallelRequests: 1, inFlight: 1, waiting: 1 },
        { target: { serviceId: "c2" }, maxParallelRequests: 1, inFlight: 1, waiting: 0 },
      ],
    }), limits, names);
    assert.equal(hints.length, 3);
    assert.match(hints[0], /^3 answers are waiting for chat service Team LLM \(2 at once\)\. Waits longer than 30 s end with 503\./);
    assert.match(hints[0], /raise its maxParallelRequests in Chat services/);
    assert.match(hints[1], /^1 answer is waiting for chat service server/);
    assert.match(hints[1], /RAG_CHAT_MAX_PARALLEL_REQUESTS \(set by the server operator/);
    assert.match(hints[2], /^2 index jobs are waiting/);
  });

  it("still gives the hint without server-info limits, only without the env names and the timeout", () => {
    const hints = loadHints(runtime({
      embeddingQueues: [builtin({ busyWith: "document", queued: { query: 1, document: 1 } })],
      generation: [{ target: { serviceId: "server" }, maxParallelRequests: 1, inFlight: 1, waiting: 1 }],
    }), null);
    assert.equal(hints.length, 2);
    assert.doesNotMatch(hints.join(" "), /RAG_|Waits longer/);
    assert.match(hints[1], /a server setting \(set by the server operator/);
  });
});
