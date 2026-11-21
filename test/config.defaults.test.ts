import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { resolveBuiltinThreads } from "../src/embeddings/models.js";
import { applyConfigEnvOverrides, loadConfig, parseConfig, readConfigFile } from "../src/config.js";

describe("config defaults (the config file is optional)", () => {
  it("treats a missing config file as an empty config and resolves every setting to its default", () => {
    const missing = path.join(os.tmpdir(), `rag-missing-${process.pid}-${Date.now()}.yaml`);
    assert.deepEqual(readConfigFile(missing), {});

    const resolved = loadConfig(missing, {});
    assert.equal(resolved.port, 3010);
    assert.equal(resolved.chromaUrl, "http://localhost:8000");
    assert.equal(resolved.registryPath, path.resolve(process.cwd(), "data/registry.sqlite"));
    assert.equal(resolved.collectionDefaults.sourcePath, path.resolve(process.cwd(), "data"));
    assert.equal(resolved.chunkSize, 500);
    assert.equal(resolved.chunkOverlap, 200);
    assert.equal(resolved.embedding.provider, "builtin");
    assert.equal(resolved.chat.enabled, false);
    assert.equal(resolved.adminAuth.enabled, false);
    assert.equal(resolved.sampleCollectionEnabled, true);
  });

  it("turns the sample collection off with sampleCollection.enabled or RAG_SAMPLE_COLLECTION", () => {
    assert.equal(parseConfig({ sampleCollection: { enabled: false } }).sampleCollection.enabled, false);

    const overridden = parseConfig(applyConfigEnvOverrides({}, { RAG_SAMPLE_COLLECTION: "false" }));
    assert.equal(overridden.sampleCollection.enabled, false);
    const enabled = parseConfig(applyConfigEnvOverrides({ sampleCollection: { enabled: false } }, { RAG_SAMPLE_COLLECTION: "TRUE" }));
    assert.equal(enabled.sampleCollection.enabled, true);

    assert.throws(() => applyConfigEnvOverrides({}, { RAG_SAMPLE_COLLECTION: "yes" }), /RAG_SAMPLE_COLLECTION: expected true or false/);
  });

  it("still validates the defaults together (chunkOverlap must stay below chunkSize)", () => {
    assert.throws(() => parseConfig({ collectionDefaults: { chunkSize: 100 } }), /chunkOverlap must be smaller than chunkSize/);
  });

  it("embedding.builtinThreads: 0 (the default) is automatic, a number is used as given, RAG_EMBEDDING_BUILTIN_THREADS overrides", () => {
    assert.equal(parseConfig({}).embedding.builtinThreads, 0);
    assert.equal(parseConfig({ embedding: { builtinThreads: 4 } }).embedding.builtinThreads, 4);
    assert.throws(() => parseConfig({ embedding: { builtinThreads: -1 } }));
    assert.throws(() => parseConfig({ embedding: { builtinThreads: 2.5 } }));

    // Automatic: half of the logical cores, at least 1, at most 8.
    assert.equal(resolveBuiltinThreads(0, 12), 6);
    assert.equal(resolveBuiltinThreads(0, 1), 1);
    assert.equal(resolveBuiltinThreads(0, 2), 1);
    assert.equal(resolveBuiltinThreads(0, 64), 8);
    assert.equal(resolveBuiltinThreads(10, 4), 10);
    const missing = path.join(os.tmpdir(), `rag-missing-${process.pid}-${Date.now()}-t.yaml`);
    assert.equal(loadConfig(missing, {}).embedding.builtinThreads, resolveBuiltinThreads(0, os.availableParallelism()));
    assert.equal(loadConfig(missing, { RAG_EMBEDDING_BUILTIN_THREADS: "3" }).embedding.builtinThreads, 3);

    const overridden = parseConfig(applyConfigEnvOverrides({ embedding: { builtinThreads: 2 } }, { RAG_EMBEDDING_BUILTIN_THREADS: "5" }));
    assert.equal(overridden.embedding.builtinThreads, 5);
    assert.throws(() => applyConfigEnvOverrides({}, { RAG_EMBEDDING_BUILTIN_THREADS: "many" }), /RAG_EMBEDDING_BUILTIN_THREADS: expected an integer/);
  });
});
