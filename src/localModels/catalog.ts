import { setAddedEmbeddingModels, type BuiltinEmbeddingModelSpec } from "../embeddings/models.js";
import { setAddedRerankModels, type BuiltinRerankModelSpec, DEFAULT_RERANK_MAX_LENGTH } from "../reranking/models.js";
import type { LocalModelRecord, LocalModelStore } from "./types.js";

/**
 * Puts the models an admin added next to the catalog in code, so the synchronous lookups everyone already uses
 * (getBuiltinEmbeddingModelSpec, builtinEmbeddingModelIds, and the rerank ones) see them. Called at start (server,
 * CLI indexer, eval) and after every add, state change and delete, like applySettings.
 */

export function embeddingSpecFromRecord(record: LocalModelRecord): BuiltinEmbeddingModelSpec {
  return {
    id: record.id,
    dtype: record.dtype,
    pooling: record.pooling ?? "mean",
    dimensions: record.dimensions ?? 0,
    queryPrefix: record.queryPrefix,
    documentPrefix: record.documentPrefix,
    requiredFiles: record.files,
    approxDownloadMb: record.sizeMb,
  };
}

export function rerankSpecFromRecord(record: LocalModelRecord): BuiltinRerankModelSpec {
  return {
    id: record.id,
    dtype: record.dtype,
    maxLength: record.maxLength ?? DEFAULT_RERANK_MAX_LENGTH,
    requiredFiles: record.files,
    approxDownloadMb: record.sizeMb,
  };
}

export function applyLocalModels(records: LocalModelRecord[]): void {
  setAddedEmbeddingModels(records
    .filter((record) => record.kind === "embedding")
    .map((record) => ({ spec: embeddingSpecFromRecord(record), ready: record.state === "ready" })));
  setAddedRerankModels(records
    .filter((record) => record.kind === "rerank")
    .map((record) => ({ spec: rerankSpecFromRecord(record), ready: record.state === "ready" })));
}

/** Reads the added models from the registry and applies them; a registry without the table adds none. */
export async function loadLocalModels(store: Partial<LocalModelStore>): Promise<LocalModelRecord[]> {
  const records = await store.listLocalModels?.() ?? [];
  applyLocalModels(records);
  return records;
}
