import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { applyConfigEnvOverrides, parseConfig } from "../src/config.js";
import { toPortablePath } from "../src/paths.js";

describe("toPortablePath", () => {
  const root = path.resolve(os.tmpdir(), "portable-root");

  it("makes absolute paths inside the project relative with forward slashes", () => {
    assert.equal(toPortablePath(path.join(root, "data", "dataset1"), root), "data/dataset1");
  });

  it("keeps relative paths inside the project relative", () => {
    assert.equal(toPortablePath("data", root), "data");
    assert.equal(toPortablePath("./data/dataset1/", root), "data/dataset1");
  });

  it("returns '.' for the project root itself", () => {
    assert.equal(toPortablePath(root, root), ".");
  });

  it("leaves paths outside the project unchanged", () => {
    const outside = path.resolve(os.tmpdir(), "elsewhere", "docs");
    assert.equal(toPortablePath(outside, root), outside);
  });
});

describe("config environment overrides", () => {
  const raw = {
    server: { port: 3010 },
    registry: { path: "data/registry.sqlite" },
    chroma: { url: "http://localhost:8000" },
    collectionDefaults: {
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 200,
      retrievalK: 5,
      retrievalDistanceThreshold: 1.2,
      timeoutMs: 180000,
    },
    readiness: { timeoutMs: 30000, embeddingProbeText: "Merhaba", chatProbeText: "Orda misin?" },
  };

  it("lets RAG_* variables override file values without mutating the input", () => {
    const overridden = parseConfig(applyConfigEnvOverrides(raw, {
      RAG_PORT: "8080",
      RAG_CHROMA_URL: "http://chroma:8000",
      RAG_EMBEDDING_PROVIDER: "openai-compatible",
      RAG_EMBEDDING_BASE_URL: "http://host.docker.internal:11434/v1",
      RAG_EMBEDDING_MODEL: "nomic-embed-text",
      RAG_EMBEDDING_CACHE_DIR: "/models",
      // Removed with server folder collections: no longer read.
      RAG_SOURCE_PATH: "/data",
      RAG_CHAT_BASE_URL: "http://ollama:11434/v1",
      RAG_CHAT_MODEL: "gemma3:4b",
    }));

    assert.equal(overridden.server.port, 8080);
    assert.equal(overridden.chroma.url, "http://chroma:8000");
    // The embedding section does not exist in the file; the overrides create it.
    assert.deepEqual(overridden.embedding, {
      provider: "openai-compatible",
      baseUrl: "http://host.docker.internal:11434/v1",
      model: "nomic-embed-text",
      cacheDir: "/models",
      builtinThreads: 0,
      maxParallelRequests: 1,
    });
    // The chat section does not exist in the file; the override creates it.
    assert.deepEqual(overridden.chat, { baseUrl: "http://ollama:11434/v1", model: "gemma3:4b", maxParallelRequests: 1 });
    assert.equal("sourcePath" in overridden.collectionDefaults, false);
    assert.equal(raw.server.port, 3010);
  });

  it("ignores empty variables and rejects a non-integer port", () => {
    assert.deepEqual(applyConfigEnvOverrides(raw, { RAG_CHROMA_URL: "  " }), raw);
    assert.throws(() => applyConfigEnvOverrides(raw, { RAG_PORT: "abc" }), /Invalid RAG_PORT/);
  });
});
