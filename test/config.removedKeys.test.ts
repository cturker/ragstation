import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig, resolveConfig } from "../src/config.js";

const baseRawConfig = {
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

describe("removed config keys", () => {
  it("rejects keys that were removed (no backward compatibility)", () => {
    for (const key of ["ozelgeDataPath", "indexSampleSize", "sourcePath"]) {
      assert.throws(
        () => parseConfig({ ...baseRawConfig, collectionDefaults: { ...baseRawConfig.collectionDefaults, [key]: 0 } }),
        /Invalid config file/,
        key,
      );
    }
    assert.throws(
      () => parseConfig({ ...baseRawConfig, observability: { includeDebugTimings: true } }),
      /Invalid config file/,
    );
  });

  it("names every removed setting of the last release and what replaces it, in one message", () => {
    const lastReleaseSections = {
      limits: { maxConcurrentEmbeddings: 5, maxConcurrentGenerations: 2 },
      rateLimit: { enabled: true, windowMs: 60000, maxRequestsPerWindow: 60 },
      observability: { includeDebugTimings: false },
    };
    assert.throws(
      () => parseConfig({ ...baseRawConfig, ...lastReleaseSections }, "old.yaml"),
      (error: unknown) => {
        const message = (error as Error).message;
        for (const key of [
          "limits.maxConcurrentEmbeddings",
          "limits.maxConcurrentGenerations",
          "rateLimit.enabled",
          "rateLimit.windowMs",
          "rateLimit.maxRequestsPerWindow",
          "observability.includeDebugTimings",
        ]) assert.match(message, new RegExp(key.replace(".", "\\.")), key);
        assert.match(message, /rateLimit\.maxRequestsPerMinute/);
        assert.match(message, /admin panel: Chat services/);
        assert.match(message, /Changed in this version/);
        return true;
      },
    );
  });

  it("still rejects other unknown collectionDefaults keys", () => {
    assert.throws(
      () => parseConfig({
        ...baseRawConfig,
        collectionDefaults: { ...baseRawConfig.collectionDefaults, typoField: true },
      }),
      /Invalid config file/,
    );
  });
});

describe("embedding config", () => {
  it("has only the built-in model's machine settings", () => {
    const resolved = resolveConfig(parseConfig(baseRawConfig), "test.yaml", process.cwd(), { env: {} });
    assert.ok(resolved.embedding.cacheDir.endsWith("models"));
    assert.deepEqual(Object.keys(resolved.embedding).sort(), ["builtinThreads", "cacheDir"]);
  });

  it("refuses the removed server services and names where they went (the admin panel)", () => {
    const error = (() => {
      try {
        parseConfig({
          ...baseRawConfig,
          embedding: { provider: "openai-compatible", model: "nomic-embed-text", baseUrl: "http://localhost:11434/v1", maxParallelRequests: 2 },
          chat: { baseUrl: "http://localhost:11434/v1", model: "gemma3", maxParallelRequests: 2 },
        });
      } catch (caught) {
        return caught as Error;
      }
      return null;
    })();
    assert.ok(error, "the removed keys are refused");
    for (const key of ["embedding.provider", "embedding.model", "embedding.baseUrl", "embedding.maxParallelRequests", "chat.baseUrl", "chat.model", "chat.maxParallelRequests"]) {
      assert.match(error.message, new RegExp(`- ${key.replace(".", "\.")}: removed`), key);
    }
    assert.match(error.message, /admin panel: Embedding services/);
    assert.match(error.message, /admin panel \(Chat services\)/);
  });

  it("rejects the removed ollama section instead of silently ignoring it (no backward compatibility)", () => {
    assert.throws(
      () => parseConfig({ ...baseRawConfig, ollama: { baseUrl: "http://localhost:11434", embeddingModel: "bge-m3" } }),
      /Invalid config file/,
    );
  });
});
