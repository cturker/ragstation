import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { BuiltinModelLoader } from "../src/embeddings/builtin.js";
import { builtinEmbeddingModelIds, DEFAULT_BUILTIN_EMBEDDING_MODEL, getBuiltinEmbeddingModelSpec, type BuiltinEmbeddingModelSpec } from "../src/embeddings/models.js";
import { HttpError } from "../src/http/errors.js";
import { applyLocalModels } from "../src/localModels/catalog.js";
import { CALIBRATION_PAIRS } from "../src/localModels/calibration.js";
import type { HubFetch } from "../src/localModels/huggingFace.js";
import { createLocalModelService, modelFolder, removeModelFolder } from "../src/localModels/service.js";
import type { LocalModelRecord, LocalModelStore, LocalModelUse, NewLocalModel } from "../src/localModels/types.js";
import type { RerankModelLoader } from "../src/reranking/builtinReranker.js";
import { builtinRerankModelIds, DEFAULT_BUILTIN_RERANK_MODEL, getBuiltinRerankModelSpec, type BuiltinRerankModelSpec } from "../src/reranking/models.js";

const MB = 1024 * 1024;
const HUB = "https://huggingface.co";
const NOW = "2026-12-01T00:00:00.000Z";

/** In-memory LocalModelStore. */
function fakeStore(initial: LocalModelRecord[] = [], uses: Record<string, LocalModelUse[]> = {}): LocalModelStore & { records: Map<string, LocalModelRecord> } {
  const records = new Map(initial.map((record) => [record.id, record]));
  return {
    records,
    async listLocalModels() { return [...records.values()].map((record) => ({ ...record })); },
    async getLocalModel(id) { const record = records.get(id); return record ? { ...record } : null; },
    async insertLocalModel(model: NewLocalModel, nowIso) {
      if (records.has(model.id)) throw new Error("exists");
      const record: LocalModelRecord = { ...model, dimensions: null, testHitAt1: null, note: null, state: "downloading", error: null, createdAt: nowIso, updatedAt: nowIso };
      records.set(model.id, record);
      return { ...record };
    },
    async updateLocalModelState(id, patch, nowIso) {
      const record = records.get(id);
      if (!record) return null;
      const { state, ...rest } = patch;
      record.state = state;
      for (const [key, value] of Object.entries(rest)) if (value !== undefined) (record as Record<string, unknown>)[key] = value;
      record.updatedAt = nowIso;
      return { ...record };
    },
    async deleteLocalModel(id) { return records.delete(id); },
    async listLocalModelUses(id) { return uses[id] ?? []; },
  };
}

type Sibling = { rfilename: string; size?: number };

/** Hub with the given models (id -> kind); anything else is a 404. */
function fakeHub(models: Record<string, "embedding" | "rerank">): HubFetch {
  return async (url) => {
    for (const [id, kind] of Object.entries(models)) {
      const siblings: Sibling[] = [
        { rfilename: "config.json", size: MB },
        { rfilename: "tokenizer.json", size: MB },
        { rfilename: "onnx/model_quantized.onnx", size: 8 * MB },
      ];
      if (url === `${HUB}/api/models/${id}?blobs=true`) {
        return { ok: true, status: 200, json: async () => ({ id, private: false, gated: false, pipeline_tag: kind === "embedding" ? "feature-extraction" : "text-classification", tags: ["transformers.js"], cardData: { license: "mit" }, siblings }) };
      }
      if (url === `${HUB}/${id}/resolve/main/config.json`) {
        return { ok: true, status: 200, json: async () => ({ architectures: ["BertForSequenceClassification"], num_labels: 1 }) };
      }
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

const E5 = "intfloat/multilingual-e5-small";
const EMB = "acme/embed-model";
const RER = "acme/rerank-model";

const N = CALIBRATION_PAIRS.length;
const unit = (index: number) => Array.from({ length: N }, (_, k) => (k === index ? 1 : 0));

/**
 * Test vectors by position (the 10 questions, then the 10 passages). Aligned: question i and passage i are the same
 * vector, so every question finds its passage first. Shifted: every passage looks like another question's, so none
 * does. `slipped` questions lean towards the next passage, so their own one comes second.
 */
function calibrationVectors(texts: string[], aligned = true, slipped: number[] = []): number[][] {
  return texts.map((_, index) => {
    if (index >= N) return unit(aligned ? index - N : (index - N + 1) % N);
    if (!slipped.includes(index)) return unit(index);
    const vector = unit(index).map((value, k) => value * 0.5 + (k === (index + 1) % N ? 0.6 : 0));
    const norm = Math.hypot(...vector);
    return vector.map((value) => value / norm);
  });
}

type Loaded = { spec: BuiltinEmbeddingModelSpec | BuiltinRerankModelSpec; closed: number };
type EmbedBehavior = (spec: BuiltinEmbeddingModelSpec, texts: string[]) => number[][];

let cacheDir: string;
let opened: Loaded[];

function embeddingLoader(behavior: Error | EmbedBehavior = (_spec, texts) => calibrationVectors(texts)): BuiltinModelLoader {
  return async (spec) => {
    if (behavior instanceof Error) throw behavior;
    const entry: Loaded = { spec, closed: 0 };
    opened.push(entry);
    return { embed: async (texts) => behavior(spec, texts), close: async () => { entry.closed += 1; } };
  };
}

type ScoreBehavior = (question: string, passages: string[]) => number[];
/** The own passage of each question scores 0.9, the others 0.1. */
const alignedScores: ScoreBehavior = (question, passages) => passages.map((_, index) => (CALIBRATION_PAIRS[index].question === question ? 0.9 : 0.1));

function rerankLoader(behavior: Error | ScoreBehavior = alignedScores): RerankModelLoader {
  return async (spec) => {
    if (behavior instanceof Error) throw behavior;
    const entry: Loaded = { spec, closed: 0 };
    opened.push(entry);
    return { score: async (question, passages) => behavior(question, passages), close: async () => { entry.closed += 1; } };
  };
}

function makeService(options: { store?: ReturnType<typeof fakeStore>; hub?: Record<string, "embedding" | "rerank">; embedding?: BuiltinModelLoader; rerank?: RerankModelLoader; prepareTimeoutMs?: number } = {}) {
  const store = options.store ?? fakeStore();
  const service = createLocalModelService({
    store,
    cacheDir,
    fetch: fakeHub(options.hub ?? { [E5]: "embedding", [EMB]: "embedding", [RER]: "rerank" }),
    embeddingLoader: options.embedding ?? embeddingLoader(),
    rerankLoader: options.rerank ?? rerankLoader(),
    now: () => NOW,
    log: () => {},
    prepareTimeoutMs: options.prepareTimeoutMs,
  });
  return { store, service };
}

function record(overrides: Partial<LocalModelRecord> = {}): LocalModelRecord {
  return {
    id: EMB, kind: "embedding", dtype: "q8", pooling: "mean", queryPrefix: "", documentPrefix: "", dimensions: null, maxLength: null,
    files: ["config.json", "tokenizer.json", "onnx/model_quantized.onnx"], sizeMb: 10, license: "mit",
    state: "downloading", error: null, suggestionsFrom: null, testHitAt1: null, note: null, createdBy: null, createdAt: NOW, updatedAt: NOW,
    ...overrides,
  };
}

async function httpError(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HttpError, `expected an HttpError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected an HttpError");
}

beforeEach(() => {
  cacheDir = mkdtempSync(path.join(tmpdir(), "retrieval-models-test-"));
  opened = [];
});
afterEach(() => {
  applyLocalModels([]);
  rmSync(cacheDir, { recursive: true, force: true });
});

describe("add: embedding models", () => {
  it("stores the model as downloading, then ready with the dimensions of the test vectors", async () => {
    const { store, service } = makeService({ hub: { [E5]: "embedding" } });
    const added = await service.add({ model: E5, kind: "embedding" }, "admin");
    assert.equal(added.state, "downloading");
    assert.equal(added.createdBy, "admin");
    assert.equal(added.dtype, "q8");
    assert.equal(added.sizeMb, 10);
    assert.equal(added.license, "mit");
    // Suggestions of the e5 family were stored.
    assert.deepEqual([added.pooling, added.queryPrefix, added.documentPrefix], ["mean", "query: ", "passage: "]);

    // While downloading the spec is findable (a collection keeps finding it) but not offered.
    assert.ok(getBuiltinEmbeddingModelSpec(E5));
    assert.ok(!builtinEmbeddingModelIds().includes(E5));

    await service.settled();
    const stored = store.records.get(E5);
    assert.equal(stored?.state, "ready");
    assert.equal(stored?.error, null);
    assert.equal(stored?.dimensions, N);
    assert.equal(stored?.suggestionsFrom, "model family");
    assert.equal(stored?.testHitAt1, 1);
    assert.equal(stored?.note, null);
    assert.ok(builtinEmbeddingModelIds().includes(E5));
    assert.equal(getBuiltinEmbeddingModelSpec(E5)?.dimensions, N);
  });

  it("shows the download, then the testing step, in the list while it prepares, and nothing afterwards", async () => {
    const seen: Array<unknown> = [];
    let listed!: () => Promise<unknown>;
    const loader: BuiltinModelLoader = async (spec, _dir, options) => {
      if (seen.length === 0) {
        // Two files, the latest numbers of each count; a progress event for a file replaces its earlier one.
        options?.onProgress?.({ file: "onnx/model_quantized.onnx", loaded: MB, total: 8 * MB });
        options?.onProgress?.({ file: "onnx/model_quantized.onnx", loaded: 2 * MB, total: 8 * MB });
        options?.onProgress?.({ file: "config.json", loaded: MB, total: MB });
        seen.push(await listed());
      }
      return {
        embed: async (texts) => {
          seen.push(await listed());
          return calibrationVectors(texts);
        },
        close: async () => {},
      };
    };
    const { service } = makeService({ embedding: loader });
    listed = async () => (await service.list([])).find((entry) => entry.id === EMB)?.progress ?? null;
    await service.add({ model: EMB, kind: "embedding" }, null);
    await service.settled();
    // The files add up to 9 MB, less than the 10 MB the hub reported, so that is the total.
    assert.deepEqual(seen[0], { phase: "downloading", downloadedMb: 3, totalMb: 10 });
    // One embed call per prefix variant and pooling; the first load tests step 1 of 3, then 2 and 3.
    assert.deepEqual(seen.slice(1).map((entry) => (entry as { step?: number }).step), [1, 2, 3]);
    assert.deepEqual(seen[1], { phase: "testing", downloadedMb: 10, totalMb: 10, step: 1, steps: 3 });
    const done = (await service.list([])).find((entry) => entry.id === EMB);
    assert.equal(done?.state, "ready");
    assert.equal(done?.progress, null);
  });

  it("reports progress of a rerank model's download, then testing", async () => {
    const seen: Array<unknown> = [];
    let listed!: () => Promise<unknown>;
    const loader: RerankModelLoader = async (_spec, _dir, options) => {
      options?.onProgress?.({ file: "onnx/model_quantized.onnx", loaded: 4 * MB, total: 20 * MB });
      seen.push(await listed());
      return { score: async (question, passages) => { if (seen.length === 1) seen.push(await listed()); return alignedScores(question, passages); }, close: async () => {} };
    };
    const { service } = makeService({ hub: { [RER]: "rerank" }, rerank: loader });
    listed = async () => (await service.list([])).find((entry) => entry.id === RER)?.progress ?? null;
    await service.add({ model: RER, kind: "rerank" }, null);
    await service.settled();
    assert.deepEqual(seen[0], { phase: "downloading", downloadedMb: 4, totalMb: 20 });
    assert.deepEqual(seen[1], { phase: "testing", downloadedMb: 20, totalMb: 20 });
    assert.equal((await service.list([])).find((entry) => entry.id === RER)?.progress, null);
  });

  it("clears the progress when the preparation fails", async () => {
    const failing: BuiltinModelLoader = async (_spec, _dir, options) => {
      options?.onProgress?.({ file: "onnx/model_quantized.onnx", loaded: MB, total: 8 * MB });
      throw new Error("network down");
    };
    const { service } = makeService({ embedding: failing });
    await service.add({ model: EMB, kind: "embedding" }, null);
    await service.settled();
    const entry = (await service.list([])).find((model) => model.id === EMB);
    assert.equal(entry?.state, "failed");
    assert.equal(entry?.progress, null);
  });

  it("gives the loader a spec with pooling, prefixes, dtype and required files, and closes the model", async () => {
    const { service } = makeService({ hub: { [E5]: "embedding" } });
    await service.add({ model: E5, kind: "embedding" }, null);
    await service.settled();
    // The stored pooling first, then the two others; every model is closed.
    assert.deepEqual(opened.map((loaded) => (loaded.spec as BuiltinEmbeddingModelSpec).pooling), ["mean", "cls", "last_token"]);
    assert.ok(opened.every((loaded) => loaded.closed === 1));
    const spec = opened[0].spec as BuiltinEmbeddingModelSpec;
    assert.equal(spec.id, E5);
    assert.equal(spec.pooling, "mean");
    assert.equal(spec.queryPrefix, "query: ");
    assert.equal(spec.documentPrefix, "passage: ");
    assert.equal(spec.dtype, "q8");
    assert.deepEqual(spec.requiredFiles, ["config.json", "tokenizer.json", "onnx/model_quantized.onnx"]);
    assert.equal(spec.approxDownloadMb, 10);
  });

  it("stores the admin's pooling and prefixes instead of the suggestions", async () => {
    const { store, service } = makeService({ hub: { [E5]: "embedding" } });
    await service.add({ model: E5, kind: "embedding", pooling: "cls", queryPrefix: "Q> ", documentPrefix: "D> " }, null);
    await service.settled();
    const stored = store.records.get(E5);
    assert.deepEqual([stored?.pooling, stored?.queryPrefix, stored?.documentPrefix], ["cls", "Q> ", "D> "]);
    assert.equal(stored?.suggestionsFrom, "admin");
    const spec = opened[0].spec as BuiltinEmbeddingModelSpec;
    assert.deepEqual([spec.pooling, spec.queryPrefix, spec.documentPrefix], ["cls", "Q> ", "D> "]);
  });

  it("an empty prefix from the admin overrides a family suggestion", async () => {
    const { store, service } = makeService({ hub: { [E5]: "embedding" } });
    await service.add({ model: E5, kind: "embedding", queryPrefix: "", documentPrefix: "" }, null);
    await service.settled();
    assert.deepEqual([store.records.get(E5)?.queryPrefix, store.records.get(E5)?.documentPrefix], ["", ""]);
  });

  it("fails when the test vectors are not normalized", async () => {
    const { store, service } = makeService({ embedding: embeddingLoader((_spec, texts) => calibrationVectors(texts).map((vector) => vector.map((value) => value * 2))) });
    await service.add({ model: EMB, kind: "embedding" }, null);
    await service.settled();
    const stored = store.records.get(EMB);
    assert.equal(stored?.state, "failed");
    assert.match(stored?.error ?? "", /not normalized/);
    assert.ok(!builtinEmbeddingModelIds().includes(EMB));
    assert.equal(opened[0].closed, 1);
  });

  it("is ready with a low test score note when no setting finds the right passages", async () => {
    const { store, service } = makeService({ embedding: embeddingLoader((_spec, texts) => calibrationVectors(texts, false)) });
    await service.add({ model: EMB, kind: "embedding" }, null);
    await service.settled();
    const stored = store.records.get(EMB);
    assert.equal(stored?.state, "ready");
    assert.equal(stored?.testHitAt1, 0);
    assert.match(stored?.note ?? "", /^Low test score: it found the right passage first for 0\/10 questions/);
    // Nothing was better: the settings stay.
    assert.deepEqual([stored?.pooling, stored?.queryPrefix, stored?.documentPrefix], ["mean", "", ""]);
    assert.ok(builtinEmbeddingModelIds().includes(EMB));
  });

  it("switches to the pooling that finds the right passages and says so", async () => {
    const { store, service } = makeService({
      hub: { [E5]: "embedding" },
      embedding: embeddingLoader((spec, texts) => calibrationVectors(texts, spec.pooling === "last_token")),
    });
    await service.add({ model: E5, kind: "embedding" }, null);
    await service.settled();
    const stored = store.records.get(E5);
    assert.equal(stored?.state, "ready");
    assert.equal(stored?.pooling, "last_token");
    // The family's prefixes were fine and stay.
    assert.deepEqual([stored?.queryPrefix, stored?.documentPrefix], ["query: ", "passage: "]);
    assert.equal(stored?.testHitAt1, 1);
    assert.equal(stored?.note, "Pooling changed from mean to last token after the test (found the right passage first for 0/10 → 10/10 questions).");
    assert.equal(getBuiltinEmbeddingModelSpec(E5)?.pooling, "last_token");
    assert.ok(opened.every((loaded) => loaded.closed === 1));
  });

  it("drops the prefixes when the model finds the passages better without them", async () => {
    const { store, service } = makeService({
      hub: { [E5]: "embedding" },
      embedding: embeddingLoader((_spec, texts) => calibrationVectors(texts, !texts[0].startsWith("query: "))),
    });
    await service.add({ model: E5, kind: "embedding" }, null);
    await service.settled();
    const stored = store.records.get(E5);
    assert.deepEqual([stored?.pooling, stored?.queryPrefix, stored?.documentPrefix], ["mean", "", ""]);
    assert.equal(stored?.note, "Prefixes removed after the test (found the right passage first for 0/10 → 10/10 questions).");
  });

  it("keeps prefixes documented by the model files or typed by the admin, even when the test likes none better, and does not try them", async () => {
    const withoutPrefixBetter: EmbedBehavior = (_spec, texts) => calibrationVectors(texts, !texts[0].startsWith("Instruct: "));
    for (const suggestionsFrom of ["original model files", "model files"]) {
      opened = [];
      const seeded = fakeStore([record({ state: "failed", error: "x", queryPrefix: "Instruct: find it\nQuery: ", documentPrefix: "", suggestionsFrom })]);
      const { store, service } = makeService({ store: seeded, embedding: embeddingLoader(withoutPrefixBetter) });
      await service.retry(EMB);
      await service.settled();
      const stored = store.records.get(EMB);
      assert.equal(stored?.state, "ready");
      assert.deepEqual([stored?.pooling, stored?.queryPrefix, stored?.documentPrefix], ["mean", "Instruct: find it\nQuery: ", ""]);
      assert.equal(stored?.testHitAt1, 0);
      assert.match(stored?.note ?? "", /^Low test score/);
    }

    const { store, service } = makeService({ hub: { [E5]: "embedding" }, embedding: embeddingLoader((_spec, texts) => calibrationVectors(texts, !texts[0].startsWith("Q> "))) });
    await service.add({ model: E5, kind: "embedding", queryPrefix: "Q> ", documentPrefix: "D> " }, null);
    await service.settled();
    assert.equal(store.records.get(E5)?.suggestionsFrom, "admin");
    assert.deepEqual([store.records.get(E5)?.queryPrefix, store.records.get(E5)?.documentPrefix], ["Q> ", "D> "]);
  });

  it("a prefix from the model family may still be removed", async () => {
    opened = [];
    const seeded = fakeStore([record({ state: "failed", error: "x", queryPrefix: "Instruct: find it\nQuery: ", suggestionsFrom: "model family" })]);
    const { store, service } = makeService({ store: seeded, embedding: embeddingLoader((_spec, texts) => calibrationVectors(texts, !texts[0].startsWith("Instruct: "))) });
    await service.retry(EMB);
    await service.settled();
    assert.deepEqual([store.records.get(EMB)?.queryPrefix, store.records.get(EMB)?.documentPrefix], ["", ""]);
  });

  it("keeps the stored settings when another candidate is only slightly better, unless they came from no knowledge", async () => {
    // mean (stored): two questions found second (MRR 0.9); cls: one (0.95); last token: two.
    const behavior: EmbedBehavior = (spec, texts) => calibrationVectors(texts, true, spec.pooling === "cls" ? [0] : [0, 1]);

    const family = makeService({ hub: { [E5]: "embedding" }, embedding: embeddingLoader(behavior) });
    await family.service.add({ model: E5, kind: "embedding" }, null);
    await family.service.settled();
    assert.equal(family.store.records.get(E5)?.pooling, "mean");
    assert.equal(family.store.records.get(E5)?.testHitAt1, 0.8);
    assert.equal(family.store.records.get(E5)?.note, null);

    // An unknown model (suggestionsFrom "default") has no knowledge behind its settings: any gain switches.
    const unknown = makeService({ embedding: embeddingLoader(behavior) });
    await unknown.service.add({ model: EMB, kind: "embedding" }, null);
    await unknown.service.settled();
    assert.equal(unknown.store.records.get(EMB)?.suggestionsFrom, "default");
    assert.equal(unknown.store.records.get(EMB)?.pooling, "cls");
    assert.equal(unknown.store.records.get(EMB)?.testHitAt1, 0.9);
    assert.equal(unknown.store.records.get(EMB)?.note, "Pooling changed from mean to cls after the test (found the right passage first for 8/10 → 9/10 questions).");
  });

  it("ignores another pooling that cannot be loaded", async () => {
    const { store, service } = makeService({
      embedding: async (spec) => {
        if (spec.pooling === "cls") throw new Error("unsupported pooling");
        const entry: Loaded = { spec, closed: 0 };
        opened.push(entry);
        return { embed: async (texts) => calibrationVectors(texts, spec.pooling === "last_token"), close: async () => { entry.closed += 1; } };
      },
    });
    await service.add({ model: EMB, kind: "embedding" }, null);
    await service.settled();
    assert.equal(store.records.get(EMB)?.state, "ready");
    assert.equal(store.records.get(EMB)?.pooling, "last_token");
  });

  it("fails when the vectors are unusable (wrong length, NaN)", async () => {
    const wrongLength = makeService({ embedding: embeddingLoader((_spec, texts) => calibrationVectors(texts).map((vector, index) => (index === 3 ? [1, 0] : vector))) });
    await wrongLength.service.add({ model: EMB, kind: "embedding" }, null);
    await wrongLength.service.settled();
    assert.match(wrongLength.store.records.get(EMB)?.error ?? "", /no usable vectors/);

    const nan = makeService({ embedding: embeddingLoader((_spec, texts) => calibrationVectors(texts).map((vector, index) => (index === 3 ? vector.map(() => Number.NaN) : vector))) });
    await nan.service.add({ model: EMB, kind: "embedding" }, null);
    await nan.service.settled();
    assert.match(nan.store.records.get(EMB)?.error ?? "", /no usable vectors/);
  });

  it("fails with the loader's message when the loader throws", async () => {
    const { store, service } = makeService({ embedding: embeddingLoader(new Error("could not load the tokenizer")) });
    await service.add({ model: EMB, kind: "embedding" }, null);
    await service.settled();
    assert.equal(store.records.get(EMB)?.state, "failed");
    assert.equal(store.records.get(EMB)?.error, "could not load the tokenizer");
    assert.equal(store.records.get(EMB)?.dimensions, null);
  });

  it("refuses a model the hub does not have, and stores nothing", async () => {
    const { store, service } = makeService({ hub: {} });
    const error = await httpError(service.add({ model: "acme/missing", kind: "embedding" }, null));
    assert.equal(error.statusCode, 400);
    assert.equal(error.code, "RETRIEVAL_MODEL_NOT_SUPPORTED");
    assert.equal(store.records.size, 0);
  });
});

describe("add: rerank models", () => {
  it("becomes ready with the test result, and a spec for the loader", async () => {
    const { store, service } = makeService({ hub: { [RER]: "rerank" } });
    const added = await service.add({ model: RER, kind: "rerank" }, null);
    assert.equal(added.state, "downloading");
    assert.equal(added.pooling, null);
    assert.equal(added.maxLength, 512);
    assert.ok(getBuiltinRerankModelSpec(RER));
    assert.ok(!builtinRerankModelIds().includes(RER));

    await service.settled();
    assert.equal(store.records.get(RER)?.state, "ready");
    assert.equal(store.records.get(RER)?.testHitAt1, 1);
    assert.equal(store.records.get(RER)?.note, null);
    assert.ok(builtinRerankModelIds().includes(RER));
    const spec = opened[0].spec as BuiltinRerankModelSpec;
    assert.equal(spec.id, RER);
    assert.equal(spec.dtype, "q8");
    assert.equal(spec.maxLength, 512);
    assert.deepEqual(spec.requiredFiles, ["config.json", "tokenizer.json", "onnx/model_quantized.onnx"]);
    assert.equal(opened[0].closed, 1);
  });

  it("is ready with a low test score note when the right passages do not score highest", async () => {
    const { store, service } = makeService({ rerank: rerankLoader((question, passages) => passages.map((_, index) => (CALIBRATION_PAIRS[index].question === question ? 0.1 : 0.9))) });
    await service.add({ model: RER, kind: "rerank" }, null);
    await service.settled();
    const stored = store.records.get(RER);
    assert.equal(stored?.state, "ready");
    assert.equal(stored?.testHitAt1, 0);
    assert.match(stored?.note ?? "", /^Low test score: it found the right passage first for 0\/10 questions/);
    assert.ok(builtinRerankModelIds().includes(RER));
    assert.equal(opened[0].closed, 1);
  });

  it("fails when the scores are not finite", async () => {
    const { store, service } = makeService({ rerank: rerankLoader((_question, passages) => passages.map((_, index) => (index === 0 ? Number.NaN : 0.1))) });
    await service.add({ model: RER, kind: "rerank" }, null);
    await service.settled();
    assert.match(store.records.get(RER)?.error ?? "", /no usable scores/);
  });

  it("builtinRerankModelIds lists only ready added models", async () => {
    const { service } = makeService({ rerank: rerankLoader((_question, passages) => passages.map(() => Number.NaN)) });
    await service.add({ model: RER, kind: "rerank" }, null);
    await service.settled();
    assert.deepEqual(builtinRerankModelIds().filter((id) => id === RER), []);
    await service.retry(RER);
    await service.settled();
    // Still failing with the same loader: still not offered.
    assert.ok(!builtinRerankModelIds().includes(RER));
  });
});

describe("add: duplicates", () => {
  it("refuses the same model with other upper/lower case letters (one cache folder on Windows and macOS)", async () => {
    const { service } = makeService({ store: fakeStore([record({ state: "ready", dimensions: 3 })]) });
    const error = await httpError(service.add({ model: EMB.toUpperCase(), kind: "embedding" }, "admin"));
    assert.equal(error.code, "RETRIEVAL_MODEL_EXISTS");
    const checked = await httpError(service.check(EMB.toUpperCase(), "embedding"));
    assert.equal(checked.code, "RETRIEVAL_MODEL_EXISTS");
  });

  it("fails a download that stalls, and closes the model if it loads later", async () => {
    let finish: (() => void) | undefined;
    let closed = false;
    const stalled: BuiltinModelLoader = () => new Promise((resolve) => {
      finish = () => resolve({ embed: async () => [], close: async () => { closed = true; } });
    });
    const { store, service } = makeService({ embedding: stalled, prepareTimeoutMs: 20 });
    await service.add({ model: EMB, kind: "embedding" }, "admin");
    await service.settled();
    assert.equal(store.records.get(EMB)?.state, "failed");
    assert.match(store.records.get(EMB)?.error ?? "", /took longer than/);
    finish?.();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closed, true);
  });

  it("passes on a store error that is not a duplicate", async () => {
    const store = fakeStore();
    store.insertLocalModel = async () => { throw new Error("disk I/O error"); };
    const { service } = makeService({ store });
    await assert.rejects(service.add({ model: EMB, kind: "embedding" }, "admin"), /disk I\/O error/);
  });

  it("answers 409 RETRIEVAL_MODEL_EXISTS when the model was already added", async () => {
    const { service } = makeService();
    await service.add({ model: EMB, kind: "embedding" }, null);
    const error = await httpError(service.add({ model: EMB, kind: "embedding" }, null));
    assert.equal(error.statusCode, 409);
    assert.equal(error.code, "RETRIEVAL_MODEL_EXISTS");
    await service.settled();
  });

  it("answers 409 for a catalog model of either kind", async () => {
    const { service } = makeService({ hub: { [DEFAULT_BUILTIN_EMBEDDING_MODEL]: "embedding", [DEFAULT_BUILTIN_RERANK_MODEL]: "rerank" } });
    const embedding = await httpError(service.add({ model: DEFAULT_BUILTIN_EMBEDDING_MODEL, kind: "embedding" }, null));
    assert.equal(embedding.statusCode, 409);
    assert.equal(embedding.code, "RETRIEVAL_MODEL_EXISTS");
    const rerank = await httpError(service.add({ model: DEFAULT_BUILTIN_RERANK_MODEL, kind: "rerank" }, null));
    assert.equal(rerank.statusCode, 409);
    assert.equal(rerank.code, "RETRIEVAL_MODEL_EXISTS");
  });

  it("check refuses a catalog model with 409 too", async () => {
    const { service } = makeService();
    const error = await httpError(service.check(DEFAULT_BUILTIN_EMBEDDING_MODEL, "embedding"));
    assert.equal(error.statusCode, 409);
  });

  it("check returns the hub check for an unknown model", async () => {
    const { service } = makeService();
    const check = await service.check(RER, "rerank");
    assert.equal(check.model, RER);
    assert.equal(check.dtype, "q8");
  });
});

describe("retry", () => {
  it("is only possible from failed, then the model becomes ready", async () => {
    let healthy = false;
    const flaky: BuiltinModelLoader = async (spec, dir, options) => {
      if (!healthy) throw new Error("offline");
      return embeddingLoader()(spec, dir, options);
    };
    const { store, service } = makeService({ embedding: flaky });
    await service.add({ model: EMB, kind: "embedding" }, null);

    // Still downloading.
    const whileDownloading = await httpError(service.retry(EMB));
    assert.equal(whileDownloading.statusCode, 409);

    await service.settled();
    assert.equal(store.records.get(EMB)?.state, "failed");

    healthy = true;
    const retried = await service.retry(EMB);
    assert.equal(retried.state, "downloading");
    assert.equal(retried.error, null);
    await service.settled();
    assert.equal(store.records.get(EMB)?.state, "ready");
    assert.equal(store.records.get(EMB)?.error, null);
    assert.ok(builtinEmbeddingModelIds().includes(EMB));

    // Ready: not retryable.
    const whenReady = await httpError(service.retry(EMB));
    assert.equal(whenReady.statusCode, 409);
  });

  it("answers 404 for an unknown model and 400 for a catalog model", async () => {
    const { service } = makeService();
    assert.equal((await httpError(service.retry("acme/unknown"))).statusCode, 404);
    assert.equal((await httpError(service.retry(DEFAULT_BUILTIN_EMBEDDING_MODEL))).statusCode, 400);
  });
});

describe("remove", () => {
  it("refuses a catalog model (400)", async () => {
    const { service } = makeService();
    const error = await httpError(service.remove(DEFAULT_BUILTIN_EMBEDDING_MODEL));
    assert.equal(error.statusCode, 400);
    assert.equal((await httpError(service.remove(DEFAULT_BUILTIN_RERANK_MODEL))).statusCode, 400);
  });

  it("answers 404 RETRIEVAL_MODEL_NOT_FOUND for an unknown model", async () => {
    const { service } = makeService();
    const error = await httpError(service.remove("acme/unknown"));
    assert.equal(error.statusCode, 404);
    assert.equal(error.code, "RETRIEVAL_MODEL_NOT_FOUND");
  });

  it("cancels a download: the loader is aborted, the record and the partial folder go, nothing is written afterwards", async () => {
    let signal: AbortSignal | undefined;
    const slow: BuiltinModelLoader = (_spec, _dir, options) => new Promise((_resolve, reject) => {
      signal = options?.signal;
      options?.signal?.addEventListener("abort", () => reject(new Error("cancelled")));
    });
    const { store, service } = makeService({ embedding: slow });
    await service.add({ model: EMB, kind: "embedding" }, "admin");
    const folder = modelFolder(cacheDir, EMB);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "partial.onnx"), "x");
    assert.equal(store.records.get(EMB)?.state, "downloading");

    await service.remove(EMB);
    assert.equal(signal?.aborted, true);
    assert.equal(store.records.has(EMB), false);
    assert.equal(fs.existsSync(folder), false);
    assert.ok(!builtinEmbeddingModelIds().includes(EMB));
    await service.settled();
    // The cancelled preparation wrote no state that brings the record back.
    assert.equal(store.records.has(EMB), false);
    assert.deepEqual(await service.list([]), []);
  });

  it("cancels a rerank download too", async () => {
    const slow: RerankModelLoader = (_spec, _dir, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(new Error("cancelled")));
    });
    const { store, service } = makeService({ rerank: slow });
    await service.add({ model: RER, kind: "rerank" }, "admin");
    await service.remove(RER);
    assert.equal(store.records.has(RER), false);
    await service.settled();
    assert.equal(store.records.has(RER), false);
  });

  it("removes a record that says downloading but has no running preparation (left over from a restart)", async () => {
    const { store, service } = makeService({ store: fakeStore([record({ state: "downloading" })]) });
    await service.remove(EMB);
    assert.equal(store.records.has(EMB), false);
  });

  it("refuses a model collections use (409) and lists them in details.usedBy", async () => {
    const uses: LocalModelUse[] = [{ tenantId: "default", collectionId: "c1", displayName: "Handbook", as: "embedding" }];
    const { store, service } = makeService({ store: fakeStore([record({ state: "ready", dimensions: 3 })], { [EMB]: uses }) });
    const error = await httpError(service.remove(EMB));
    assert.equal(error.statusCode, 409);
    assert.equal(error.code, "RETRIEVAL_MODEL_IN_USE");
    assert.deepEqual(error.details, { usedBy: uses });
    assert.ok(store.records.has(EMB));
  });

  it("deletes the record, takes the model out of the catalog and removes its folder and the empty owner folder", async () => {
    const store = fakeStore([record({ state: "ready", dimensions: 3 })]);
    const { service } = makeService({ store });
    await service.resumeInterrupted();
    assert.ok(builtinEmbeddingModelIds().includes(EMB));

    const folder = path.join(cacheDir, "acme", "embed-model");
    fs.mkdirSync(path.join(folder, "onnx"), { recursive: true });
    fs.writeFileSync(path.join(folder, "onnx", "model_quantized.onnx"), "x");

    await service.remove(EMB);
    assert.equal(store.records.has(EMB), false);
    assert.equal(getBuiltinEmbeddingModelSpec(EMB), undefined);
    assert.ok(!builtinEmbeddingModelIds().includes(EMB));
    assert.equal(fs.existsSync(folder), false);
    assert.equal(fs.existsSync(path.join(cacheDir, "acme")), false);
    assert.equal(fs.existsSync(cacheDir), true);
  });

  it("keeps the owner folder while another model of that owner is there", async () => {
    const store = fakeStore([record({ state: "failed", error: "x" })]);
    const { service } = makeService({ store });
    fs.mkdirSync(path.join(cacheDir, "acme", "embed-model"), { recursive: true });
    fs.mkdirSync(path.join(cacheDir, "acme", "other-model"), { recursive: true });
    await service.remove(EMB);
    assert.equal(fs.existsSync(path.join(cacheDir, "acme", "embed-model")), false);
    assert.equal(fs.existsSync(path.join(cacheDir, "acme", "other-model")), true);
  });

  it("removes a rerank model the same way and succeeds when there is no folder", async () => {
    const store = fakeStore([record({ id: RER, kind: "rerank", pooling: null, state: "ready" })]);
    const { service } = makeService({ store });
    await service.resumeInterrupted();
    assert.ok(builtinRerankModelIds().includes(RER));
    await service.remove(RER);
    assert.equal(store.records.size, 0);
    assert.ok(!builtinRerankModelIds().includes(RER));
  });
});

describe("modelFolder and removeModelFolder", () => {
  it("returns <cacheDir>/<owner>/<name>", () => {
    assert.equal(modelFolder(cacheDir, "acme/embed-model"), path.join(path.resolve(cacheDir), "acme", "embed-model"));
  });

  it("refuses ids that escape the cache dir or are not owner/name", () => {
    for (const id of ["../x", "a/../../b", "..", ".", "a", "a/b/c", "", "/", "../../etc"]) {
      assert.throws(() => modelFolder(cacheDir, id), (error: unknown) => error instanceof HttpError && error.code === "RETRIEVAL_MODEL_NOT_SUPPORTED", id);
    }
  });

  it("removeModelFolder deletes the folder and an emptied owner folder, tolerating a missing folder", () => {
    const folder = modelFolder(cacheDir, "acme/m");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "a.txt"), "x");
    removeModelFolder(folder);
    assert.equal(fs.existsSync(path.join(cacheDir, "acme")), false);
    assert.doesNotThrow(() => removeModelFolder(folder));
  });
});

describe("resumeInterrupted", () => {
  it("prepares the models stored as downloading and leaves the others alone", async () => {
    const store = fakeStore([
      record({ id: EMB, state: "downloading" }),
      record({ id: "acme/other", state: "failed", error: "old" }),
      record({ id: "acme/done", state: "ready", dimensions: 3 }),
    ]);
    const { service } = makeService({ store });
    await service.resumeInterrupted();
    // The catalog already knows every stored model, ready or not.
    assert.ok(getBuiltinEmbeddingModelSpec("acme/other"));
    await service.settled();
    assert.equal(store.records.get(EMB)?.state, "ready");
    assert.equal(store.records.get(EMB)?.dimensions, N);
    assert.equal(store.records.get("acme/other")?.state, "failed");
    assert.equal(store.records.get("acme/other")?.error, "old");
    assert.deepEqual([...new Set(opened.map((loaded) => (loaded.spec as BuiltinEmbeddingModelSpec).id))], [EMB]);
  });
});

describe("list", () => {
  it("returns the catalog entries first (ready, source catalog), then the added models, each with usedBy", async () => {
    const uses: LocalModelUse[] = [{ tenantId: "default", collectionId: "c1", displayName: "Handbook", as: "rerank" }];
    const store = fakeStore([
      record({ id: EMB, state: "ready", dimensions: 3, createdBy: "admin", sizeMb: 12, testHitAt1: 0.9, note: "A note." }),
      record({ id: RER, kind: "rerank", pooling: null, state: "failed", error: "boom" }),
    ], { [RER]: uses });
    const { service } = makeService({ store });
    const catalog = [{ id: DEFAULT_BUILTIN_EMBEDDING_MODEL, kind: "embedding" as const, dtype: "q8" as const, sizeMb: 300, license: "gemma", pooling: "model" as const, queryPrefix: "", documentPrefix: "", dimensions: 768 }];

    const entries = await service.list(catalog);
    assert.deepEqual(entries.map((entry) => [entry.id, entry.source]), [
      [DEFAULT_BUILTIN_EMBEDDING_MODEL, "catalog"],
      [EMB, "added"],
      [RER, "added"],
    ]);
    const [builtin, added, failed] = entries;
    assert.equal(builtin.state, "ready");
    assert.equal(builtin.error, null);
    assert.equal(builtin.createdAt, null);
    assert.equal(builtin.dimensions, 768);
    assert.deepEqual(builtin.usedBy, []);
    assert.deepEqual([added.state, added.dimensions, added.createdBy, added.sizeMb], ["ready", 3, "admin", 12]);
    assert.deepEqual(added.usedBy, []);
    assert.deepEqual([added.testHitAt1, added.note, builtin.testHitAt1, builtin.note], [0.9, "A note.", null, null]);
    assert.deepEqual([failed.state, failed.error], ["failed", "boom"]);
    assert.deepEqual(failed.usedBy, uses);
  });
});
