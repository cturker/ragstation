import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.js";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import { config } from "../src/config.js";
import { createAdminAuthService } from "../src/http/adminAuth.js";
import { HttpError } from "../src/http/errors.js";
import type { LocalModelService } from "../src/localModels/service.js";
import type { LocalModelRecord } from "../src/localModels/types.js";
import { actionToken, loginAs, mutate, seedAdminUsers } from "./helpers/authSession.js";

const json = async (response: Response): Promise<any> => response.json();

const record = (overrides: Partial<LocalModelRecord> = {}): LocalModelRecord => ({
  id: "Xenova/multilingual-e5-small",
  kind: "embedding",
  dtype: "q8",
  pooling: "mean",
  queryPrefix: "query: ",
  documentPrefix: "passage: ",
  dimensions: null,
  maxLength: 512,
  files: ["config.json"],
  sizeMb: 120,
  license: "mit",
  state: "downloading",
  error: null,
  suggestionsFrom: "model family",
  testHitAt1: null,
  note: null,
  createdBy: "admin",
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  ...overrides,
});

describe("retrieval models admin routes", () => {
  let server: Server | undefined;
  let baseUrl = "";
  const calls: Array<[string, ...unknown[]]> = [];
  const logs: Array<{ operation?: string; status?: string; details?: Record<string, unknown> }> = [];

  const fake = {
    list: async (catalog: unknown[]) => { calls.push(["list", catalog]); return [{ id: "x" }]; },
    check: async (model: string, kind: string) => {
      calls.push(["check", model, kind]);
      return { model, kind };
    },
    add: async (input: unknown, createdBy: string | null) => { calls.push(["add", input, createdBy]); return record(); },
    retry: async (id: string) => { calls.push(["retry", id]); return record({ id }); },
    remove: async (id: string) => {
      calls.push(["remove", id]);
      if (id === "Xenova/used") {
        throw new HttpError(409, "RETRIEVAL_MODEL_IN_USE", "used", { usedBy: [{ tenantId: "default", collectionId: "c1", displayName: "C", as: "embedding" }] });
      }
    },
  } as unknown as LocalModelService;

  afterEach(async () => {
    calls.length = 0;
    logs.length = 0;
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  async function start(options: { localModels?: LocalModelService } = {}) {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    await seedAdminUsers(registry, [
      { username: "viewer", role: "viewer" },
      { username: "operator", role: "operator" },
      { username: "admin", role: "admin" },
    ]);
    const app = createApp({
      runtimeConfig: { ...config, rateLimitEnabled: false },
      registry,
      adminAuth: createAdminAuthService({ users: registry }),
      logEvent: (event: any) => { logs.push(event); },
      jobRunner: { start: () => {}, abort: () => false, drain: async () => {}, shutdown: async () => {} } as any,
      localModels: options.localModels,
    });
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }

  const postJson = (cookie: string, path: string, body: unknown) =>
    fetch(`${baseUrl}${path}`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
  const get = (cookie: string, path: string) => fetch(`${baseUrl}${path}`, { headers: { cookie } });

  it("lets only admins use the routes (viewers and operators get 403)", async () => {
    await start({ localModels: fake });
    for (const user of ["viewer", "operator"]) {
      const cookie = await loginAs(baseUrl, user);
      assert.equal((await get(cookie, "/v1/admin/retrieval-models")).status, 403, `${user} GET`);
      assert.equal((await postJson(cookie, "/v1/admin/retrieval-models/check", { model: "a/b", kind: "embedding" })).status, 403);
      const tokenRequest = await fetch(`${baseUrl}/v1/admin/auth/action-token`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ method: "POST", path: "/v1/admin/retrieval-models" }),
      });
      assert.equal(tokenRequest.status, 403, `${user} action token`);
    }
    assert.deepEqual(calls, []);
  });

  it("lists the catalog with the service's models, and checks a model", async () => {
    await start({ localModels: fake });
    const cookie = await loginAs(baseUrl, "admin");

    const list = await get(cookie, "/v1/admin/retrieval-models");
    assert.equal(list.status, 200);
    assert.deepEqual((await json(list)).models, [{ id: "x" }]);
    const catalog = calls[0][1] as Array<{ id: string; kind: string; pooling: unknown; dimensions: unknown; license: unknown }>;
    const embedding = catalog.find((entry) => entry.kind === "embedding")!;
    const rerank = catalog.find((entry) => entry.kind === "rerank")!;
    assert.equal(embedding.id, "onnx-community/embeddinggemma-2-ONNX");
    assert.equal(embedding.dimensions, 768);
    assert.equal(embedding.license, null);
    assert.equal(rerank.pooling, null);
    assert.equal(rerank.dimensions, null);

    // No action token is needed for a check (it only reads the hub).
    const check = await fetch(`${baseUrl}/v1/admin/retrieval-models/check`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ model: "Xenova/multilingual-e5-small", kind: "embedding" }),
    });
    assert.equal(check.status, 200);
    assert.deepEqual((await json(check)).check, { model: "Xenova/multilingual-e5-small", kind: "embedding" });

    const bad = await postJson(cookie, "/v1/admin/retrieval-models/check", { model: "a/b", kind: "other" });
    assert.equal(bad.status, 400);
    assert.equal((await json(bad)).code, "INVALID_REQUEST_BODY");
  });

  it("adds (202, with the user and an audit entry), retries and deletes", async () => {
    await start({ localModels: fake });
    const cookie = await loginAs(baseUrl, "admin");

    const added = await mutate(baseUrl, cookie, "POST", "/v1/admin/retrieval-models", { model: "Xenova/multilingual-e5-small", kind: "embedding", pooling: "mean" });
    assert.equal(added.status, 202);
    assert.equal((await json(added)).model.state, "downloading");
    assert.deepEqual(calls[0], ["add", { model: "Xenova/multilingual-e5-small", kind: "embedding", pooling: "mean" }, "admin"]);

    const invalid = await mutate(baseUrl, cookie, "POST", "/v1/admin/retrieval-models", { model: "a/b", kind: "embedding", pooling: "model" });
    assert.equal(invalid.status, 400, "pooling model is not allowed on add");
    const unknownField = await mutate(baseUrl, cookie, "POST", "/v1/admin/retrieval-models", { model: "a/b", kind: "embedding", extra: 1 });
    assert.equal(unknownField.status, 400);

    const retried = await mutate(baseUrl, cookie, "POST", "/v1/admin/retrieval-models/Xenova/multilingual-e5-small/retry");
    assert.equal(retried.status, 202);
    assert.equal((await json(retried)).model.id, "Xenova/multilingual-e5-small");

    const removed = await mutate(baseUrl, cookie, "DELETE", "/v1/admin/retrieval-models/Xenova/multilingual-e5-small");
    assert.equal(removed.status, 204);
    assert.deepEqual(calls.map((call) => call[0]), ["add", "retry", "remove"]);
    assert.equal(calls[1][1], "Xenova/multilingual-e5-small");
    assert.equal(calls[2][1], "Xenova/multilingual-e5-small");

    const operations = logs.filter((event) => event.operation?.startsWith("retrieval_model_") && event.status === "succeeded");
    assert.deepEqual(operations.map((event) => event.operation), ["retrieval_model_add", "retrieval_model_retry", "retrieval_model_delete"]);
    assert.equal(operations[0].details?.modelId, "Xenova/multilingual-e5-small");
    assert.equal(operations[0].details?.kind, "embedding");
    assert.equal(operations[2].details?.modelId, "Xenova/multilingual-e5-small");
  });

  it("answers 409 RETRIEVAL_MODEL_IN_USE with details.usedBy when a collection uses the model", async () => {
    await start({ localModels: fake });
    const cookie = await loginAs(baseUrl, "admin");
    const response = await mutate(baseUrl, cookie, "DELETE", "/v1/admin/retrieval-models/Xenova/used");
    assert.equal(response.status, 409);
    const body = await json(response);
    assert.equal(body.code, "RETRIEVAL_MODEL_IN_USE");
    assert.deepEqual(body.details.usedBy, [{ tenantId: "default", collectionId: "c1", displayName: "C", as: "embedding" }]);
  });

  it("rejects a mutation without an action token, and a token minted for another path", async () => {
    await start({ localModels: fake });
    const cookie = await loginAs(baseUrl, "admin");
    const withoutToken = await fetch(`${baseUrl}/v1/admin/retrieval-models`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ model: "Xenova/multilingual-e5-small", kind: "embedding" }),
    });
    assert.equal(withoutToken.status, 403);
    const deleteWithoutToken = await fetch(`${baseUrl}/v1/admin/retrieval-models/Xenova/x`, { method: "DELETE", headers: { cookie } });
    assert.equal(deleteWithoutToken.status, 403);

    const wrongPath = await actionToken(baseUrl, cookie, "DELETE", "/v1/admin/retrieval-models/Xenova/other");
    const reused = await fetch(`${baseUrl}/v1/admin/retrieval-models/Xenova/x`, { method: "DELETE", headers: { cookie, "x-admin-action-token": wrongPath } });
    assert.equal(reused.status, 403);
    assert.deepEqual(calls, []);
  });

  it("answers 503 when the server has no retrieval model service", async () => {
    await start();
    const cookie = await loginAs(baseUrl, "admin");
    const list = await get(cookie, "/v1/admin/retrieval-models");
    assert.equal(list.status, 503);
    assert.equal((await json(list)).code, "UNAVAILABLE_MODEL");
    const add = await mutate(baseUrl, cookie, "POST", "/v1/admin/retrieval-models", { model: "a/b", kind: "rerank" });
    assert.equal(add.status, 503);
    const remove = await mutate(baseUrl, cookie, "DELETE", "/v1/admin/retrieval-models/a/b");
    assert.equal(remove.status, 503);
  });
});
