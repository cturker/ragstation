import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import Database from "better-sqlite3";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import type { CollectionRegistry } from "../src/collections/types.js";
import type { RequestContext } from "../src/http/requestContext.js";

const context: RequestContext = { tenantId: "default", userId: "test", requestId: "req-last-release" };

/** Columns this version added; a registry created by the last release (main) does not have them. */
const ADDED_COLUMNS: Array<[table: string, column: string]> = [
  ["index_jobs", "requested_mode"],
  ["index_jobs", "index_mode"],
  ["index_jobs", "full_reason"],
  ["index_jobs", "reused_file_count"],
  ["index_jobs", "reused_chunk_count"],
  ["embedding_services", "max_parallel_requests"],
  ["chat_services", "max_parallel_requests"],
];

function columnsOf(dbPath: string, table: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name);
  } finally {
    db.close();
  }
}

describe("a registry created by the last release", () => {
  let tempDir: string | undefined;

  after(async () => {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it("opens, gains the new columns and runs a re-index job and services without SQL errors", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "rag-last-release-"));
    const dbPath = path.join(tempDir, "registry.sqlite");

    // Build today's schema, then remove what this version added: the registry the last release left behind.
    const fresh = createSqliteCollectionRegistry({ dbPath });
    const serverCollection = await fresh.createCollection(context, {
      displayName: "On the server service",
      sourcePath: "data/sample",
      embeddingProvider: "openai-compatible",
      embeddingServiceId: "server",
      embeddingModel: "bge-m3",
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });
    fresh.close?.();
    const old = new Database(dbPath);
    // The last release stored no id for a collection on the "server" embedding service.
    old.prepare("UPDATE collections SET embedding_service_id = NULL, active_embedding_provider = 'openai-compatible', active_embedding_service_id = NULL WHERE id = ?").run(serverCollection.id);
    for (const [table, column] of ADDED_COLUMNS) old.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    old.close();
    for (const [table, column] of ADDED_COLUMNS) assert.equal(columnsOf(dbPath, table).includes(column), false);

    const registry: CollectionRegistry = createSqliteCollectionRegistry({ dbPath });
    try {
      for (const [table, column] of ADDED_COLUMNS) assert.ok(columnsOf(dbPath, table).includes(column), `${table}.${column}`);

      const migrated = await registry.getVisibleCollection(context, serverCollection.id);
      assert.equal(migrated?.embeddingServiceId, "server");
      assert.equal(migrated?.activeEmbeddingServiceId, "server");

      const collection = await registry.createCollection(context, {
        displayName: "Old registry",
        sourcePath: "data/sample",
        embeddingModel: "onnx-community/embeddinggemma-2-ONNX",
        distanceMetric: "l2",
        chunkSize: 500,
        chunkOverlap: 50,
        retrievalK: 5,
        retrievalDistanceThreshold: 1,
      });
      const job = await registry.beginIndexJob(context, collection.id, { mode: "auto" });
      assert.equal(job.requestedMode, "auto");
      const running = await registry.markIndexJobRunning(job.id);
      await registry.recordIndexJobPlan!(job.id, { mode: "incremental", fullReason: null, reusedFileCount: 2, reusedChunkCount: 7 });
      await registry.createPhysicalCollectionRecord({
        name: running.targetPhysicalCollection,
        tenantId: running.tenantId,
        collectionId: collection.id,
        version: running.targetVersion,
        chromaConfiguration: running.targetChromaConfiguration,
      });
      const completed = await registry.completeIndexJob(job.id, {
        indexedFileCount: 2,
        documentCount: 2,
        chunkCount: 7,
        activePhysicalCollection: running.targetPhysicalCollection,
        activeVersion: running.targetVersion,
        retentionMs: 60_000,
      });
      assert.equal(completed.status, "succeeded");
      assert.equal(completed.mode, "incremental");
      assert.equal(completed.reusedChunkCount, 7);

      const embeddingService = await registry.createEmbeddingService(context, { displayName: "E", baseUrl: "http://e.test/v1" });
      assert.equal(embeddingService.maxParallelRequests, 1);
      const chatService = await registry.createChatService(context, { displayName: "C", baseUrl: "http://c.test/v1" });
      assert.equal(chatService.maxParallelRequests, 1);
    } finally {
      registry.close?.();
    }
  });
});
