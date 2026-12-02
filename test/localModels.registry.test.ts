import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import Database from "better-sqlite3";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import type { CreateCollectionInput, RequestContext } from "../src/collections/types.js";
import type { NewLocalModel } from "../src/localModels/types.js";

let tempDir: string;
let dbPath: string;
let registry: SqliteRegistry;
let rawDb: Database.Database;

const ctx = (tenantId: string): RequestContext => ({ requestId: "retrieval-models-test", tenantId, userId: "tester" });

const collectionInput: CreateCollectionInput = {
  displayName: "Docs",
  embeddingModel: "bge-m3",
  distanceMetric: "l2",
  chunkSize: 500,
  chunkOverlap: 100,
  retrievalK: 5,
  retrievalDistanceThreshold: 1,
};

const embeddingModel: NewLocalModel = {
  id: "Xenova/multilingual-e5-small",
  kind: "embedding",
  dtype: "q8",
  pooling: "mean",
  queryPrefix: "query: ",
  documentPrefix: "passage: ",
  maxLength: 512,
  files: ["config.json", "tokenizer.json", "onnx/model_quantized.onnx"],
  sizeMb: 113.5,
  license: "mit",
  suggestionsFrom: "model family",
  createdBy: "admin",
};

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), "ragstation-localmodels-"));
  dbPath = path.join(tempDir, "registry.sqlite");
  registry = createSqliteCollectionRegistry({ dbPath });
  rawDb = new Database(dbPath);
});

afterEach(async () => {
  rawDb.close();
  registry.close?.();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await rm(tempDir, { recursive: true, force: true });
});

describe("retrieval models in the registry", () => {
  it("inserts as downloading and round-trips every field, files included", async () => {
    const created = await registry.insertLocalModel(embeddingModel, "2026-01-01T00:00:00.000Z");
    assert.equal(created.state, "downloading");
    assert.equal(created.error, null);
    assert.equal(created.dimensions, null);
    assert.equal(created.createdAt, "2026-01-01T00:00:00.000Z");
    assert.equal(created.updatedAt, "2026-01-01T00:00:00.000Z");
    assert.deepEqual(created.files, embeddingModel.files);
    assert.equal(created.suggestionsFrom, "model family");
    assert.equal(created.testHitAt1, null);
    assert.equal(created.note, null);
    assert.deepEqual({ ...created, state: undefined, error: undefined, dimensions: undefined, testHitAt1: undefined, note: undefined, createdAt: undefined, updatedAt: undefined }, {
      ...embeddingModel,
      state: undefined,
      error: undefined,
      dimensions: undefined,
      testHitAt1: undefined,
      note: undefined,
      createdAt: undefined,
      updatedAt: undefined,
    });
    assert.deepEqual(await registry.getLocalModel(embeddingModel.id), created);
    assert.equal(await registry.getLocalModel("nope/none"), null);
  });

  it("keeps null pooling, maxLength and license for a reranker", async () => {
    const rerank = await registry.insertLocalModel(
      { ...embeddingModel, id: "Xenova/rerank-x", kind: "rerank", pooling: null, queryPrefix: "", documentPrefix: "", maxLength: null, license: null, suggestionsFrom: null, createdBy: null },
      "2026-01-01T00:00:00.000Z",
    );
    assert.equal(rerank.pooling, null);
    assert.equal(rerank.maxLength, null);
    assert.equal(rerank.license, null);
    assert.equal(rerank.createdBy, null);
    assert.equal(rerank.queryPrefix, "");
  });

  it("lists models ordered by id", async () => {
    await registry.insertLocalModel({ ...embeddingModel, id: "b/model" }, "2026-01-01T00:00:00.000Z");
    await registry.insertLocalModel({ ...embeddingModel, id: "a/model" }, "2026-01-01T00:00:00.000Z");
    assert.deepEqual((await registry.listLocalModels()).map((model) => model.id), ["a/model", "b/model"]);
  });

  it("throws when the id already exists", async () => {
    await registry.insertLocalModel(embeddingModel, "2026-01-01T00:00:00.000Z");
    await assert.rejects(() => registry.insertLocalModel(embeddingModel, "2026-01-02T00:00:00.000Z"));
    assert.equal((await registry.listLocalModels()).length, 1);
  });

  it("updates state, error and dimensions; leaves unspecified fields alone", async () => {
    await registry.insertLocalModel(embeddingModel, "2026-01-01T00:00:00.000Z");
    const failed = await registry.updateLocalModelState(embeddingModel.id, { state: "failed", error: "no network" }, "2026-01-02T00:00:00.000Z");
    assert.equal(failed?.state, "failed");
    assert.equal(failed?.error, "no network");
    assert.equal(failed?.dimensions, null);
    assert.equal(failed?.updatedAt, "2026-01-02T00:00:00.000Z");
    assert.equal(failed?.createdAt, "2026-01-01T00:00:00.000Z");

    const ready = await registry.updateLocalModelState(embeddingModel.id, { state: "ready", error: null, dimensions: 384 }, "2026-01-03T00:00:00.000Z");
    assert.equal(ready?.state, "ready");
    assert.equal(ready?.error, null);
    assert.equal(ready?.dimensions, 384);

    const again = await registry.updateLocalModelState(embeddingModel.id, { state: "ready" }, "2026-01-04T00:00:00.000Z");
    assert.equal(again?.dimensions, 384);

    assert.equal(await registry.updateLocalModelState("nope/none", { state: "ready" }, "2026-01-05T00:00:00.000Z"), null);
  });

  it("updates pooling, prefixes, the test score and the note, and leaves them alone when not given", async () => {
    await registry.insertLocalModel(embeddingModel, "2026-01-01T00:00:00.000Z");
    const tuned = await registry.updateLocalModelState(
      embeddingModel.id,
      { state: "ready", pooling: "last_token", queryPrefix: "", documentPrefix: "", testHitAt1: 0.9, note: "Pooling changed." },
      "2026-01-02T00:00:00.000Z",
    );
    assert.deepEqual([tuned?.pooling, tuned?.queryPrefix, tuned?.documentPrefix, tuned?.testHitAt1, tuned?.note], ["last_token", "", "", 0.9, "Pooling changed."]);
    assert.equal(tuned?.suggestionsFrom, "model family");
    const again = await registry.updateLocalModelState(embeddingModel.id, { state: "ready" }, "2026-01-03T00:00:00.000Z");
    assert.deepEqual([again?.pooling, again?.testHitAt1, again?.note], ["last_token", 0.9, "Pooling changed."]);
    const cleared = await registry.updateLocalModelState(embeddingModel.id, { state: "downloading", testHitAt1: null, note: null }, "2026-01-04T00:00:00.000Z");
    assert.deepEqual([cleared?.testHitAt1, cleared?.note], [null, null]);
  });

  it("adds the test columns to a local_models table made before them", async () => {
    rawDb.exec("DROP TABLE local_models");
    rawDb.exec(`CREATE TABLE local_models (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, dtype TEXT NOT NULL, pooling TEXT, query_prefix TEXT NOT NULL DEFAULT '',
      document_prefix TEXT NOT NULL DEFAULT '', dimensions INTEGER, max_length INTEGER, files TEXT NOT NULL, size_mb REAL NOT NULL,
      license TEXT, state TEXT NOT NULL, error TEXT, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    rawDb.prepare("INSERT INTO local_models (id, kind, dtype, files, size_mb, state, created_at, updated_at) VALUES ('a/old', 'embedding', 'q8', '[]', 1, 'ready', 'x', 'x')").run();
    registry.close?.();
    registry = createSqliteCollectionRegistry({ dbPath });
    const [old] = await registry.listLocalModels();
    assert.deepEqual([old.id, old.suggestionsFrom, old.testHitAt1, old.note], ["a/old", null, null, null]);
  });

  it("deletes a model and reports whether it existed", async () => {
    await registry.insertLocalModel(embeddingModel, "2026-01-01T00:00:00.000Z");
    assert.equal(await registry.deleteLocalModel(embeddingModel.id), true);
    assert.equal(await registry.deleteLocalModel(embeddingModel.id), false);
    assert.equal(await registry.getLocalModel(embeddingModel.id), null);
  });

  it("lists uses across tenants, archived excluded, both as embedding and reranker", async () => {
    const id = embeddingModel.id;
    const desired = await registry.createCollection(ctx("default"), { ...collectionInput, displayName: "Desired", embeddingModel: id });
    const both = await registry.createCollection(ctx("default"), { ...collectionInput, displayName: "Both", embeddingModel: id, rerankModel: id });
    const activeOnly = await registry.createCollection(ctx("other"), { ...collectionInput, displayName: "Active only" });
    const archived = await registry.createCollection(ctx("other"), { ...collectionInput, displayName: "Archived", rerankModel: id });
    await registry.createCollection(ctx("other"), { ...collectionInput, displayName: "Unrelated", embeddingModel: "other/model", rerankModel: "other/rerank" });

    rawDb.prepare("UPDATE collections SET active_embedding_provider = 'builtin', active_embedding_model = ? WHERE id = ?").run(id, activeOnly.id);
    rawDb.prepare("UPDATE collections SET status = 'archived' WHERE id = ?").run(archived.id);

    const uses = await registry.listLocalModelUses(id);
    const key = (use: { collectionId: string; as: string }) => `${use.collectionId}:${use.as}`;
    assert.deepEqual(
      uses.map(key).sort(),
      [`${desired.id}:embedding`, `${both.id}:embedding`, `${both.id}:rerank`, `${activeOnly.id}:embedding`].sort(),
    );
    const bothEmbedding = uses.find((use) => use.collectionId === both.id && use.as === "embedding");
    assert.deepEqual(bothEmbedding, { tenantId: "default", collectionId: both.id, displayName: "Both", as: "embedding" });
    assert.equal(uses.find((use) => use.collectionId === archived.id), undefined);
    assert.deepEqual(await registry.listLocalModelUses("nobody/uses-this"), []);
  });
});
