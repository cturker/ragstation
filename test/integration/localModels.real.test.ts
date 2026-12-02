import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createSqliteCollectionRegistry } from "../../src/collections/sqliteRegistry.js";
import { config } from "../../src/config.js";
import { closeBuiltinModels } from "../../src/embeddings/builtin.js";
import { builtinEmbeddingModelIds, getBuiltinEmbeddingModelSpec } from "../../src/embeddings/models.js";
import { applyLocalModels } from "../../src/localModels/catalog.js";
import { createLocalModelService } from "../../src/localModels/service.js";

// Real Hugging Face check + download (~120 MB into embedding.cacheDir on the first run) + test, so it is opt-in.
const enabled = process.env.RAG_TEST_BUILTIN === "1";
const MODEL = "Xenova/multilingual-e5-small";

describe("adding a local embedding model (RAG_TEST_BUILTIN=1)", { skip: !enabled && "set RAG_TEST_BUILTIN=1 to check, download and test a real model from Hugging Face" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rag-retrieval-models-"));
  const registry = createSqliteCollectionRegistry({ dbPath: path.join(dir, "registry.sqlite") });
  after(async () => {
    applyLocalModels([]);
    await closeBuiltinModels();
    registry.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("checks it on Hugging Face, downloads it, tests it and offers it to collections", async () => {
    const service = createLocalModelService({ store: registry, cacheDir: config.embedding.cacheDir, threads: config.embedding.builtinThreads, log: () => {} });

    const check = await service.check(MODEL, "embedding");
    assert.equal(check.dtype, "q8");
    assert.equal(check.pooling, "mean");
    assert.equal(check.queryPrefix, "query: ");
    assert.equal(check.documentPrefix, "passage: ");

    const added = await service.add({ model: MODEL, kind: "embedding" }, "test");
    assert.equal(added.state, "downloading");
    assert.equal(builtinEmbeddingModelIds().includes(MODEL), false);
    await service.settled();

    const stored = await registry.getLocalModel(MODEL);
    assert.equal(stored?.error, null);
    assert.equal(stored?.state, "ready");
    assert.equal(stored?.dimensions, 384);
    assert.equal(builtinEmbeddingModelIds().includes(MODEL), true);
    assert.equal(getBuiltinEmbeddingModelSpec(MODEL)?.dimensions, 384);
  });
});
