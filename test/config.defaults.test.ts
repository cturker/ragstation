import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { detectAvailableCpus, resolveBuiltinThreads } from "../src/embeddings/models.js";
import { applyConfigEnvOverrides, loadConfig, parseConfig, readConfigFile } from "../src/config.js";

describe("config defaults (the config file is optional)", () => {
  it("treats a missing config file as an empty config and resolves every setting to its default", () => {
    const missing = path.join(os.tmpdir(), `rag-missing-${process.pid}-${Date.now()}.yaml`);
    assert.deepEqual(readConfigFile(missing), {});

    const resolved = loadConfig(missing, {});
    assert.equal(resolved.port, 3010);
    assert.equal(resolved.chromaUrl, "http://localhost:8000");
    assert.equal(resolved.registryPath, path.resolve(process.cwd(), "data/registry.sqlite"));
    assert.equal(resolved.chunkSize, 500);
    assert.equal(resolved.chunkOverlap, 200);
    // No embedding or chat service comes from the config: both are added in the admin panel.
    assert.deepEqual(Object.keys(resolved.embedding).sort(), ["builtinThreads", "cacheDir"]);
    assert.deepEqual(resolved.chat, { temperature: undefined, maxTokens: undefined, maxContextTokens: undefined });
    assert.equal("adminAuth" in resolved, false, "admin users live in the registry; sign-in is always on");
    assert.equal(resolved.sampleCollectionEnabled, true);
  });

  it("keeps collectionDefaults.retrievalK at most 50, like a request's k", () => {
    assert.equal(parseConfig({ collectionDefaults: { retrievalK: 50 } }).collectionDefaults.retrievalK, 50);
    assert.throws(() => parseConfig({ collectionDefaults: { retrievalK: 51 } }));
  });

  it("reads the public API settings: server.publicBaseUrl (http(s), no trailing slash) and ragApi.requireAccessKey", () => {
    const missing = path.join(os.tmpdir(), `rag-missing-public-${process.pid}-${Date.now()}.yaml`);
    const defaults = loadConfig(missing, {});
    assert.equal(defaults.publicBaseUrl, "");
    assert.equal(defaults.requireAccessKey, false);
    assert.deepEqual(defaults.publicApiSources, { requireAccessKey: "default", publicBaseUrl: "default" });

    const fromEnv = loadConfig(missing, { RAG_PUBLIC_BASE_URL: "https://rag.example.com/", RAG_REQUIRE_ACCESS_KEY: "true" });
    assert.equal(fromEnv.publicBaseUrl, "https://rag.example.com");
    assert.equal(fromEnv.requireAccessKey, true);
    assert.deepEqual(fromEnv.publicApiSources, { requireAccessKey: "env", publicBaseUrl: "env" });

    assert.equal(parseConfig({ server: { publicBaseUrl: "http://localhost:3010/rag" } }).server.publicBaseUrl, "http://localhost:3010/rag");
    for (const bad of ["ftp://example.com", "example.com", "https://example.com/?x=1", "https://user@example.com"]) {
      assert.throws(() => parseConfig({ server: { publicBaseUrl: bad } }), /publicBaseUrl/, bad);
    }
    assert.throws(() => applyConfigEnvOverrides({}, { RAG_REQUIRE_ACCESS_KEY: "yes" }));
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
    const readReal = (file: string) => { try { return readFileSync(file, "utf8"); } catch { return null; } };
    assert.equal(
      loadConfig(missing, {}).embedding.builtinThreads,
      resolveBuiltinThreads(0, detectAvailableCpus(os.availableParallelism(), readReal)),
    );
    assert.equal(loadConfig(missing, { RAG_EMBEDDING_BUILTIN_THREADS: "3" }).embedding.builtinThreads, 3);

    const overridden = parseConfig(applyConfigEnvOverrides({ embedding: { builtinThreads: 2 } }, { RAG_EMBEDDING_BUILTIN_THREADS: "5" }));
    assert.equal(overridden.embedding.builtinThreads, 5);
    assert.throws(() => applyConfigEnvOverrides({}, { RAG_EMBEDDING_BUILTIN_THREADS: "many" }), /RAG_EMBEDDING_BUILTIN_THREADS: expected an integer/);
  });

  it("detectAvailableCpus respects a container CPU limit (cgroup v2 and v1) and falls back to the machine's CPUs", () => {
    const files = (entries: Record<string, string>) => (file: string) => entries[file] ?? null;
    // cgroup v2
    assert.equal(detectAvailableCpus(16, files({ "/sys/fs/cgroup/cpu.max": "200000 100000\n" })), 2);
    assert.equal(detectAvailableCpus(16, files({ "/sys/fs/cgroup/cpu.max": "150000 100000\n" })), 2, "rounds up");
    assert.equal(detectAvailableCpus(16, files({ "/sys/fs/cgroup/cpu.max": "50000 100000\n" })), 1);
    assert.equal(detectAvailableCpus(4, files({ "/sys/fs/cgroup/cpu.max": "800000 100000\n" })), 4, "never above the machine");
    assert.equal(detectAvailableCpus(16, files({ "/sys/fs/cgroup/cpu.max": "max 100000\n" })), 16, "unlimited");
    // cgroup v1
    const v1 = (quota: string) => files({ "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": quota, "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000\n" });
    assert.equal(detectAvailableCpus(16, v1("300000\n")), 3);
    assert.equal(detectAvailableCpus(16, v1("-1\n")), 16, "unlimited");
    // v2 takes precedence when both exist
    assert.equal(detectAvailableCpus(16, files({
      "/sys/fs/cgroup/cpu.max": "100000 100000", "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "400000", "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000",
    })), 1);
    // missing or unreadable files (Windows, macOS) and garbage
    assert.equal(detectAvailableCpus(12, () => null), 12);
    assert.equal(detectAvailableCpus(12, files({ "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "200000" })), 12, "v1 needs both files");
    assert.equal(detectAvailableCpus(12, files({ "/sys/fs/cgroup/cpu.max": "garbage" })), 12);
    // the automatic thread count follows the limit: half of the CPUs, 1 to 8
    assert.equal(resolveBuiltinThreads(0, detectAvailableCpus(32, files({ "/sys/fs/cgroup/cpu.max": "400000 100000" }))), 2);
  });
});
