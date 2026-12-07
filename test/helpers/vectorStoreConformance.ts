import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { isVectorStoreError } from "../../src/vectorstores/errors.js";
import { referenceDistance } from "../../src/vectorstores/shared.js";
import type { ChunkMetadata, VectorDistanceMetric, VectorStore, VectorStoreChunk } from "../../src/vectorstores/types.js";

/**
 * The vector store contract as tests (see src/vectorstores/types.ts). Every adapter runs this same suite: the in-memory
 * store in `npm test`, the real databases in `npm run test:integration` against their containers. A store that fails it
 * must not be used: wrong distances silently change what a search returns.
 */

const DIMENSIONS = 8;
/** float32 storage and SIMD maths make tiny differences; anything bigger is a semantic error. */
const ABSOLUTE_TOLERANCE = 2e-4;
const RELATIVE_TOLERANCE = 2e-3;

function closeTo(actual: number, expected: number, message: string): void {
  const allowed = Math.max(ABSOLUTE_TOLERANCE, Math.abs(expected) * RELATIVE_TOLERANCE);
  assert.ok(Math.abs(actual - expected) <= allowed, `${message}: expected ${expected}, got ${actual}`);
}

/** Deterministic pseudo-random vectors (no Math.random: failures must reproduce). */
function vectorFor(seed: number, normalize: boolean): number[] {
  const vector: number[] = [];
  let state = (seed * 2654435761) >>> 0;
  for (let i = 0; i < DIMENSIONS; i++) {
    state = (state * 1664525 + 1013904223) >>> 0;
    vector.push(((state >>> 8) / 0xffffff) * 2 - 1);
  }
  if (!normalize) return vector.map((value) => value * 3);
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return vector.map((value) => value / norm);
}

/** Realistic physical name (dashes and digits as RAGStation makes them), unique per run and test. */
function indexName(suffix: string): string {
  const stamp = process.hrtime.bigint().toString(36);
  return `rag_default_conformance-0a1b2c3d4e_${stamp}_${suffix}`;
}

function chunk(i: number, normalize: boolean, overrides: Partial<VectorStoreChunk> = {}): VectorStoreChunk {
  const metadata: ChunkMetadata = {
    documentId: `file:3fa9c2b1d4e5:${i % 3}`,
    sourcePath: `/app/data/collections/conformance-0a1b2c3d4e/file-${i % 3}.md`,
    sourceType: "md",
    chunkIndex: i,
    pageNumber: i % 2 === 0 ? i + 1 : 2,
    score: 0.5 + i,
    isTable: i % 2 === 0,
    section: `Section ${i}`,
  };
  return {
    id: `file:3fa9c2b1d4e5:${i % 3}:${i}`,
    text: `Chunk number ${i} — çğıöşü “quotes” and 'apostrophes'`,
    vector: vectorFor(i + 1, normalize),
    metadata,
    ...overrides,
  };
}

async function expectKind(promise: Promise<unknown>, kinds: string[], message: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(isVectorStoreError(error), `${message}: expected a VectorStoreError, got ${String(error)}`);
    assert.ok(kinds.includes(error.kind), `${message}: expected kind ${kinds.join(" or ")}, got ${error.kind}`);
    return true;
  });
}

async function collect<T>(pages: AsyncIterable<T[]>): Promise<T[]> {
  const all: T[] = [];
  for await (const page of pages) all.push(...page);
  return all;
}

export type ConformanceOptions = {
  /** Skip the whole suite with this reason (e.g. the container is not configured). */
  skip?: string | false;
  /** Called after each write when the store needs time before reads (should be unnecessary: count must be exact). */
  settle?: () => Promise<void>;
};

export function describeVectorStoreConformance(
  label: string,
  makeStore: () => Promise<VectorStore> | VectorStore,
  options: ConformanceOptions = {},
): void {
  describe(`vector store conformance: ${label}`, { skip: options.skip || false }, () => {
    let store: VectorStore;
    const created: string[] = [];
    const settle = async () => { await options.settle?.(); };

    before(async () => {
      store = await makeStore();
    });

    after(async () => {
      if (!store) return;
      for (const name of created) await store.dropIndex(name).catch(() => undefined);
      await store.close?.();
    });

    async function createIndex(suffix: string, metric: VectorDistanceMetric): Promise<string> {
      const name = indexName(suffix);
      created.push(name);
      await store.createIndex({ name, metric, dimensions: DIMENSIONS });
      return name;
    }

    it("answers ping", async () => {
      const ping = await store.ping();
      assert.equal(typeof ping.latencyMs, "number");
    });

    it("never creates an index implicitly and reports a missing one as not_found", async () => {
      const name = indexName("missing");
      assert.equal(await store.hasIndex(name), false);
      await expectKind(store.count(name), ["not_found"], "count");
      await expectKind(store.upsert(name, [chunk(0, true)]), ["not_found"], "upsert");
      await expectKind(store.query(name, vectorFor(1, true), 3), ["not_found"], "query");
      await expectKind(store.getByIds(name, ["x"]), ["not_found"], "getByIds");
      await expectKind(store.deleteWhereEquals(name, "sourcePath", "/x"), ["not_found"], "deleteWhereEquals");
      await expectKind(collect(store.scan(name)), ["not_found"], "scan");
      assert.equal(await store.hasIndex(name), false, "no call may create the index");
    });

    it("creates, refuses a duplicate, and drops idempotently", async () => {
      const name = await createIndex("lifecycle", "l2");
      assert.equal(await store.hasIndex(name), true);
      assert.equal(await store.count(name), 0);
      await expectKind(store.createIndex({ name, metric: "l2", dimensions: DIMENSIONS }), ["already_exists"], "duplicate create");
      await store.dropIndex(name);
      assert.equal(await store.hasIndex(name), false);
      await store.dropIndex(name); // idempotent
    });

    for (const metric of ["l2", "cosine", "ip"] as const) {
      // ip is used with unit vectors (as the built-in model produces); l2 and cosine also with unnormalized ones.
      const normalize = metric === "ip";
      it(`stores chunks and returns Chroma-scale distances for "${metric}"`, async () => {
        const name = await createIndex(`metric_${metric}`, metric);
        const chunks = Array.from({ length: 12 }, (_, i) => chunk(i, normalize));
        await store.upsert(name, chunks);
        await settle();
        assert.equal(await store.count(name), 12, "count is exact after writes");

        const queryVector = vectorFor(101, normalize);
        const results = await store.query(name, queryVector, 5);
        assert.equal(results.length, 5, "topK is respected");
        const expected = chunks
          .map((c) => ({ id: c.id, distance: referenceDistance(metric, queryVector, c.vector) }))
          .sort((a, b) => a.distance - b.distance);
        for (let i = 0; i < results.length; i++) {
          if (i > 0) assert.ok(results[i].distance >= results[i - 1].distance - ABSOLUTE_TOLERANCE, "ascending distances");
          const reference = expected.find((e) => e.id === results[i].id);
          assert.ok(reference, `unknown id ${results[i].id}`);
          closeTo(results[i].distance, reference.distance, `distance of ${results[i].id}`);
        }
        assert.equal(results[0].id, expected[0].id, "nearest chunk first");
        // Hybrid search computes the distance of keyword-only hits from the stored vector: the same scale as query's.
        const stored = await store.getByIds(name, results.map((result) => result.id));
        for (const result of results) {
          const vector = stored.get(result.id)?.vector;
          assert.ok(vector, `getByIds returns the vector of ${result.id}`);
          closeTo(referenceDistance(metric, queryVector, vector), result.distance, `distance from the stored vector of ${result.id}`);
        }
        // The nearest of all is a chunk's own vector: distance ~0 for l2/cosine.
        const self = await store.query(name, chunks[4].vector, 1);
        assert.equal(self[0].id, chunks[4].id);
        if (metric !== "ip") closeTo(self[0].distance, 0, "distance to itself");
        assert.equal(self[0].text, chunks[4].text, "text comes back exactly");
      });
    }

    it("returns ids, texts, vectors and metadata exactly as written", async () => {
      const name = await createIndex("roundtrip", "l2");
      const chunks = Array.from({ length: 6 }, (_, i) => chunk(i, false));
      await store.upsert(name, chunks);
      await settle();
      const stored = await store.getByIds(name, [chunks[1].id, chunks[5].id, "file:000000000000:0:999"]);
      assert.equal(stored.size, 2, "unknown ids are absent");
      const one = stored.get(chunks[1].id);
      assert.ok(one, "id comes back exactly (colons included)");
      assert.equal(one.text, chunks[1].text);
      assert.ok(one.vector);
      assert.equal(one.vector.length, DIMENSIONS);
      one.vector.forEach((value, i) => closeTo(value, chunks[1].vector[i], `vector[${i}]`));
      assert.deepStrictEqual(one.metadata, chunks[1].metadata, "getByIds returns the metadata with its types");

      const listed = await collect(store.scan(name, { pageSize: 4 }));
      assert.deepEqual(listed.map((c) => c.id).sort(), chunks.map((c) => c.id).sort(), "scan lists every chunk once");
      const listedFirst = listed.find((c) => c.id === chunks[2].id);
      assert.ok(listedFirst);
      for (const [key, value] of Object.entries(chunks[2].metadata)) {
        assert.strictEqual(listedFirst.metadata[key], value, `metadata ${key} keeps its value and type`);
      }
      const matches = await store.query(name, chunks[2].vector, 1);
      assert.strictEqual(matches[0].metadata.chunkIndex, 2, "numbers stay numbers in query results");
      assert.strictEqual(matches[0].metadata.isTable, true, "booleans stay booleans");
    });

    it("pages a scan larger than one page", async () => {
      const name = await createIndex("scan", "cosine");
      const chunks = Array.from({ length: 23 }, (_, i) => chunk(i, false));
      await store.upsert(name, chunks);
      await settle();
      const pages: number[] = [];
      const ids: string[] = [];
      for await (const page of store.scan(name, { pageSize: 5 })) {
        pages.push(page.length);
        ids.push(...page.map((c) => c.id));
      }
      assert.ok(pages.length >= 2, "more than one page");
      assert.ok(pages.every((size) => size <= Math.max(5, store.limits.maxScanPage)), "pages respect the size");
      assert.equal(new Set(ids).size, 23, "no chunk listed twice");
    });

    it("replaces a chunk written again under the same id", async () => {
      const name = await createIndex("replace", "l2");
      await store.upsert(name, [chunk(0, false), chunk(1, false)]);
      await store.upsert(name, [chunk(0, false, { text: "replaced", vector: vectorFor(77, false) })]);
      await settle();
      assert.equal(await store.count(name), 2);
      const stored = await store.getByIds(name, [chunk(0, false).id]);
      assert.equal(stored.get(chunk(0, false).id)?.text, "replaced");
    });

    it("deletes by sourcePath and returns what it deleted", async () => {
      const name = await createIndex("delete", "l2");
      const chunks = Array.from({ length: 9 }, (_, i) => chunk(i, false));
      await store.upsert(name, chunks);
      await settle();
      const target = chunks[0].metadata.sourcePath as string;
      const expectedIds = chunks.filter((c) => c.metadata.sourcePath === target).map((c) => c.id).sort();
      const deleted = await store.deleteWhereEquals(name, "sourcePath", target);
      await settle();
      assert.deepEqual([...deleted.ids].sort(), expectedIds);
      assert.equal(deleted.metadatas.length, expectedIds.length);
      assert.ok(deleted.metadatas.every((m) => m.sourcePath === target));
      assert.equal(await store.count(name), 9 - expectedIds.length);
      const remaining = await store.query(name, chunks[0].vector, 9);
      assert.ok(remaining.every((r) => r.metadata.sourcePath !== target), "deleted chunks are gone from searches");
      const none = await store.deleteWhereEquals(name, "sourcePath", "/no/such/file.md");
      assert.deepEqual(none.ids, []);
    });

    it("keeps indexes apart", async () => {
      const a = await createIndex("apart_a", "l2");
      const b = await createIndex("apart_b", "l2");
      await store.upsert(a, [chunk(0, false)]);
      await settle();
      assert.equal(await store.count(a), 1);
      assert.equal(await store.count(b), 0);
      assert.deepEqual(await store.query(b, chunk(0, false).vector, 3), []);
    });

    it("writes a full batch of 64 chunks in one call", async () => {
      const name = await createIndex("batch", "cosine");
      const size = Math.min(64, store.limits.maxWriteBatch);
      await store.upsert(name, Array.from({ length: size }, (_, i) => chunk(i, false)));
      await settle();
      assert.equal(await store.count(name), size);
    });

    it("reports a query vector of the wrong length as dimension_mismatch", async () => {
      const name = await createIndex("dimensions", "l2");
      await store.upsert(name, [chunk(0, false)]);
      await settle();
      await expectKind(store.query(name, [0.1, 0.2, 0.3], 1), ["dimension_mismatch"], "query with 3 dimensions");
      await expectKind(
        store.upsert(name, [{ ...chunk(1, false), vector: [1, 2, 3] }]),
        ["dimension_mismatch", "invalid_request"],
        "upsert with 3 dimensions",
      );
    });
  });
}
