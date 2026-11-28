import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { MAX_FILES_PER_UPLOAD } from "../src/documents/collectionFiles.js";
import { capabilitiesForRole, createAdminAuthService } from "../src/http/adminAuth.js";
import { openTestAdminAuth } from "./helpers/testAdminAuth.js";
import { seedAdminUsers, TEST_PASSWORD } from "./helpers/authSession.js";
import { SUPPORTED_EXTENSIONS } from "../src/ingestion/pipeline.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";

const stubJobRunner = { start: () => {}, abort: () => false, drain: async () => {}, shutdown: async () => {} } as unknown as IndexJobRunner;
const packageVersion = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

/** The users of the sign-in tests (tenant-a), added to the registry as in the admin panel. */
const USERS = [
  { username: "viewer", role: "viewer" as const, tenantId: "tenant-a" },
  { username: "operator", role: "operator" as const, tenantId: "tenant-a" },
  { username: "admin", role: "admin" as const, tenantId: "tenant-a" },
];

describe("server facts for API clients", () => {
  let server: Server | undefined;
  let registry: SqliteRegistry | undefined;
  let baseUrl = "";

  afterEach(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    registry?.close?.();
    registry = undefined;
  });

  /** signIn: real sign-in with USERS; otherwise every request is an admin (openTestAdminAuth). */
  async function start(options: { signIn?: boolean; overrides?: Partial<ResolvedConfig> } = {}) {
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    if (options.signIn) await seedAdminUsers(registry, USERS);
    const runtimeConfig: ResolvedConfig = {
      ...config,
      ...(options.overrides ?? {}),
    };
    const adminAuth = options.signIn ? createAdminAuthService({ users: registry }) : openTestAdminAuth();
    const app = createApp({ runtimeConfig, registry, jobRunner: stubJobRunner, adminAuth });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return runtimeConfig;
  }

  async function login(username: string): Promise<{ cookie: string; body: any }> {
    const response = await fetch(`${baseUrl}/v1/admin/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: TEST_PASSWORD }),
    });
    assert.equal(response.status, 200);
    const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
    return { cookie, body: await response.json() };
  }

  it("returns the version from package.json on / and /health", async () => {
    await start();
    const health = await (await fetch(`${baseUrl}/health`)).json() as any;
    assert.equal(health.version, packageVersion);
    const root = await (await fetch(`${baseUrl}/`)).json() as any;
    assert.equal(root.version, packageVersion);
  });

  it("GET /v1/admin/server-info returns limits, allowed values and presets", async () => {
    const runtimeConfig = await start();
    const response = await fetch(`${baseUrl}/v1/admin/server-info`);
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.equal(body.version, packageVersion);
    assert.deepEqual(body.uploads, {
      extensions: [...SUPPORTED_EXTENSIONS],
      maxFileSizeBytes: runtimeConfig.uploadMaxFileSizeBytes,
      maxFilesPerRequest: MAX_FILES_PER_UPLOAD,
    });
    assert.deepEqual(body.jobStatuses, ["queued", "running", "succeeded", "failed", "cancelled"]);
    assert.deepEqual(body.embeddingProviders, ["builtin", "openai-compatible"]);
    assert.deepEqual(body.distanceMetrics, ["l2", "cosine", "ip"]);
    // Request limits come from the server, so clients never keep their own copy.
    // Server-wide settings: value, where it comes from and the env variable that changes it (read-only here).
    const sources = runtimeConfig.settingSources;
    assert.deepEqual(body.limits.queueTimeoutMs, { value: runtimeConfig.queueTimeoutMs, source: sources.queueTimeoutMs, env: "RAG_QUEUE_TIMEOUT_MS" });
    assert.deepEqual(body.limits.maxConcurrentIndexJobs, { value: runtimeConfig.maxConcurrentIndexJobs, source: sources.maxConcurrentIndexJobs, env: "RAG_MAX_CONCURRENT_INDEX_JOBS" });
    assert.deepEqual(body.limits.builtinThreads, { value: runtimeConfig.embedding.builtinThreads, source: sources.builtinThreads, env: "RAG_EMBEDDING_BUILTIN_THREADS" });
    assert.deepEqual(body.limits.rateLimitPerMinute, { value: runtimeConfig.rateLimitEnabled ? runtimeConfig.rateLimitMaxRequestsPerWindow : 0, source: sources.rateLimitPerMinute, env: "RAG_RATE_LIMIT_PER_MINUTE" });
    // No server embedding or chat service: each service added in the panel has its own maxParallelRequests.
    assert.equal(body.limits.serverEmbeddingMaxParallelRequests, undefined);
    assert.equal(body.limits.serverChatMaxParallelRequests, undefined);
    assert.equal(body.limits.maxConcurrentIndexJobs.value, 2, "default: two index jobs at once");
    // The limit of answer generation, stated by the server (the LLM runs outside RAGStation).
    assert.match(body.limits.generation.note, /LLM server/);
    assert.match(body.limits.generation.note, /maxParallelRequests/);
    const ollama = body.servicePresets.find((preset: any) => preset.id === "ollama");
    assert.deepEqual(ollama.kinds, ["embedding", "chat"]);
    assert.equal(ollama.apiKeyRequired, false);
    assert.match(ollama.baseUrl, /\/v1$/);
    const openrouter = body.servicePresets.find((preset: any) => preset.id === "openrouter");
    assert.deepEqual(openrouter.kinds, ["chat"]);
  });

  it("reports the configured upload size limit and complete service presets", async () => {
    await start({ overrides: { uploadMaxFileSizeBytes: 5 * 1024 * 1024 } });
    const body = await (await fetch(`${baseUrl}/v1/admin/server-info`)).json() as any;
    assert.equal(body.uploads.maxFileSizeBytes, 5 * 1024 * 1024);
    assert.deepEqual(body.servicePresets.map((preset: any) => preset.id), ["ollama", "lmstudio", "openai", "openrouter"]);
    for (const preset of body.servicePresets) {
      assert.equal(typeof preset.label, "string");
      assert.equal(typeof preset.name, "string");
      assert.match(preset.baseUrl, /^https?:\/\//);
      assert.equal(typeof preset.apiKeyRequired, "boolean");
      assert.ok(preset.kinds.length > 0 && preset.kinds.every((kind: string) => kind === "embedding" || kind === "chat"));
    }
  });

  it("returns the role's capabilities with login and session", async () => {
    await start({ signIn: true });

    const viewer = await login("viewer");
    assert.deepEqual(viewer.body.capabilities, ["read"]);
    const viewerSession = await (await fetch(`${baseUrl}/v1/admin/auth/session`, { headers: { cookie: viewer.cookie } })).json() as any;
    assert.deepEqual(viewerSession.capabilities, ["read"]);
    // A viewer may read the server facts and the audit operations.
    assert.equal((await fetch(`${baseUrl}/v1/admin/server-info`, { headers: { cookie: viewer.cookie } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/v1/admin/audit-log/operations`, { headers: { cookie: viewer.cookie } })).status, 200);

    const operator = await login("operator");
    assert.deepEqual(operator.body.capabilities, [
      "read", "createCollection", "validateCollection", "updateCollection", "reindexCollection", "cancelJob", "manageDocuments",
    ]);

    const admin = await login("admin");
    assert.deepEqual(admin.body.capabilities, capabilitiesForRole("admin"));
    assert.ok(admin.body.capabilities.includes("manageUsers") && admin.body.capabilities.includes("manageSettings"));

    // Without a session both new routes are protected like the rest of the admin API.
    assert.equal((await fetch(`${baseUrl}/v1/admin/server-info`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/v1/admin/audit-log/operations`)).status, 401);
  });

  it("audit operations are empty for a new log and follow the session's tenant when auth is on", async () => {
    await start({ signIn: true });
    const admin = await login("admin");
    const empty = await (await fetch(`${baseUrl}/v1/admin/audit-log/operations`, { headers: { cookie: admin.cookie } })).json() as any;
    // Signing in may itself be logged; nothing from another tenant may appear.
    assert.ok(Array.isArray(empty.operations));
    await registry!.appendOperationalLog!({ tenantId: "tenant-b", operation: "chat_service_create", status: "succeeded" });
    await registry!.appendOperationalLog!({ tenantId: "tenant-a", operation: "document_upload", status: "succeeded" });
    // A tenant header cannot widen a signed-in session to another tenant.
    const body = await (await fetch(`${baseUrl}/v1/admin/audit-log/operations`, { headers: { cookie: admin.cookie, "x-tenant-id": "tenant-b" } })).json() as any;
    assert.ok(body.operations.includes("document_upload"));
    assert.ok(!body.operations.includes("chat_service_create"));
  });

  it("audit operations are an empty list for an empty log", async () => {
    await start();
    const body = await (await fetch(`${baseUrl}/v1/admin/audit-log/operations`, { headers: { "x-tenant-id": "nobody" } })).json() as any;
    assert.deepEqual(body.operations, []);
  });

  it("GET /v1/admin/audit-log/operations lists the tenant's distinct operations, sorted", async () => {
    await start();
    for (const event of [
      { tenantId: "tenant-a", operation: "reindex" },
      { tenantId: "tenant-a", operation: "document_upload" },
      { tenantId: "tenant-a", operation: "reindex" },
      { tenantId: "tenant-b", operation: "chat_service_create" },
    ]) {
      await registry!.appendOperationalLog!({ ...event, status: "succeeded" });
    }

    const tenantA = await (await fetch(`${baseUrl}/v1/admin/audit-log/operations`, { headers: { "x-tenant-id": "tenant-a" } })).json() as any;
    assert.ok(tenantA.operations.includes("reindex"));
    assert.ok(tenantA.operations.includes("document_upload"));
    assert.ok(!tenantA.operations.includes("chat_service_create"), "another tenant's operations stay hidden");
    assert.equal(new Set(tenantA.operations).size, tenantA.operations.length, "no duplicates");
    assert.deepEqual(tenantA.operations, [...tenantA.operations].sort());

    const tenantB = await (await fetch(`${baseUrl}/v1/admin/audit-log/operations`, { headers: { "x-tenant-id": "tenant-b" } })).json() as any;
    assert.ok(tenantB.operations.includes("chat_service_create"));
    assert.ok(!tenantB.operations.includes("document_upload"));
  });
});
