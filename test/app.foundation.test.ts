import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import { after, before, describe, it } from "node:test";
import { createApp, type AppDependencies } from "../src/app.js";
import type { CollectionRegistry, RequestContext } from "../src/collections/types.js";
import type { ChatProviderStatus } from "../src/chat.js";
import type { EmbeddingTarget, EmbeddingTargetStatus } from "../src/embeddings/index.js";
import { config as loadedConfig, type ResolvedConfig } from "../src/config.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";

// Pin the embedding default to builtin: these tests must not depend on the operator's local YAML
// (onboarding may have switched it to an external provider).
const config: ResolvedConfig = {
  ...loadedConfig,
  embedding: { ...loadedConfig.embedding, provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL, baseUrl: "" },
};

type HealthChecks = NonNullable<AppDependencies["healthChecks"]>;

function createHealthyRegistryStub(): CollectionRegistry {
  return {
    listVisibleCollections: async () => [],
    countAllCollections: async () => 0,
    markDocumentsChanged: async () => {},
    listEmbeddingServices: async () => [],
    getEmbeddingService: async () => null,
    createEmbeddingService: async () => { throw new Error("not used"); },
    updateEmbeddingService: async () => { throw new Error("not used"); },
    deleteEmbeddingService: async () => {},
    listCollectionsUsingEmbeddingService: async () => [],
    listChatServices: async () => [],
    getChatService: async () => null,
    createChatService: async () => { throw new Error("not used"); },
    updateChatService: async () => { throw new Error("not used"); },
    deleteChatService: async () => {},
    getChatSettings: async () => null,
    setChatSettings: async () => { throw new Error("not used"); },
    clearChatSettings: async () => {},
    getVisibleCollection: async () => null,
    listPhysicalCollectionsForCollection: async () => [],
    listJobs: async () => ({ jobs: [], nextCursor: null }),
    getSystemOperationsSummary: async (nowIso) => ({
      observedAt: nowIso,
      collections: {
        total: 0,
        creating: 0,
        indexing: 0,
        ready: 0,
        failed: 0,
        archived: 0,
      },
      jobs: {
        total: 0,
        active: 0,
        queued: 0,
        running: 0,
        terminal: 0,
        succeeded: 0,
        failed: 0,
        cancelled: 0,
        oldestActiveUpdatedAt: null,
        oldestActiveAgeSec: null,
        newestFailureAt: null,
      },
      physicalCollections: {
        total: 0,
        building: 0,
        active: 0,
        failedBuild: 0,
        deletePending: 0,
        cleanupFailed: 0,
        deleted: 0,
        cleanupBacklog: 0,
        oldestDueDeleteAt: null,
      },
    }),
    getJob: async () => null,
    getJobContexts: async () => new Map(),
    listJobEvents: async () => [],
    appendJobEvent: async () => {
      throw new Error("Not implemented in foundation test");
    },
    deleteJob: async () => {},
    deleteJobs: async () => {},
    getActiveJobForCollection: async () => null,
    createCollection: async () => {
      throw new Error("Not implemented in foundation test");
    },
    updateCollection: async () => {
      throw new Error("Not implemented in foundation test");
    },
    beginIndexJob: async () => {
      throw new Error("Not implemented in foundation test");
    },
    markIndexJobRunning: async () => {
      throw new Error("Not implemented in foundation test");
    },
    completeIndexJob: async () => {
      throw new Error("Not implemented in foundation test");
    },
    failIndexJob: async () => {
      throw new Error("Not implemented in foundation test");
    },
    failStaleJobs: async () => 0,
    recordIndexJobHeartbeat: async () => {},
    getPhysicalCollection: async () => null,
    createPhysicalCollectionRecord: async () => {
      throw new Error("Not implemented in foundation test");
    },
    markPhysicalCollectionDeleted: async () => {},
    markPhysicalCollectionCleanupFailed: async () => {},
    listDuePhysicalCollectionsForCleanup: async () => [],
    collectionExists: async () => false,
    cancelIndexJob: async (_jobId: string) => ({} as any),
    deleteCollection: async (_context: RequestContext, _collectionId: string) => [],
  };
}

async function startServer(
  registry: CollectionRegistry,
  healthChecks: HealthChecks = createHealthyHealthChecks(),
  runtimeConfig = config,
): Promise<{ server: Server; baseUrl: string }> {
  const app = createApp({ registry, healthChecks, runtimeConfig });
  let startedServer!: Server;

  await new Promise<void>((resolve) => {
    startedServer = app.listen(0, () => resolve());
  });

  const address = startedServer.address();
  assert.ok(address && typeof address !== "string");

  return {
    server: startedServer,
    baseUrl: `http://127.0.0.1:${(address as AddressInfo).port}`,
  };
}

function chatProviderStatus(
  runtimeConfig: ResolvedConfig,
  ok: boolean,
  overrides: Partial<ChatProviderStatus> = {},
): ChatProviderStatus {
  const configured = runtimeConfig.chat.enabled;
  return {
    configured,
    baseUrl: runtimeConfig.chat.baseUrl || null,
    model: runtimeConfig.chat.model || null,
    reachable: configured && ok,
    authOk: configured && ok,
    modelListed: configured && ok ? true : "unknown",
    ok: configured && ok,
    latencyMs: 1,
    ...overrides,
  };
}

function withChat(runtimeConfig: ResolvedConfig): ResolvedConfig {
  return {
    ...runtimeConfig,
    chat: {
      ...runtimeConfig.chat,
      enabled: true,
      baseUrl: "http://chat.test/v1",
      model: "test-chat",
    },
  };
}

function builtinStatus(target: EmbeddingTarget, downloaded: boolean): EmbeddingTargetStatus {
  return {
    provider: target.provider,
    model: target.model,
    configured: true,
    supported: true,
    downloaded,
    approxDownloadMb: 346,
    ok: true,
    latencyMs: 0,
  };
}

function createHealthyHealthChecks(): HealthChecks {
  return {
    checkChromaHealth: async () => ({
      ok: true,
      latencyMs: 1,
      details: {
        reachable: true,
      },
    }),
    // Built-in default model, already downloaded (a cheap cache check; /ready never embeds).
    checkEmbeddingTarget: async (_runtimeConfig: ResolvedConfig, target: EmbeddingTarget) => builtinStatus(target, true),
    // Mirrors the real free check: nothing to probe when no chat LLM is configured.
    checkChatProvider: async (runtimeConfig: ResolvedConfig) => chatProviderStatus(runtimeConfig, true),
    checkIndexingSourceHealth: async () => ({
      ok: true,
      latencyMs: 1,
      details: {
        sourcePath: "data",
        fileCount: 1,
        loadedDocumentCount: 1,
        documentCount: 1,
        unsupportedFiles: [],
      },
    }),
  };
}

async function stopServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

let server: Server;
let baseUrl: string;

before(async () => {
  const started = await startServer(createHealthyRegistryStub());
  server = started.server;
  baseUrl = started.baseUrl;
});

after(async () => {
  await stopServer(server);
});

async function request(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${baseUrl}${path}`, init);
}

describe("app foundation", () => {
  it("serves liveness health", async () => {
    const response = await request("/health");
    const body = await response.json() as { status?: string; alive?: boolean };

    assert.equal(response.status, 200);
    assert.equal(body.status, "ok");
    assert.equal(body.alive, true);
  });

  it("serves the admin panel and the browser example wherever the server is started from", async () => {
    const original = process.cwd();
    process.chdir(os.tmpdir());
    try {
      for (const route of ["/admin/", "/admin/js/main.js", "/test-frontend/"]) {
        const response = await request(route);
        assert.equal(response.status, 200, route);
        await response.text();
      }
    } finally {
      process.chdir(original);
    }
  });

  it("points root callers to the versioned multi-collection API", async () => {
    const response = await request("/");
    const body = await response.json() as {
      endpoints?: Record<string, string>;
      message?: string;
    };

    assert.equal(response.status, 200);
    assert.match(body.message ?? "", /\/v1\/rag\/collections/);
    assert.equal(body.endpoints?.collections, "/v1/rag/collections");
    assert.equal(body.endpoints?.query, "/v1/rag/collections/:collectionId/query");
    assert.equal(body.endpoints?.retrieve, "/v1/rag/collections/:collectionId/retrieve");
  });

  it("returns a structured invalid JSON response with request context", async () => {
    const response = await request("/v1/rag/collections", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-request-id": "foundation-test-request",
      },
      body: "{",
    });
    const body = await response.json() as {
      code?: string;
      requestId?: string;
    };

    assert.equal(response.status, 400);
    assert.equal(body.code, "INVALID_REQUEST_BODY");
    assert.equal(body.requestId, "foundation-test-request");
  });

  it("oversized JSON body kontrollÃ¼ hata dÃ¶ner", async () => {
    // Generate a payload slightly larger than 1MB
    const largeString = "a".repeat(1024 * 1024 + 10);
    const response = await request("/v1/rag/collections", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-request-id": "oversized-json-test",
      },
      body: JSON.stringify({ data: largeString }),
    });
    const body = await response.json() as {
      code?: string;
      error?: string;
      message?: string;
      requestId?: string;
    };

    assert.equal(response.status, 413); // Payload Too Large
    assert.equal(body.code, "INVALID_REQUEST_BODY");
    assert.equal(body.error, "Payload Too Large");
    assert.equal(body.message, "Request entity too large.");
    assert.equal(body.requestId, "oversized-json-test");
  });

  it("does not expose legacy RAG endpoints", async () => {
    const legacyRequests: Array<[string, string, RequestInit | undefined]> = [
      ["GET", "/rag/query", undefined],
      ["POST", "/rag/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "test" }),
      }],
      ["GET", "/rag/retrieve", undefined],
      ["POST", "/rag/retrieve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "test", k: 1 }),
      }],
    ];

    for (const [method, path, init] of legacyRequests) {
      const response = await request(path, init);

      assert.equal(
        response.status,
        404,
        `${method} ${path} should be route-not-found, not a compatibility endpoint`,
      );
      assert.notEqual(response.status, 405);
    }
  });
  it("GET /ready returns the default summary contract", async () => {
    const response = await request("/ready");
    const body = await response.json() as Record<string, unknown>;

    assert.equal(response.status, 200);
    assert.equal(Array.isArray(body), false);
    assert.equal(body.status === "ok" || body.status === "degraded", true);
    assert.equal(typeof body.ready, "boolean");
    assert.equal(typeof body.systemReadyFor, "string");
    assert.equal(typeof body.queryReady, "boolean");
    assert.equal(typeof body.indexReady, "boolean");
    assert.ok(Array.isArray(body.blockerCodes));
    assert.ok(Array.isArray(body.warningCodes));
    assert.equal(typeof body.retrieveReady, "boolean");
    assert.equal(typeof body.queryEnabled, "boolean");
    assert.deepEqual(body.dependencies, {
      registry: { ok: true },
      chroma: { ok: Boolean((body.dependencies as any)?.chroma?.ok) },
      embedding: { ok: Boolean((body.dependencies as any)?.embedding?.ok) },
      chat: {
        ok: Boolean((body.dependencies as any)?.chat?.ok),
        configured: Boolean((body.dependencies as any)?.chat?.configured),
      },
    });
    assert.deepEqual(body.diagnostics, {
      full: "GET /ready?details=true",
      strictHttpStatus: "GET /ready?strict=true",
      fullStrict: "GET /ready?details=true&strict=true",
    });
    assert.equal(typeof (body.operations as any)?.observedAt, "string");
    assert.equal(typeof (body.operations as any)?.collections?.total, "number");
    assert.equal(typeof (body.operations as any)?.jobs?.active, "number");
    assert.equal(typeof (body.operations as any)?.physicalCollections?.cleanupBacklog, "number");
    assert.ok(Array.isArray(body.operationalAlerts));
    assert.equal("checks" in body, false);
  });

  it("GET /ready?details=true returns the full readiness payload", async () => {
    const response = await request("/ready?details=true");
    const body = await response.json() as Record<string, unknown>;

    assert.equal(response.status, 200);
    assert.ok(Array.isArray(body.checks));
    assert.ok(Array.isArray(body.blockers));
    assert.ok(Array.isArray(body.warnings));
    assert.equal((body.dependencies as any)?.registry?.ok, true);
    assert.equal(typeof (body.operations as any)?.runtime?.rateLimit?.maxRequestsPerMinute, "number");
    assert.equal((body.operations as any)?.runtime?.rateLimit?.windowMs, undefined);
    assert.equal(typeof (body.operations as any)?.runtime?.concurrency?.maxConcurrentIndexJobs, "number");
    assert.equal(typeof (body.operations as any)?.runtime?.timeouts?.readinessMs, "number");
    assert.ok(Array.isArray(body.operationalAlerts));
  });

  it("counts the indexing source in files, not in loaded document parts", async () => {
    const started = await startServer(createHealthyRegistryStub(), {
      ...createHealthyHealthChecks(),
      // Two files, one of them a 21-page PDF: 22 loaded parts.
      checkIndexingSourceHealth: async () => ({
        ok: true,
        latencyMs: 1,
        details: {
          sourcePath: "data",
          fileCount: 2,
          indexedFileCount: 2,
          loadedDocumentCount: 22,
          documentCount: 22,
          unsupportedFiles: [],
        },
      }),
    });

    try {
      const body = await (await fetch(`${started.baseUrl}/ready?details=true`)).json() as any;
      const check = body.checks.find((item: any) => item.code === "INDEXABLE_DOCUMENTS_PRESENT");
      assert.ok(check);
      assert.equal(check.message, "Indexing source contains 2 files with indexable content.");
      assert.equal(check.details.indexedFileCount, 2);
      assert.equal(check.details.documentCount, 22);
    } finally {
      await stopServer(started.server);
    }
  });

  it("GET /ready?strict=true returns 503 and REGISTRY_UNREACHABLE when registry health fails", async () => {
    const failingRegistry = {
      ...createHealthyRegistryStub(),
      listVisibleCollections: async () => {
        throw new Error("registry offline");
      },
    } satisfies CollectionRegistry;
    const started = await startServer(failingRegistry);

    try {
      const response = await fetch(`${started.baseUrl}/ready?strict=true&details=true`);
      const body = await response.json() as { blockerCodes?: string[]; dependencies?: { registry?: { ok?: boolean } } };

      assert.equal(response.status, 503);
      assert.equal(body.dependencies?.registry?.ok, false);
      assert.ok(body.blockerCodes?.includes("REGISTRY_UNREACHABLE"));
    } finally {
      await stopServer(started.server);
    }
  });

  it("checks the default embedding and the chat LLM with cheap checks only (no embedding, no generation)", async () => {
    const calls: Array<{ kind: "embed" | "chat"; value: string }> = [];
    const runtimeConfig = withChat({ ...config });
    const started = await startServer(createHealthyRegistryStub(), {
      ...createHealthyHealthChecks(),
      checkEmbeddingTarget: async (_receivedConfig: ResolvedConfig, target: EmbeddingTarget) => {
        calls.push({ kind: "embed", value: `${target.provider}/${target.model}` });
        return builtinStatus(target, true);
      },
      checkChatProvider: async (receivedConfig: ResolvedConfig) => {
        calls.push({ kind: "chat", value: receivedConfig.chat.model });
        return chatProviderStatus(receivedConfig, true);
      },
    }, runtimeConfig);

    try {
      const response = await fetch(`${started.baseUrl}/ready?details=true`);
      const body = await response.json() as any;
      assert.equal(response.status, 200);
      assert.deepEqual(calls, [
        { kind: "embed", value: `${config.embedding.provider}/${config.embedding.model}` },
        { kind: "chat", value: "test-chat" },
      ]);
      assert.equal(body.ready, true);
      assert.equal(body.systemReadyFor, "query-and-index");
      assert.ok(body.checks.some((check: any) => check.code === "CHAT_MODEL_AVAILABLE"));
      assert.ok(body.checks.some((check: any) => check.code === "EMBEDDING_MODEL_READY"));
      assert.equal(body.chatModel, "test-chat");
      assert.equal(body.embeddingProvider, config.embedding.provider);
    } finally {
      await stopServer(started.server);
    }
  });

  it("is ready without a chat LLM (retrieve-only) and reports /query as disabled", async () => {
    const runtimeConfig = { ...config, chat: { ...config.chat, enabled: false, baseUrl: "", model: "" } };
    const started = await startServer(createHealthyRegistryStub(), createHealthyHealthChecks(), runtimeConfig);

    try {
      const body = await (await fetch(`${started.baseUrl}/ready?details=true`)).json() as any;
      assert.equal(body.ready, true);
      assert.equal(body.status, "ok");
      assert.equal(body.systemReadyFor, "retrieve-and-index");
      assert.equal(body.retrieveReady, true);
      assert.equal(body.queryEnabled, false);
      assert.equal(body.queryReady, false);
      assert.equal(body.chatModel, null);
      assert.equal(body.capabilities.query.enabled, false);
      assert.equal(body.capabilities.retrieve.ready, true);
      assert.ok(!body.blockerCodes.includes("CHAT_NOT_CONFIGURED"));
      assert.ok(body.checks.some((check: any) => check.code === "CHAT_NOT_CONFIGURED" && check.status === "skip"));
    } finally {
      await stopServer(started.server);
    }
  });

  it("blocks only /query when the configured chat LLM is unreachable or unverifiable", async () => {
    const runtimeConfig = withChat(config);
    const unreachable = await startServer(createHealthyRegistryStub(), {
      ...createHealthyHealthChecks(),
      checkChatProvider: async (receivedConfig: ResolvedConfig) => chatProviderStatus(receivedConfig, false, { error: "connect ECONNREFUSED" }),
    }, runtimeConfig);

    try {
      const body = await (await fetch(`${unreachable.baseUrl}/ready?details=true`)).json() as any;
      assert.equal(body.ready, false);
      assert.equal(body.retrieveReady, true);
      assert.equal(body.queryReady, false);
      assert.equal(body.systemReadyFor, "retrieve-and-index");
      assert.ok(body.blockerCodes.includes("CHAT_PROVIDER_UNREACHABLE"));
      assert.ok(!JSON.stringify(body).includes("secret"));
    } finally {
      await stopServer(unreachable.server);
    }

    const unverified = await startServer(createHealthyRegistryStub(), {
      ...createHealthyHealthChecks(),
      checkChatProvider: async (receivedConfig: ResolvedConfig) => chatProviderStatus(receivedConfig, true, { modelListed: "unknown" }),
    }, runtimeConfig);

    try {
      const body = await (await fetch(`${unverified.baseUrl}/ready?details=true`)).json() as any;
      assert.equal(body.ready, true);
      assert.ok(body.warningCodes.includes("CHAT_MODEL_UNVERIFIED"));
    } finally {
      await stopServer(unverified.server);
    }
  });

  it("stays ready while the built-in model is not downloaded yet (it downloads on first indexing)", async () => {
    const started = await startServer(createHealthyRegistryStub(), {
      ...createHealthyHealthChecks(),
      checkEmbeddingTarget: async (_receivedConfig: ResolvedConfig, target: EmbeddingTarget) => builtinStatus(target, false),
    });

    try {
      const body = await (await fetch(`${started.baseUrl}/ready?details=true`)).json() as any;
      assert.equal(body.ready, true);
      assert.ok(body.warningCodes.includes("EMBEDDING_MODEL_NOT_DOWNLOADED"));
      assert.ok(!body.blockerCodes.includes("EMBEDDING_MODEL_NOT_DOWNLOADED"));
    } finally {
      await stopServer(started.server);
    }
  });

  it("blocks only new indexing when the default openai-compatible embedding service is unreachable", async () => {
    // Existing collections keep their own embedding (checked by the collection /ready), so retrieval stays up.
    const unreachableEmbedding = {
      ...createHealthyHealthChecks(),
      checkEmbeddingTarget: async (_receivedConfig: ResolvedConfig, target: EmbeddingTarget) => ({
        provider: "openai-compatible" as const,
        model: target.model,
        configured: true,
        supported: true,
        reachable: false,
        authOk: false,
        modelListed: "unknown" as const,
        ok: false,
        latencyMs: 1,
        error: "connect ECONNREFUSED",
      }),
    };

    const retrieveOnly = await startServer(createHealthyRegistryStub(), unreachableEmbedding, {
      ...config,
      chat: { ...config.chat, enabled: false, baseUrl: "", model: "" },
    });
    try {
      const body = await (await fetch(`${retrieveOnly.baseUrl}/ready?details=true`)).json() as any;
      assert.equal(body.ready, false);
      assert.equal(body.retrieveReady, true);
      assert.equal(body.indexReady, false);
      assert.equal(body.systemReadyFor, "retrieve");
      assert.ok(body.blockerCodes.includes("EMBEDDING_PROVIDER_UNREACHABLE"));
      const blocker = body.blockers.find((issue: any) => issue.code === "EMBEDDING_PROVIDER_UNREACHABLE");
      assert.deepEqual(blocker.capabilities, ["index"]);
    } finally {
      await stopServer(retrieveOnly.server);
    }

    const withChatLlm = await startServer(createHealthyRegistryStub(), unreachableEmbedding, withChat(config));
    try {
      const body = await (await fetch(`${withChatLlm.baseUrl}/ready?details=true`)).json() as any;
      assert.equal(body.queryReady, true);
      assert.equal(body.indexReady, false);
      assert.equal(body.systemReadyFor, "query");
    } finally {
      await stopServer(withChatLlm.server);
    }
  });
});
