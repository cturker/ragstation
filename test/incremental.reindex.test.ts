import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { Document } from "@langchain/core/documents";
import { buildPhysicalCollection } from "../src/indexing/buildPhysicalCollection.js";
import { decideIndexMode, groupReusableFiles, normalizeEmbeddingEndpoint } from "../src/indexing/incremental.js";
import { inProcessParser } from "../src/ingestion/parsingWorkerHost.js";
import { INDEX_FORMAT_VERSION, indexFormatFingerprint } from "../src/ingestion/chunking.js";
import { config } from "../src/config.js";
import type { ActiveIndexReader, IndexedChunk } from "../src/collections/chromaCollections.js";
import type { CollectionIndexSnapshot, CreateIndexJobEventInput, IndexJobPlan, RagCollection } from "../src/collections/types.js";

const snapshot: CollectionIndexSnapshot = {
  sourcePath: "docs",
  distanceMetric: "l2",
  chunkSize: 200,
  chunkOverlap: 20,
  embeddingProvider: "builtin",
  embeddingModel: "model-a",
  embeddingServiceId: null,
  formatVersion: INDEX_FORMAT_VERSION,
  formatFingerprint: indexFormatFingerprint(),
};

const same = {
  requestedMode: "auto" as const,
  activePhysicalCollection: "rag_old",
  activeSnapshot: snapshot,
  target: { provider: "builtin" as const, model: "model-a" },
  chunkSize: 200,
  chunkOverlap: 20,
  distanceMetric: "l2" as const,
  formatFingerprint: indexFormatFingerprint(),
};

describe("decideIndexMode", () => {
  it("is incremental when nothing that shapes chunks or vectors changed", () => {
    assert.deepEqual(decideIndexMode(same), { mode: "incremental", fullReason: null });
  });

  it("rebuilds everything, with the reason, when anything differs", () => {
    const cases: Array<[Parameters<typeof decideIndexMode>[0], string]> = [
      [{ ...same, requestedMode: "full" }, "requested"],
      [{ ...same, activePhysicalCollection: undefined }, "no_active_index"],
      [{ ...same, activeSnapshot: null }, "snapshot_missing"],
      [{ ...same, activeSnapshot: { ...snapshot, formatVersion: undefined } }, "format_version_changed"],
      [{ ...same, activeSnapshot: { ...snapshot, formatVersion: INDEX_FORMAT_VERSION + 1 } }, "format_version_changed"],
      [{ ...same, target: { provider: "builtin", model: "model-b" } }, "embedding_changed"],
      [{ ...same, target: { provider: "openai-compatible", model: "model-a" } }, "embedding_changed"],
      [{
        ...same,
        activeSnapshot: { ...snapshot, embeddingProvider: "openai-compatible", embeddingServiceId: "svc-1" },
        target: { provider: "openai-compatible", model: "model-a", serviceId: "svc-2" },
      }, "embedding_changed"],
      [{ ...same, chunkSize: 300 }, "chunk_settings_changed"],
      [{ ...same, chunkOverlap: 0 }, "chunk_settings_changed"],
      [{ ...same, distanceMetric: "cosine" }, "distance_metric_changed"],
      // A loader or splitter package upgrade, or a snapshot from before the fingerprint.
      [{ ...same, formatFingerprint: `${indexFormatFingerprint()};pdf-parse@99.0.0` }, "format_version_changed"],
      [{ ...same, activeSnapshot: { ...snapshot, formatFingerprint: undefined } }, "format_version_changed"],
      // Same service id and model, another server behind it (or a snapshot that does not say which).
      [{
        ...same,
        activeSnapshot: { ...snapshot, embeddingProvider: "openai-compatible", embeddingServiceId: "svc-1", embeddingEndpoint: "http://old.test/v1" },
        target: { provider: "openai-compatible", model: "model-a", serviceId: "svc-1" },
        embeddingEndpoint: "http://new.test/v1",
      }, "embedding_changed"],
      [{
        ...same,
        activeSnapshot: { ...snapshot, embeddingProvider: "openai-compatible", embeddingServiceId: "svc-1" },
        target: { provider: "openai-compatible", model: "model-a", serviceId: "svc-1" },
        embeddingEndpoint: "http://new.test/v1",
      }, "embedding_changed"],
    ];
    for (const [input, reason] of cases) {
      assert.deepEqual(decideIndexMode(input), { mode: "full", fullReason: reason }, reason);
    }
  });

  it("copies from an openai-compatible index built on the same endpoint", () => {
    assert.equal(decideIndexMode({
      ...same,
      activeSnapshot: { ...snapshot, embeddingProvider: "openai-compatible", embeddingServiceId: "svc-1", embeddingEndpoint: "http://embed.test/v1" },
      target: { provider: "openai-compatible", model: "model-a", serviceId: "svc-1" },
      embeddingEndpoint: normalizeEmbeddingEndpoint("http://EMBED.test/v1/"),
    }).mode, "incremental");
  });

  it("never treats a missing service id as the server service", () => {
    const serverSnapshot = { ...snapshot, embeddingProvider: "openai-compatible" as const, embeddingServiceId: "server" };
    assert.equal(decideIndexMode({
      ...same,
      activeSnapshot: serverSnapshot,
      target: { provider: "openai-compatible", model: "model-a", serviceId: "server" },
    }).mode, "incremental");
    assert.equal(decideIndexMode({
      ...same,
      activeSnapshot: serverSnapshot,
      target: { provider: "openai-compatible", model: "model-a", serviceId: null },
    }).fullReason, "embedding_changed");
  });
});

describe("groupReusableFiles", () => {
  const chunk = (id: string, metadata: IndexedChunk["metadata"]): IndexedChunk => ({ id, document: id, metadata });

  it("groups by file and document in chunkIndex order", () => {
    const files = groupReusableFiles([
      chunk("b", { sourcePath: "/a.pdf", sourceHash: "h", documentId: "d2", chunkIndex: 5 }),
      chunk("a", { sourcePath: "/a.pdf", sourceHash: "h", documentId: "d1", chunkIndex: 3 }),
      chunk("c", { sourcePath: "/a.pdf", sourceHash: "h", documentId: "d1", chunkIndex: 4 }),
    ]);
    const file = files.get("/a.pdf")!;
    assert.equal(file.chunkCount, 3);
    assert.deepEqual(file.documents.map((document) => [document.documentId, document.chunks.map((c) => c.id)]), [
      ["d1", ["a", "c"]],
      ["d2", ["b"]],
    ]);
  });

  it("skips files with mixed hashes or missing ordering metadata", () => {
    const files = groupReusableFiles([
      chunk("a", { sourcePath: "/x.txt", sourceHash: "h1", documentId: "d", chunkIndex: 0 }),
      chunk("b", { sourcePath: "/x.txt", sourceHash: "h2", documentId: "d", chunkIndex: 1 }),
      chunk("c", { sourcePath: "/y.txt", sourceHash: "h", documentId: "d", chunkIndex: "1" as unknown as number }),
      chunk("d", { sourceHash: "h", documentId: "d", chunkIndex: 0 }),
    ]);
    assert.equal(files.size, 0);
  });

  it("skips a file with a gap in its chunk indexes or a chunk without text", () => {
    const files = groupReusableFiles([
      chunk("a", { sourcePath: "/gap.txt", sourceHash: "h", documentId: "d", chunkIndex: 0 }),
      chunk("c", { sourcePath: "/gap.txt", sourceHash: "h", documentId: "d", chunkIndex: 2 }),
      { id: "e", document: null, metadata: { sourcePath: "/empty.txt", sourceHash: "h", documentId: "d", chunkIndex: 3 } },
      chunk("f", { sourcePath: "/ok.txt", sourceHash: "h", documentId: "d", chunkIndex: 4 }),
      chunk("g", { sourcePath: "/ok.txt", sourceHash: "h", documentId: "d", chunkIndex: 5 }),
    ]);
    assert.deepEqual([...files.keys()], ["/ok.txt"]);
  });
});

/** Deterministic vectors from the text, so a copied and a recomputed vector of the same chunk are equal. */
function vectorOf(text: string): number[] {
  const digest = createHash("sha256").update(text).digest();
  return [digest[0]! / 255, digest[1]! / 255, digest[2]! / 255];
}

type StoredRecord = { id: string; document: string; metadata: Record<string, unknown>; vector: number[] };

/** What Chroma stores from LangChain's addVectors: loc flattened into locFrom/locTo. */
function storedMetadata(metadata: Record<string, any>): Record<string, unknown> {
  const { loc, ...rest } = metadata;
  return {
    ...rest,
    ...(loc?.lines?.from !== undefined ? { locFrom: loc.lines.from } : {}),
    ...(loc?.lines?.to !== undefined ? { locTo: loc.lines.to } : {}),
  };
}

/** An in-memory physical collection; also the active index reader of the next build. */
function memoryStore(records: StoredRecord[] = []) {
  const reads = { lists: 0, vectorIds: 0 };
  const reader: ActiveIndexReader = {
    async listChunks() {
      reads.lists += 1;
      return records.map(({ id, document, metadata }) => ({ id, document, metadata: { ...metadata } as IndexedChunk["metadata"] }));
    },
    async count() {
      return records.length;
    },
    async getEmbeddings(ids) {
      reads.vectorIds += ids.length;
      const byId = new Map(records.map((record) => [record.id, record.vector]));
      return new Map(ids.filter((id) => byId.has(id)).map((id) => [id, byId.get(id)!]));
    },
  };
  return { records, reads, reader };
}

const baseCollection = (sourcePath: string): RagCollection => ({
  id: "col-inc",
  tenantId: "default",
  displayName: "Incremental",
  status: "ready",
  sourceKind: "folder",
  sourcePath,
  documentsChanged: true,
  embeddingProvider: "builtin",
  embeddingModel: "model-a",
  distanceMetric: "l2",
  chromaCollectionConfiguration: { hnsw: { space: "l2" } },
  chunkSize: 200,
  chunkOverlap: 20,
  retrievalK: 5,
  retrievalDistanceThreshold: 1,
  createdBy: "test",
  createdAt: "2026-11-21T00:00:00.000Z",
  updatedAt: "2026-11-21T00:00:00.000Z",
});

async function runBuild(input: {
  collection: RagCollection;
  version: string;
  active?: ReturnType<typeof memoryStore>;
  mode?: "auto" | "full";
  signal?: AbortSignal;
  onEvent?: (event: CreateIndexJobEventInput) => void;
  /** Collects the physical collections the build deletes (a failed build deletes its target). */
  deleted?: string[];
}) {
  const target = memoryStore();
  const embedded: string[] = [];
  const plans: IndexJobPlan[] = [];
  const deleted = input.deleted ?? [];
  const result = await buildPhysicalCollection({
    collection: input.collection,
    targetPhysicalCollection: `rag_${input.version}`,
    targetVersion: input.version,
    runtimeConfig: config,
    mode: input.mode,
    signal: input.signal,
    log: () => {},
    onEvent: input.onEvent,
    onPlan: (plan) => {
      plans.push(plan);
    },
    deps: {
      parser: inProcessParser,
      createPhysicalChromaCollection: async () => {},
      deletePhysicalChromaCollection: async ({ name }: { name: string }) => { deleted.push(name); },
      assertChromaCollectionReadable: async () => ({ count: target.records.length }),
      createVectorStore: () => ({
        addVectors: async (vectors: number[][], documents: Document[], options: { ids: string[] }) => {
          documents.forEach((document, index) => {
            target.records.push({
              id: options.ids[index]!,
              document: document.pageContent,
              metadata: storedMetadata(document.metadata),
              vector: vectors[index]!,
            });
          });
          return options.ids;
        },
      }) as any,
      getEmbeddings: () => ({
        embedDocuments: async (texts: string[]) => {
          embedded.push(...texts);
          return texts.map(vectorOf);
        },
      }) as any,
      openActiveIndex: () => {
        if (!input.active) throw new Error("no active index");
        return input.active.reader;
      },
    },
  });
  return { result, target, embedded, plans, deleted };
}

/** The collection as the job sees it after a build: its active index and that index's snapshot. */
function indexedCollection(collection: RagCollection, version: string): RagCollection {
  return {
    ...collection,
    activePhysicalCollection: `rag_${version}`,
    indexState: {
      status: "reindex_required",
      reindexRequired: true,
      activeSnapshot: { ...snapshot, sourcePath: collection.sourcePath, chunkSize: collection.chunkSize, chunkOverlap: collection.chunkOverlap },
      desiredSnapshot: snapshot,
      changedFields: [],
      documentsChanged: true,
      note: "",
    },
  };
}

const paragraph = (seed: string, count: number) => Array.from({ length: count }, (_, index) => (
  `${seed} paragraph ${index}: the quick brown fox number ${index} jumps over the lazy dog in section ${seed}.`
)).join("\n\n");

describe("incremental re-index", () => {
  let dir: string;

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "rag-incremental-"));
  });

  after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("copies unchanged files and gives exactly what a full re-index gives", async () => {
    const source = path.join(dir, "equivalence");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 12));
    await fs.writeFile(path.join(source, "b.md"), paragraph("beta", 8));
    await fs.writeFile(path.join(source, "c.txt"), paragraph("gamma", 6));
    await fs.writeFile(path.join(source, "e.txt"), paragraph("epsilon", 5));
    const collection = baseCollection(source);

    const first = await runBuild({ collection, version: "v1" });
    assert.equal(first.result.mode, "full");
    assert.equal(first.result.fullReason, "no_active_index");

    // b changes (more chunks than before, so later chunk indexes shift), c is deleted, d is new, a and e stay.
    await fs.writeFile(path.join(source, "b.md"), paragraph("beta-changed", 11));
    await fs.rm(path.join(source, "c.txt"));
    await fs.writeFile(path.join(source, "d.txt"), paragraph("delta", 4));

    const active = memoryStore(first.target.records);
    const events: CreateIndexJobEventInput[] = [];
    const incremental = await runBuild({
      collection: indexedCollection(collection, "v1"),
      version: "v2",
      active,
      onEvent: (event) => events.push(event),
    });
    const full = await runBuild({ collection: indexedCollection(collection, "v1"), version: "v2", active, mode: "full" });

    assert.equal(incremental.result.mode, "incremental");
    assert.equal(incremental.result.fullReason, null);
    assert.equal(full.result.mode, "full");
    assert.equal(full.result.fullReason, "requested");

    const unchangedChunks = first.target.records.filter((record) => /[\\/](a|e)\.txt$/.test(String(record.metadata.sourcePath))).length;
    assert.equal(incremental.result.reusedFileCount, 2);
    assert.equal(incremental.result.reusedChunkCount, unchangedChunks);
    // Only the changed and new files were embedded.
    assert.equal(incremental.embedded.length, incremental.result.chunkCount - unchangedChunks);
    assert.equal(active.reads.vectorIds, unchangedChunks);

    // Same counts, ids, texts, metadata and vectors as the full re-index, in the same order.
    for (const key of ["sourceDocumentCount", "parsedSourceDocumentCount", "indexedFileCount", "chunkCount"] as const) {
      assert.equal(incremental.result[key], full.result[key], key);
    }
    assert.deepEqual(incremental.target.records, full.target.records);

    assert.deepEqual(incremental.plans.at(-1), { mode: "incremental", fullReason: null, reusedFileCount: 2, reusedChunkCount: unchangedChunks });
    const codes = events.map((event) => event.code);
    assert.ok(codes.indexOf("INDEX_MODE_SELECTED") < codes.indexOf("SOURCE_ANALYSIS_STARTED"));
    assert.ok(codes.includes("CHUNKS_REUSED"));
    assert.deepEqual(incremental.result.indexSettings, {
      chunkSize: 200,
      chunkOverlap: 20,
      distanceMetric: "l2",
      formatVersion: INDEX_FORMAT_VERSION,
      formatFingerprint: indexFormatFingerprint(),
      embeddingEndpoint: null,
    });
  });

  it("embeds nothing when no file changed", async () => {
    const source = path.join(dir, "unchanged");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 6));
    const collection = baseCollection(source);
    const first = await runBuild({ collection, version: "v1" });
    const second = await runBuild({ collection: indexedCollection(collection, "v1"), version: "v2", active: memoryStore(first.target.records) });
    assert.equal(second.result.mode, "incremental");
    assert.equal(second.embedded.length, 0);
    assert.equal(second.result.reusedChunkCount, first.result.chunkCount);
    assert.deepEqual(
      second.target.records.map(({ id, document, vector }) => ({ id, document, vector })),
      first.target.records.map(({ id, document, vector }) => ({ id, document, vector })),
    );
  });

  it("rebuilds everything when the active index cannot be read", async () => {
    const source = path.join(dir, "unreadable");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 3));
    const collection = baseCollection(source);
    const broken = memoryStore();
    broken.reader.listChunks = async () => {
      throw new Error("Chroma collection not found");
    };
    const run = await runBuild({ collection: indexedCollection(collection, "v1"), version: "v2", active: broken });
    assert.equal(run.result.mode, "full");
    assert.equal(run.result.fullReason, "active_index_unreadable");
    assert.equal(run.embedded.length, run.result.chunkCount);
  });

  it("stops while copying when the job is cancelled", async () => {
    const source = path.join(dir, "abort");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 200));
    const collection = baseCollection(source);
    const first = await runBuild({ collection, version: "v1" });
    assert.ok(first.result.chunkCount > 64, "needs more than one write slice");

    const controller = new AbortController();
    const active = memoryStore(first.target.records);
    const read = active.reader.getEmbeddings.bind(active.reader);
    active.reader.getEmbeddings = async (ids, signal) => {
      const vectors = await read(ids, signal);
      controller.abort();
      return vectors;
    };
    const deleted: string[] = [];
    await assert.rejects(
      runBuild({ collection: indexedCollection(collection, "v1"), version: "v2", active, signal: controller.signal, deleted }),
      /Build aborted/,
    );
    assert.deepEqual(deleted, ["rag_v2"], "the half-built version is deleted");
  });

  it("rebuilds everything when the active index lists fewer chunks than it holds", async () => {
    const source = path.join(dir, "incomplete");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 6));
    const collection = baseCollection(source);
    const first = await runBuild({ collection, version: "v1" });
    const active = memoryStore(first.target.records);
    const list = active.reader.listChunks.bind(active.reader);
    active.reader.listChunks = async (signal) => (await list(signal)).slice(1); // a page cut short
    const second = await runBuild({ collection: indexedCollection(collection, "v1"), version: "v2", active });
    assert.equal(second.result.mode, "full");
    assert.equal(second.result.fullReason, "active_index_incomplete");
    assert.equal(second.result.reusedChunkCount, 0);
    assert.equal(second.embedded.length, first.result.chunkCount, "everything embedded again");
    assert.equal(second.target.records.length, first.target.records.length);
  });

  it("falls back to embedding a copied chunk whose vector is missing", async () => {
    const source = path.join(dir, "missing-vector");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 4));
    const collection = baseCollection(source);
    const first = await runBuild({ collection, version: "v1" });
    const active = memoryStore(first.target.records);
    active.reader.getEmbeddings = async () => new Map();
    const second = await runBuild({ collection: indexedCollection(collection, "v1"), version: "v2", active });
    assert.equal(second.result.mode, "incremental");
    assert.equal(second.embedded.length, first.result.chunkCount);
    assert.deepEqual(second.target.records.map((record) => record.vector), first.target.records.map((record) => record.vector));
  });
});
