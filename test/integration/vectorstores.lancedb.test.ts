import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { isVectorStoreError } from "../../src/vectorstores/errors.js";
import { createLanceDbVectorStore } from "../../src/vectorstores/lancedb.js";
import type { VectorStoreChunk } from "../../src/vectorstores/types.js";
import { describeVectorStoreConformance } from "../helpers/vectorStoreConformance.js";

// Embedded LanceDB needs no server: each run gets its own temporary folder.
const root = mkdtempSync(join(tmpdir(), "ragstation-lancedb-"));
after(() => rmSync(root, { recursive: true, force: true }));

describeVectorStoreConformance("lancedb (embedded)", () => createLanceDbVectorStore({ uri: join(root, "conformance") }));

describe("lancedb adapter", () => {
  const store = createLanceDbVectorStore({ uri: join(root, "adapter") });
  after(() => store.close?.());

  const chunk = (i: number, sourcePath: string): VectorStoreChunk => ({
    id: `file:0a1b2c3d4e5f:0:${i}`,
    text: `chunk ${i}`,
    vector: [i, 1, 0.5, -1],
    metadata: { sourcePath, chunkIndex: i },
  });

  it("needs the vector length to create an index", async () => {
    const name = "rag_default_no-dimensions-0a1b2c3d4e_v1";
    await assert.rejects(store.createIndex({ name, metric: "l2" }), (error) => isVectorStoreError(error, "invalid_request"));
    assert.equal(await store.hasIndex(name), false);
  });

  it("matches quotes and backslashes in a path literally when deleting", async () => {
    const name = "rag_default_quotes-0a1b2c3d4e_v1";
    await store.createIndex({ name, metric: "l2", dimensions: 4 });
    const tricky = "/data/it's a \\ file.md";
    await store.upsert(name, [chunk(0, tricky), chunk(1, "/data/other.md"), chunk(2, "/data/it")]);
    const injected = await store.deleteWhereEquals(name, "sourcePath", "x' OR '1'='1");
    assert.deepEqual(injected.ids, [], "a quote in the value cannot widen the filter");
    assert.equal(await store.count(name), 3);
    const deleted = await store.deleteWhereEquals(name, "sourcePath", tricky);
    assert.deepEqual(deleted.ids, [chunk(0, tricky).id]);
    assert.equal(await store.count(name), 2);
  });

  it("keeps every write when several run at once on one index", async () => {
    const name = "rag_default_parallel-0a1b2c3d4e_v1";
    await store.createIndex({ name, metric: "cosine", dimensions: 4 });
    await Promise.all(
      Array.from({ length: 8 }, (_, batch) =>
        store.upsert(name, Array.from({ length: 10 }, (_, i) => chunk(batch * 10 + i + 1, `/data/${batch}.md`)))),
    );
    assert.equal(await store.count(name), 80);
  });
});
