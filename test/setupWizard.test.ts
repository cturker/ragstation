import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { Request } from "express";
import { hashPassword } from "../src/admin/passwordHash.js";
import { createApp } from "../src/app.js";
import {
  getSetupWizardState,
  installedVectorStores,
  resolveCollectionDefaults,
} from "../src/collections/defaults.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import { SETUP_WIZARD_STATE_KEY, type RequestContext } from "../src/collections/types.js";
import { config, type ResolvedConfig } from "../src/config.js";
import type { EmbeddingModelCatalog, EmbeddingTarget, EmbeddingTargetStatus } from "../src/embeddings/index.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { createAdminAuthService } from "../src/http/adminAuth.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";
import { getHttpOperationTarget } from "../src/observability/logger.js";
import { SAMPLE_COLLECTION_NAME } from "../src/samples/sampleCollection.js";
import { shouldCreateSampleAtStartup, startServer } from "../src/server.js";
import type { VectorStore, VectorStoreResolver } from "../src/vectorstores/types.js";
import { loginAs, seedAdminUsers } from "./helpers/authSession.js";

const SETUP_CODE = "ABCD-EFGH-JKMN-PQRS-TUVW";
const context: RequestContext = { tenantId: "default", userId: "owner", requestId: "req-wizard" };
const silentLog = { log: () => {}, error: () => {} };

function recordingRunner(started: string[]): IndexJobRunner {
  return {
    start: (jobId: string) => { started.push(jobId); },
    abort: () => false,
    drain: async () => {},
    shutdown: async () => {},
  } as unknown as IndexJobRunner;
}

/** Every embedding works (free checks only; nothing is downloaded or embedded in these tests). */
const availableEmbedding = async (_config: ResolvedConfig, target: EmbeddingTarget): Promise<EmbeddingTargetStatus> => ({
  provider: target.provider,
  model: target.model,
  configured: true,
  supported: true,
  reachable: true,
  authOk: true,
  modelListed: true,
  ok: true,
  latencyMs: 0,
});

/** Every embedding service lists two models. */
const listModels = async (
  _config: ResolvedConfig,
  options: { services?: Array<{ connection: { serviceId: string }; name: string }> } = {},
): Promise<EmbeddingModelCatalog> => ({
  default: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL },
  providers: { builtin: { models: [DEFAULT_BUILTIN_EMBEDDING_MODEL], addedModels: [], cacheDir: "models" } },
  embeddingServices: (options.services ?? []).map((service) => ({
    id: service.connection.serviceId,
    name: service.name,
    reachable: true,
    authOk: true,
    models: ["bge-m3", "nomic-embed-text"],
  })),
});

/** Two installed stores; pgvector does not answer. */
function twoStores(): VectorStoreResolver {
  const store = (id: "chroma" | "pgvector", ping: VectorStore["ping"]) => ({ id, kind: id, ping }) as unknown as VectorStore;
  const stores = [
    store("chroma", async () => ({ latencyMs: 3, version: "1.5.9" })),
    store("pgvector", async () => { throw new Error("connection refused"); }),
  ];
  return {
    list: () => stores,
    get: (id: string) => {
      const found = stores.find((entry) => entry.id === id);
      if (!found) throw new Error(`not installed: ${id}`);
      return found;
    },
  };
}

describe("defaults for new collections and the setup wizard state in the registry", () => {
  it("is pending only for the first admin created through setup, stored in the same step", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    try {
      assert.equal(await registry.getServerState(SETUP_WIZARD_STATE_KEY), null);
      const passwordHash = await hashPassword("owner-password-1", { cost: 1024 });
      assert.ok(await registry.createFirstAdminUser({ username: "owner", passwordHash, tenantId: "default" }));
      assert.equal((await registry.getServerState(SETUP_WIZARD_STATE_KEY))?.value, "pending");
      assert.equal(await getSetupWizardState(registry), "pending");
      // A second setup creates nobody and changes nothing.
      assert.equal(await registry.createFirstAdminUser({ username: "other", passwordHash, tenantId: "default" }), null);

      // From "pending" to "done" once: the second attempt finds no "pending" any more.
      assert.equal(await registry.setServerState(SETUP_WIZARD_STATE_KEY, "done", "owner", "pending"), true);
      assert.equal(await registry.setServerState(SETUP_WIZARD_STATE_KEY, "done", "someone", "pending"), false);
      const entry = await registry.getServerState(SETUP_WIZARD_STATE_KEY);
      assert.deepEqual([entry?.value, entry?.updatedBy], ["done", "owner"]);
      assert.equal(await getSetupWizardState(registry), "done");
    } finally {
      registry.close?.();
    }
  });

  it("starts no wizard for admins added any other way (seeded users, registries of older releases)", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    try {
      await seedAdminUsers(registry, [{ username: "admin", role: "admin" }]);
      assert.equal(await registry.getServerState(SETUP_WIZARD_STATE_KEY), null);
      assert.equal(await getSetupWizardState(registry), null);
    } finally {
      registry.close?.();
    }
  });

  it("stores the defaults per tenant, else falls back to the built-in model and the first installed store", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    try {
      const chromaOnly = installedVectorStores();
      assert.deepEqual(chromaOnly, [{ id: "chroma", kind: "chroma", label: "Chroma" }]);
      assert.deepEqual(await resolveCollectionDefaults(registry, context, chromaOnly), {
        vectorStoreId: "chroma",
        embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL, serviceId: null },
        source: "fallback",
        updatedBy: null,
        updatedAt: null,
      });

      // The service id only goes with openai-compatible.
      const saved = await registry.setCollectionDefaults(context, {
        vectorStoreId: "pgvector",
        embeddingProvider: "builtin",
        embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
        embeddingServiceId: "svc-ignored",
      });
      assert.deepEqual([saved.vectorStoreId, saved.embeddingServiceId, saved.updatedBy], ["pgvector", null, "owner"]);

      // A store that is not installed (any more) gives way to the first installed one; installed, it is kept.
      assert.equal((await resolveCollectionDefaults(registry, context, chromaOnly)).vectorStoreId, "chroma");
      const both = installedVectorStores(twoStores());
      assert.deepEqual(both.map((store) => [store.id, store.label]), [["chroma", "Chroma"], ["pgvector", "pgvector (PostgreSQL)"]]);
      const resolved = await resolveCollectionDefaults(registry, context, both);
      assert.deepEqual([resolved.vectorStoreId, resolved.source], ["pgvector", "stored"]);

      // Other tenants keep the fallbacks.
      const other = await resolveCollectionDefaults(registry, { ...context, tenantId: "tenant-b" }, both);
      assert.deepEqual([other.vectorStoreId, other.source], ["chroma", "fallback"]);
    } finally {
      registry.close?.();
    }
  });
});

describe("startup and the setup wizard", () => {
  it("creates the sample at startup only for installs without a pending first admin or wizard", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    try {
      const setup = (required: boolean) => ({ isRequired: async () => required });
      // A new install: the first admin and then the wizard come first (the wizard creates the sample).
      assert.equal(await shouldCreateSampleAtStartup(registry, setup(true)), false);
      const passwordHash = await hashPassword("owner-password-1", { cost: 1024 });
      await registry.createFirstAdminUser({ username: "owner", passwordHash, tenantId: "default" });
      assert.equal(await shouldCreateSampleAtStartup(registry, setup(false)), false, "pending wizard");
      await registry.setServerState(SETUP_WIZARD_STATE_KEY, "done", "owner", "pending");
      assert.equal(await shouldCreateSampleAtStartup(registry, setup(false)), false, "the wizard decided");

      // An install from before the wizard (an admin, no wizard state) keeps the old first start.
      const older = createSqliteCollectionRegistry({ dbPath: ":memory:" });
      await seedAdminUsers(older, [{ username: "admin", role: "admin" }]);
      assert.equal(await shouldCreateSampleAtStartup(older, setup(false)), true);
      older.close?.();
    } finally {
      registry.close?.();
    }
  });

  it("does not start the sample collection while the first admin is still to be created", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const calls: unknown[] = [];
    const started = await startServer({
      registry,
      jobRunner: recordingRunner([]),
      runtimeConfig: { ...config, port: 0 },
      log: silentLog,
      logEvent: () => {},
      startupMaintenance: async () => {},
      startupSampleCollection: async (input) => { calls.push(input); },
      staleJobCheckIntervalMs: 0,
    });
    try {
      await started.startupMaintenancePromise;
      assert.equal(calls.length, 0);
    } finally {
      started.stopBackgroundChecks();
      started.server.closeAllConnections?.();
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
      registry.close?.();
    }
  });
});

describe("setup wizard and collection defaults over HTTP", () => {
  let server: Server | undefined;
  let registry: SqliteRegistry | undefined;
  let projectRoot: string | undefined;
  let baseUrl = "";
  let started: string[] = [];

  afterEach(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    registry?.close?.();
    registry = undefined;
    if (projectRoot) await rm(projectRoot, { recursive: true, force: true });
    projectRoot = undefined;
  });

  async function start(options: { vectorStores?: VectorStoreResolver } = {}) {
    projectRoot = await mkdtemp(path.join(os.tmpdir(), "rag-wizard-"));
    await mkdir(path.join(projectRoot, "data", "sample"), { recursive: true });
    await writeFile(path.join(projectRoot, "data", "sample", "doc.md"), "# Sample\nHello.");
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    started = [];
    const runtimeConfig: ResolvedConfig = {
      ...config,
      requireAccessKey: false,
      projectRoot,
      uploadsDir: path.join(projectRoot, "data", "collections"),
      sampleCollectionEnabled: true,
      embedding: { ...config.embedding },
    };
    const app = createApp({
      runtimeConfig,
      registry,
      adminAuth: createAdminAuthService({ users: registry, setupCode: SETUP_CODE }),
      jobRunner: recordingRunner(started),
      logEvent: () => {},
      vectorStores: options.vectorStores,
      healthChecks: {
        checkEmbeddingTarget: availableEmbedding,
        listEmbeddingModels: listModels,
        checkChromaHealth: async () => ({ ok: true, latencyMs: 2 }),
      },
    });
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return registry;
  }

  async function call(method: string, urlPath: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text.startsWith("{") ? JSON.parse(text) : text };
  }

  async function mutate(cookie: string, method: string, urlPath: string, body?: unknown) {
    const token = (await call("POST", "/v1/admin/auth/action-token", { method, path: urlPath }, { cookie })).body.actionToken;
    return call(method, urlPath, body, { cookie, "x-admin-action-token": token ?? "" });
  }

  /** The first admin, through the setup page; returns its session cookie. */
  async function setupFirstAdmin(): Promise<string> {
    const done = await call("POST", "/v1/admin/setup", { setupCode: SETUP_CODE, username: "owner", password: "owner-password-1" });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    return (done.headers.get("set-cookie") ?? "").split(";")[0];
  }

  it("asks once after the first admin, saves the choice and creates the sample collection with it", async () => {
    const reg = await start();
    assert.deepEqual((await call("GET", "/v1/admin/setup")).body, { required: true });
    const owner = await setupFirstAdmin();
    // The setup page's answer keeps its shape; the wizard has its own route.
    assert.deepEqual((await call("GET", "/v1/admin/setup")).body, { required: false });
    const service = await reg.createEmbeddingService(context, { displayName: "Ollama", baseUrl: "http://ollama:11434/v1" });

    const wizard = await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner });
    assert.equal(wizard.status, 200, JSON.stringify(wizard.body));
    assert.equal(wizard.body.required, true);
    assert.deepEqual(wizard.body.vectorStores, [{ id: "chroma", kind: "chroma", label: "Chroma", reachable: true, latencyMs: 2 }]);
    const builtin = wizard.body.embeddingModels.find((model: any) => model.provider === "builtin");
    assert.equal(builtin.model, DEFAULT_BUILTIN_EMBEDDING_MODEL);
    assert.equal(typeof builtin.downloaded, "boolean");
    assert.ok(builtin.approxDownloadMb > 0);
    assert.ok(wizard.body.embeddingModels.some((model: any) => model.serviceId === service.id && model.model === "bge-m3"));
    assert.deepEqual(wizard.body.embeddingServices.map((entry: any) => [entry.id, entry.reachable, entry.modelCount]), [[service.id, true, 2]]);
    assert.equal(wizard.body.defaults.source, "fallback");
    assert.deepEqual(wizard.body.sample, { name: SAMPLE_COLLECTION_NAME, willCreate: true });

    const notInstalled = await mutate(owner, "POST", "/v1/admin/setup-wizard", {
      vectorStoreId: "qdrant",
      embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL },
    });
    assert.equal(notInstalled.status, 422);
    assert.equal(notInstalled.body.code, "VECTOR_STORE_NOT_INSTALLED");
    assert.deepEqual(notInstalled.body.details.installed, ["chroma"]);
    const unknownField = await mutate(owner, "POST", "/v1/admin/setup-wizard", {
      vectorStoreId: "chroma",
      embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL },
      sourcePath: "/etc",
    });
    assert.equal(unknownField.status, 400);
    assert.equal((await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner })).body.required, true, "still pending");

    const done = await mutate(owner, "POST", "/v1/admin/setup-wizard", {
      vectorStoreId: "chroma",
      embedding: { provider: "openai-compatible", model: "bge-m3", serviceId: service.id },
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.required, false);
    assert.deepEqual(done.body.defaults.embedding, { provider: "openai-compatible", model: "bge-m3", serviceId: service.id });
    assert.deepEqual([done.body.defaults.vectorStoreId, done.body.defaults.source, done.body.defaults.updatedBy], ["chroma", "stored", "owner"]);
    assert.equal(done.body.sample.status, "created-and-indexing");

    // The sample collection uses the chosen embedding, and its first index job was started.
    const collections = await reg.listVisibleCollections(context);
    assert.equal(collections.length, 1);
    assert.equal(collections[0].displayName, SAMPLE_COLLECTION_NAME);
    assert.deepEqual(
      [collections[0].embeddingProvider, collections[0].embeddingModel, collections[0].embeddingServiceId],
      ["openai-compatible", "bge-m3", service.id],
    );
    assert.deepEqual(started, [done.body.sample.jobId]);

    // Once: the wizard is no longer required and cannot run again.
    assert.equal((await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner })).body.required, false);
    const again = await mutate(owner, "POST", "/v1/admin/setup-wizard", {
      vectorStoreId: "chroma",
      embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL },
    });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "SETUP_DONE");
    assert.equal(getHttpOperationTarget({ method: "POST", path: "/v1/admin/setup-wizard" } as Request)?.operation, "setup_wizard_complete");
  });

  it("lets everyone signed in read the wizard and the defaults, and only admins with an action token change them", async () => {
    const reg = await start();
    const owner = await setupFirstAdmin();
    await seedAdminUsers(reg, [{ username: "viewer", role: "viewer" }, { username: "ops", role: "operator" }]);
    const viewer = await loginAs(baseUrl, "viewer");
    const ops = await loginAs(baseUrl, "ops");

    assert.equal((await call("GET", "/v1/admin/setup-wizard")).status, 401);
    assert.equal((await call("GET", "/v1/admin/collection-defaults")).status, 401);
    assert.equal((await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: viewer })).status, 200);
    const defaults = await call("GET", "/v1/admin/collection-defaults", undefined, { cookie: viewer });
    assert.equal(defaults.status, 200);
    assert.deepEqual(defaults.body.vectorStores, [{ id: "chroma", kind: "chroma", label: "Chroma" }]);

    for (const [method, urlPath] of [["POST", "/v1/admin/setup-wizard"], ["PUT", "/v1/admin/collection-defaults"]]) {
      for (const cookie of [viewer, ops]) {
        const token = await call("POST", "/v1/admin/auth/action-token", { method, path: urlPath }, { cookie });
        assert.equal(token.status, 403, `${method} ${urlPath}: manageSettings only`);
      }
      const body = { vectorStoreId: "chroma", embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL } };
      const noToken = await call(method, urlPath, body, { cookie: owner });
      assert.equal(noToken.status, 403, `${method} ${urlPath}: action token required`);
    }
    assert.equal((await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner })).body.required, true);
  });

  it("gives new collections the defaults, keeps the default service from being deleted and lets Settings change them", async () => {
    const reg = await start();
    const owner = await setupFirstAdmin();
    const service = await reg.createEmbeddingService(context, { displayName: "Ollama", baseUrl: "http://ollama:11434/v1" });

    const before = await mutate(owner, "POST", "/v1/admin/collections", { displayName: "Before" });
    assert.equal(before.status, 201, JSON.stringify(before.body));
    assert.equal((await reg.getVisibleCollection(context, before.body.collection.id))?.embeddingProvider, "builtin");

    // No service named: the tenant's only one, as on a collection create. No sample: collections exist anyway.
    const done = await mutate(owner, "POST", "/v1/admin/setup-wizard", {
      vectorStoreId: "chroma",
      embedding: { provider: "openai-compatible", model: "bge-m3" },
      createSample: false,
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.defaults.embedding.serviceId, service.id);
    assert.deepEqual(done.body.sample, { status: "declined" });

    const deleteDefault = await mutate(owner, "DELETE", `/v1/admin/embedding-services/${service.id}`);
    assert.equal(deleteDefault.status, 409);
    assert.equal(deleteDefault.body.code, "EMBEDDING_SERVICE_IN_USE");
    assert.equal(deleteDefault.body.details.collectionDefaults.embeddingServiceId, service.id);

    const configDefaults = await call("GET", "/v1/admin/config/defaults", undefined, { cookie: owner });
    assert.equal(configDefaults.body.collectionDefaults.vectorStoreId, "chroma");
    assert.deepEqual(configDefaults.body.modelDefaults, { embeddingProvider: "openai-compatible", embeddingModel: "bge-m3", embeddingServiceId: service.id });
    const models = await call("GET", "/v1/admin/models", undefined, { cookie: owner });
    assert.deepEqual(models.body.default, { provider: "openai-compatible", model: "bge-m3", serviceId: service.id });
    assert.equal(models.body.defaultEmbeddingServiceId, service.id);

    const after = await mutate(owner, "POST", "/v1/admin/collections", { displayName: "After" });
    assert.equal(after.status, 201, JSON.stringify(after.body));
    const afterCollection = await reg.getVisibleCollection(context, after.body.collection.id);
    assert.deepEqual(
      [afterCollection?.embeddingProvider, afterCollection?.embeddingModel, afterCollection?.embeddingServiceId],
      ["openai-compatible", "bge-m3", service.id],
    );
    // Picking another provider is still possible: the built-in one comes with its default model.
    const builtin = await mutate(owner, "POST", "/v1/admin/collections", { displayName: "Builtin", embeddingProvider: "builtin" });
    assert.equal(builtin.status, 201, JSON.stringify(builtin.body));
    const builtinCollection = await reg.getVisibleCollection(context, builtin.body.collection.id);
    assert.deepEqual([builtinCollection?.embeddingProvider, builtinCollection?.embeddingModel], ["builtin", DEFAULT_BUILTIN_EMBEDDING_MODEL]);

    // Settings: checked like the wizard.
    const notInstalled = await mutate(owner, "PUT", "/v1/admin/collection-defaults", {
      vectorStoreId: "milvus",
      embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL },
    });
    assert.equal(notInstalled.status, 422);
    assert.equal(notInstalled.body.code, "VECTOR_STORE_NOT_INSTALLED");
    const serviceWithBuiltin = await mutate(owner, "PUT", "/v1/admin/collection-defaults", {
      vectorStoreId: "chroma",
      embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL, serviceId: service.id },
    });
    assert.equal(serviceWithBuiltin.status, 400);
    const missingService = await mutate(owner, "PUT", "/v1/admin/collection-defaults", {
      vectorStoreId: "chroma",
      embedding: { provider: "openai-compatible", model: "bge-m3", serviceId: "no-such-service" },
    });
    assert.equal(missingService.status, 404);
    assert.equal(missingService.body.code, "EMBEDDING_SERVICE_NOT_FOUND");

    const changed = await mutate(owner, "PUT", "/v1/admin/collection-defaults", {
      vectorStoreId: "chroma",
      embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL },
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.deepEqual(changed.body.defaults.embedding, { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL, serviceId: null });
    assert.equal(changed.body.defaults.source, "stored");
    const back = await mutate(owner, "POST", "/v1/admin/collections", { displayName: "Back" });
    assert.equal((await reg.getVisibleCollection(context, back.body.collection.id))?.embeddingProvider, "builtin");
    assert.equal(getHttpOperationTarget({ method: "PUT", path: "/v1/admin/collection-defaults" } as Request)?.operation, "collection_defaults_update");
  });

  it("lists the installed vector stores with their reachability and saves another one as the default", async () => {
    await start({ vectorStores: twoStores() });
    const owner = await setupFirstAdmin();

    const wizard = await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner });
    // Chroma goes through the injectable health check (as in GET /ready); the other stores are pinged.
    assert.deepEqual(wizard.body.vectorStores[0], { id: "chroma", kind: "chroma", label: "Chroma", reachable: true, latencyMs: 2 });
    assert.deepEqual(
      [wizard.body.vectorStores[1].id, wizard.body.vectorStores[1].reachable, wizard.body.vectorStores[1].error],
      ["pgvector", false, "connection refused"],
    );
    assert.equal(wizard.body.defaults.vectorStoreId, "chroma", "the first installed store until one is chosen");

    const done = await mutate(owner, "POST", "/v1/admin/setup-wizard", {
      vectorStoreId: "pgvector",
      embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL },
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.defaults.vectorStoreId, "pgvector");
    assert.equal(done.body.sample.status, "created-and-indexing");
    const defaults = await call("GET", "/v1/admin/collection-defaults", undefined, { cookie: owner });
    assert.deepEqual(defaults.body.vectorStores.map((store: any) => store.id), ["chroma", "pgvector"]);
    assert.equal(defaults.body.defaults.vectorStoreId, "pgvector");
    assert.equal((await call("GET", "/v1/admin/config/defaults", undefined, { cookie: owner })).body.collectionDefaults.vectorStoreId, "pgvector");
  });
});
