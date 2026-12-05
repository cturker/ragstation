import { Document } from "@langchain/core/documents";
import { ChromaClient } from "chromadb";
import type { ResolvedConfig } from "../config.js";
import { RagQueryError } from "../rag.js";
import { assertValidChromaCollectionName } from "./ids.js";
import { isTimeoutOrAbortError, withTimeoutAndAbort } from "../observability/timeout.js";

function chromaClientParams(runtimeConfig: ResolvedConfig) {
  const url = new URL(runtimeConfig.chromaUrl);
  return {
    host: url.hostname,
    port: Number.parseInt(url.port || (url.protocol === "https:" ? "443" : "80"), 10),
    ssl: url.protocol === "https:",
  };
}

export function buildCreateCollectionRequest(input: {
  name: string;
  chromaConfiguration: Record<string, unknown>;
}) {
  assertValidChromaCollectionName(input.name);

  return {
    name: input.name,
    embeddingFunction: null as any,
    configuration: input.chromaConfiguration,
  };
}

export function normalizeChromaCollectionConfiguration(input: {
  distanceMetric: "l2" | "cosine" | "ip";
  chromaConfiguration?: Record<string, unknown>;
}): Record<string, unknown> {
  const normalized = isRecord(input.chromaConfiguration) ? { ...input.chromaConfiguration } : {};
  const existingHnsw = isRecord(normalized.hnsw) ? normalized.hnsw : {};

  return {
    ...normalized,
    hnsw: {
      ...existingHnsw,
      space: input.distanceMetric,
    },
  };
}

/** The distance metric (hnsw space) of a Chroma collection configuration; null when it names none. */
export function distanceMetricOf(chromaConfiguration: Record<string, unknown> | null | undefined): "l2" | "cosine" | "ip" | null {
  const hnsw = isRecord(chromaConfiguration) && isRecord(chromaConfiguration.hnsw) ? chromaConfiguration.hnsw : null;
  const space = hnsw?.space;
  return space === "l2" || space === "cosine" || space === "ip" ? space : null;
}

export async function createPhysicalChromaCollection(input: {
  name: string;
  distanceMetric: "l2" | "cosine" | "ip";
  chromaConfiguration?: Record<string, unknown>;
  runtimeConfig: ResolvedConfig;
}): Promise<void> {
  const client = new ChromaClient(chromaClientParams(input.runtimeConfig));

  const chromaConfiguration = normalizeChromaCollectionConfiguration({
    distanceMetric: input.distanceMetric,
    chromaConfiguration: input.chromaConfiguration,
  });

  const req = buildCreateCollectionRequest({ name: input.name, chromaConfiguration });

  await client.createCollection(req);
}

export async function assertChromaCollectionReadable(input: {
  name: string;
  runtimeConfig: ResolvedConfig;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
}): Promise<{ count: number }> {
  const client = new ChromaClient(chromaClientParams(input.runtimeConfig));
  const timeoutMs = input.timeoutMs ?? input.runtimeConfig.readyTimeoutMs;

  try {
    const collection = await withTimeoutAndAbort({
      promise: client.getCollection({ name: input.name }),
      timeoutMs,
      label: `Chroma getCollection ${input.name}`,
      abortSignal: input.abortSignal,
    });
    const count = await withTimeoutAndAbort({
      promise: collection.count(),
      timeoutMs,
      label: `Chroma count ${input.name}`,
      abortSignal: input.abortSignal,
    });
    return { count };
  } catch (error) {
    if (isChromaNotFoundError(error)) {
      throw new RagQueryError("COLLECTION_NOT_FOUND", `Chroma collection not found: ${input.name}`, 404);
    }
    if (isTimeoutOrAbortError(error)) {
      throw new RagQueryError(
        "COLLECTION_STORAGE_INCONSISTENT",
        `Chroma collection readability check timed out or was aborted for ${input.name}.`,
        503,
        { physicalCollection: input.name },
      );
    }
    throw error;
  }
}

/**
 * True only when Chroma says the collection does not exist: its client's ChromaNotFoundError (HTTP 404), or the
 * "Collection [...] does not exist" / "collection not found" messages some Chroma versions send with a 400. Never a bare "404" substring:
 * physical collection names contain digits, so an unrelated error that echoes the name must not count as "gone".
 */
export function isChromaNotFoundError(error: unknown): boolean {
  if (error instanceof Error && error.name === "ChromaNotFoundError") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /\bcollection\b.*\b(does not exists?|not found)\b/i.test(message) || /requested resource could not be found/i.test(message);
}

export async function deletePhysicalChromaCollection(input: {
  name: string;
  runtimeConfig: ResolvedConfig;
}): Promise<void> {
  const client = new ChromaClient(chromaClientParams(input.runtimeConfig));

  try {
    await client.deleteCollection({ name: input.name });
  } catch (error) {
    if (!isChromaNotFoundError(error)) throw error;
  }
}

/**
 * Removes every chunk of one source file from a physical collection (chunks carry the file's absolute
 * path in metadata.sourcePath). Returns how many chunks and loaded documents were removed.
 */
export async function deleteSourceChunks(input: {
  name: string;
  sourcePath: string;
  runtimeConfig: ResolvedConfig;
}): Promise<{ chunkCount: number; documentCount: number }> {
  const client = new ChromaClient(chromaClientParams(input.runtimeConfig));
  const timeoutMs = input.runtimeConfig.readyTimeoutMs;
  const collection = await withTimeoutAndAbort({
    promise: client.getCollection({ name: input.name }),
    timeoutMs,
    label: `Chroma getCollection ${input.name}`,
  });
  const existing = await withTimeoutAndAbort({
    promise: collection.get({ where: { sourcePath: input.sourcePath }, include: ["metadatas" as any] }),
    timeoutMs,
    label: `Chroma get chunks of ${input.sourcePath}`,
  });
  if (existing.ids.length === 0) return { chunkCount: 0, documentCount: 0 };

  const documentIds = new Set(
    (existing.metadatas ?? [])
      .map((metadata) => (metadata as Record<string, unknown> | null)?.documentId)
      .filter((documentId): documentId is string => typeof documentId === "string"),
  );
  await withTimeoutAndAbort({
    promise: collection.delete({ ids: existing.ids }),
    timeoutMs,
    label: `Chroma delete chunks of ${input.sourcePath}`,
  });
  return { chunkCount: existing.ids.length, documentCount: documentIds.size };
}

/** Key of the vector distance on the documents `queryChunksByIds` returns (never leaves the search). */
export const CHUNK_DISTANCE_KEY = "__distance";

/**
 * Loads the chunks with these ids from a physical collection, with their distance to the query vector (hybrid search:
 * keyword hits that the vector search did not return). Ids that do not exist are left out; the order is Chroma's.
 * Each Document has `id` = the Chroma id, `pageContent` = the chunk text and `metadata` = the stored metadata plus
 * the distance in `metadata.__distance` (CHUNK_DISTANCE_KEY).
 */
export async function queryChunksByIds(input: {
  collectionName: string;
  queryVector: number[];
  ids: string[];
  runtimeConfig: ResolvedConfig;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<Document[]> {
  if (input.ids.length === 0) return [];
  const client = new ChromaClient(chromaClientParams(input.runtimeConfig));
  const timeoutMs = input.timeoutMs ?? input.runtimeConfig.ragTimeoutMs;
  const collection = await withTimeoutAndAbort({
    promise: client.getCollection({ name: input.collectionName }),
    timeoutMs,
    label: `Chroma getCollection ${input.collectionName}`,
    abortSignal: input.signal,
  });
  const queryIds = (ids: string[]) => withTimeoutAndAbort({
    promise: collection.query({
      queryEmbeddings: [input.queryVector],
      ids,
      nResults: ids.length,
      include: ["documents", "metadatas", "distances"] as any,
    }),
    timeoutMs,
    label: `Chroma query chunks by id in ${input.collectionName}`,
    abortSignal: input.signal,
  });
  let result: Awaited<ReturnType<typeof queryIds>>;
  try {
    result = await queryIds(input.ids);
  } catch (error) {
    // Chroma (1.5) refuses the whole query when one id is not in the collection ("Error finding id"), for example a
    // keyword row of a file deleted a moment ago. Then ask which ids exist and query those once more.
    if (isTimeoutOrAbortError(error) || !/finding id/i.test(error instanceof Error ? error.message : String(error))) throw error;
    const existing = await withTimeoutAndAbort({
      promise: collection.get({ ids: input.ids, include: [] as any }),
      timeoutMs,
      label: `Chroma get chunk ids in ${input.collectionName}`,
      abortSignal: input.signal,
    });
    if (existing.ids.length === 0) return [];
    result = await queryIds(existing.ids);
  }
  const ids = result.ids[0] ?? [];
  const documents = result.documents?.[0] ?? [];
  const metadatas = result.metadatas?.[0] ?? [];
  const distances = result.distances?.[0] ?? [];
  const docs: Document[] = [];
  ids.forEach((id, index) => {
    const distance = distances[index];
    if (typeof distance !== "number") return;
    docs.push(new Document({
      id,
      pageContent: documents[index] ?? "",
      metadata: { ...(metadatas[index] ?? {}), [CHUNK_DISTANCE_KEY]: distance },
    }));
  });
  return docs;
}

/**
 * Loads the chunks with these chunkIndex values from a physical collection (any file; the caller keeps those of the
 * right file): text and stored metadata, no vectors. chunkIndex is unique within a physical collection.
 */
export async function getChunksByIndexes(input: {
  collectionName: string;
  chunkIndexes: number[];
  runtimeConfig: ResolvedConfig;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<Document[]> {
  if (input.chunkIndexes.length === 0) return [];
  const client = new ChromaClient(chromaClientParams(input.runtimeConfig));
  const timeoutMs = input.timeoutMs ?? input.runtimeConfig.ragTimeoutMs;
  const collection = await withTimeoutAndAbort({
    promise: client.getCollection({ name: input.collectionName }),
    timeoutMs,
    label: `Chroma getCollection ${input.collectionName}`,
    abortSignal: input.signal,
  });
  const result = await withTimeoutAndAbort({
    promise: collection.get({
      where: { chunkIndex: { $in: input.chunkIndexes } } as any,
      include: ["documents", "metadatas"] as any,
    }),
    timeoutMs,
    label: `Chroma get neighbouring chunks in ${input.collectionName}`,
    abortSignal: input.signal,
  });
  return result.ids.map((id, index) => new Document({
    id,
    pageContent: result.documents?.[index] ?? "",
    metadata: { ...((result.metadatas?.[index] ?? {}) as Record<string, unknown>) },
  }));
}

/** One stored chunk of an index, as listed for an incremental re-index: id and metadata only (no text, no vector). */
export type IndexedChunk = {
  id: string;
  metadata: Record<string, string | number | boolean | null>;
};

/** The stored text and vector of one chunk; null when Chroma has none for it. */
export type StoredChunk = { document: string | null; embedding: number[] | null };

/** Reads an existing (active) physical collection, for an incremental re-index. */
export type ActiveIndexReader = {
  /**
   * Every chunk's id and metadata, read in pages. No texts and no vectors, so listing a large index stays small;
   * those are read per write slice with getChunks.
   */
  listChunks(signal?: AbortSignal): Promise<IndexedChunk[]>;
  /** How many chunks the index holds (Chroma count), to check that the listing is complete. */
  count?(signal?: AbortSignal): Promise<number>;
  /** The stored text and vector of these chunk ids; ids that are not stored are missing from the map. */
  getChunks(ids: string[], signal?: AbortSignal): Promise<Map<string, StoredChunk>>;
};

/** Chunks read per Chroma `get` while listing an index. */
const INDEX_READ_PAGE_SIZE = 1000;

export function createChromaIndexReader(input: {
  name: string;
  runtimeConfig: ResolvedConfig;
  /** Tests pass a fake; defaults to a client for runtimeConfig. */
  client?: Pick<ChromaClient, "getCollection">;
}): ActiveIndexReader {
  const client = input.client ?? new ChromaClient(chromaClientParams(input.runtimeConfig));
  const timeoutMs = input.runtimeConfig.readyTimeoutMs;
  let collectionPromise: ReturnType<ChromaClient["getCollection"]> | null = null;
  const getCollection = (signal?: AbortSignal) => {
    collectionPromise ??= client.getCollection({ name: input.name });
    return withTimeoutAndAbort({
      promise: collectionPromise,
      timeoutMs,
      label: `Chroma getCollection ${input.name}`,
      abortSignal: signal,
    });
  };

  return {
    async listChunks(signal) {
      const collection = await getCollection(signal);
      const chunks: IndexedChunk[] = [];
      for (let offset = 0; ; offset += INDEX_READ_PAGE_SIZE) {
        const page = await withTimeoutAndAbort({
          promise: collection.get({ include: ["metadatas" as any], limit: INDEX_READ_PAGE_SIZE, offset }),
          timeoutMs,
          label: `Chroma get chunks of ${input.name}`,
          abortSignal: signal,
        });
        page.ids.forEach((id, index) => {
          chunks.push({ id, metadata: (page.metadatas?.[index] ?? {}) as IndexedChunk["metadata"] });
        });
        if (page.ids.length < INDEX_READ_PAGE_SIZE) return chunks;
      }
    },
    async count(signal) {
      const collection = await getCollection(signal);
      return withTimeoutAndAbort({
        promise: collection.count(),
        timeoutMs,
        label: `Chroma count of ${input.name}`,
        abortSignal: signal,
      });
    },
    async getChunks(ids, signal) {
      const stored = new Map<string, StoredChunk>();
      if (ids.length === 0) return stored;
      const collection = await getCollection(signal);
      const page = await withTimeoutAndAbort({
        promise: collection.get({ ids, include: ["documents" as any, "embeddings" as any] }),
        timeoutMs,
        label: `Chroma get chunks by id of ${input.name}`,
        abortSignal: signal,
      });
      page.ids.forEach((id, index) => {
        const document = page.documents?.[index];
        const vector = page.embeddings?.[index];
        stored.set(id, {
          document: typeof document === "string" ? document : null,
          embedding: vector ? Array.from(vector as ArrayLike<number>) : null,
        });
      });
      return stored;
    },
  };
}

export async function listPhysicalChromaCollections(runtimeConfig: ResolvedConfig): Promise<{ name: string }[]> {
  const client = new ChromaClient(chromaClientParams(runtimeConfig));
  const collections = await client.listCollections();

  // Depending on chroma client version, listCollections might return an array of strings or objects
  if (collections.length > 0 && typeof collections[0] === "string") {
    return (collections as unknown as string[]).map((name) => ({ name }));
  }

  return (collections as unknown as Array<{ name: string }>).map((c) => ({ name: c.name }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
