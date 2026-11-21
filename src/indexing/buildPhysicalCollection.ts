import { analyzeIndexingSource, sourceScanExcludes } from "../ingestion/pipeline.js";
import { getSharedParser, type SourceParser } from "../ingestion/parsingWorkerHost.js";
import { createPhysicalChromaCollection, assertChromaCollectionReadable, deletePhysicalChromaCollection } from "../collections/chromaCollections.js";
import { createVectorStore } from "../rag.js";
import type { CreateIndexJobEventInput, RagCollection } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { documentEmbeddingBatchSize, embedDocumentBatch, getEmbeddings, type EmbeddingTarget } from "../embeddings/index.js";
import { emitOperationalLog, type OperationalLogSink } from "../observability/logger.js";
import type { Document } from "@langchain/core/documents";

const JOB_PHASE_COUNT = 6;
/** Chunks embedded and then written together in step 5 (a slice is written only once it is fully embedded). */
export const WRITE_SLICE_SIZE = 64;
/** Step 5 progress events: at most one per this many ms, unless progress grew by PROGRESS_EVENT_MIN_GROWTH of the total. */
export const PROGRESS_EVENT_MIN_INTERVAL_MS = 2000;
export const PROGRESS_EVENT_MIN_GROWTH = 0.05;

export function addMetadataToChunks(
  chunks: Document[],
  collection: RagCollection,
  targetPhysicalCollection: string,
  targetVersion: string,
): Document[] {
  return chunks.map((chunk, chunkIndex) => {
    chunk.metadata = {
      ...chunk.metadata,
      chunkIndex,
      collectionId: collection.id,
      collectionVersion: targetVersion,
      physicalCollection: targetPhysicalCollection,
    };
    return chunk;
  });
}

export async function buildPhysicalCollection(input: {
  collection: RagCollection;
  /** The resolved embedding of the job (with its service connection); defaults to the collection's provider/model. */
  embeddingTarget?: EmbeddingTarget;
  targetPhysicalCollection: string;
  targetVersion: string;
  runtimeConfig: ResolvedConfig;
  signal?: AbortSignal;
  jobId?: string;
  log?: (message: string) => void;
  logEvent?: OperationalLogSink;
  onEvent?: (event: CreateIndexJobEventInput) => Promise<void> | void;
  deps?: {
    analyzeIndexingSource?: typeof analyzeIndexingSource;
    createPhysicalChromaCollection?: typeof createPhysicalChromaCollection;
    assertChromaCollectionReadable?: typeof assertChromaCollectionReadable;
    deletePhysicalChromaCollection?: typeof deletePhysicalChromaCollection;
    createVectorStore?: typeof createVectorStore;
    /** The embeddings the build embeds chunks with (same target as the vector store). */
    getEmbeddings?: typeof getEmbeddings;
    /** Clock for the progress throttle (ms); defaults to Date.now. */
    now?: () => number;
    /** Reads files and chunks documents; defaults to the shared parsing worker (tests may pass inProcessParser). */
    parser?: SourceParser;
    splitDocuments?: (documents: Document[], options: { chunkSize: number; chunkOverlap: number }) => Promise<Document[]>;
  };
}): Promise<{
  sourceDocumentCount: number;
  parsedSourceDocumentCount: number;
  /** Files with indexable content (parsedSourceDocumentCount counts loaded parts: a PDF gives one per page). */
  indexedFileCount: number;
  chunkCount: number;
}> {
  const { collection, targetPhysicalCollection, targetVersion, runtimeConfig, signal } = input;
  const log = input.log ?? console.log;
  const deps = input.deps ?? {};
  const startedAt = Date.now();
  const loadSource = deps.analyzeIndexingSource ?? analyzeIndexingSource;
  const createCollection = deps.createPhysicalChromaCollection ?? createPhysicalChromaCollection;
  const assertReadable = deps.assertChromaCollectionReadable ?? assertChromaCollectionReadable;
  const deleteCollection = deps.deletePhysicalChromaCollection ?? deletePhysicalChromaCollection;
  const vectorStoreFactory = deps.createVectorStore ?? createVectorStore;
  const embeddingsFactory = deps.getEmbeddings ?? getEmbeddings;
  const now = deps.now ?? Date.now;
  // File reading, hashing and chunking run in a worker thread (a large PDF would otherwise stop the HTTP server).
  const parser = deps.parser ?? getSharedParser();
  const splitDocuments = deps.splitDocuments ?? ((documents: Document[], options: { chunkSize: number; chunkOverlap: number }) => (
    parser.splitDocuments(documents, options)
  ));
  const onEvent = input.onEvent;

  emitOperationalLog(input.logEvent, {
    tenantId: collection.tenantId,
    collectionId: collection.id,
    physicalCollection: targetPhysicalCollection,
    jobId: input.jobId,
    operation: "index_build",
    status: "started",
    details: {
      targetVersion,
    },
  });

  try {
    if (signal?.aborted) throw new Error("Build aborted");
    log(`Creating physical collection "${targetPhysicalCollection}" (version: ${targetVersion})`);
    await onEvent?.({
      status: "running",
      stage: "preparing_target",
      code: "PHYSICAL_COLLECTION_CREATING",
      message: "Creating the new index version in the vector store.",
      details: {
        targetPhysicalCollection,
        targetVersion,
      },
      progress: {
        phase: 2,
        phaseCount: JOB_PHASE_COUNT,
      },
    });
    const chromaConfiguration = collection.chromaCollectionConfiguration ?? {
      hnsw: {
        space: collection.distanceMetric,
      },
    };

    await createCollection({
      name: targetPhysicalCollection,
      distanceMetric: collection.distanceMetric,
      chromaConfiguration,
      runtimeConfig,
    });

    if (signal?.aborted) throw new Error("Build aborted");
    log(`Analyzing indexing source from ${collection.sourcePath}`);
    await onEvent?.({
      status: "running",
      stage: "loading_source",
      code: "SOURCE_ANALYSIS_STARTED",
      message: "Analyzing indexing source.",
      details: {
        sourcePath: collection.sourcePath,
      },
      progress: {
        phase: 3,
        phaseCount: JOB_PHASE_COUNT,
      },
    });
    const analysis = await loadSource({
      sourcePath: collection.sourcePath,
      logEvent: input.logEvent,
      ...sourceScanExcludes(runtimeConfig),
      loadFile: (file) => parser.loadFile(file),
      signal,
    });
    await onEvent?.({
      status: "running",
      stage: "loading_source",
      code: "SOURCE_ANALYSIS_COMPLETED",
      message: "Indexing source analysis completed.",
      details: {
        fileCount: analysis.fileCount,
        indexedFileCount: analysis.sourceFiles.length,
        parsedSourceDocumentCount: analysis.loadedDocumentCount,
        unsupportedFileCount: analysis.unsupportedFiles.length,
      },
      progress: {
        phase: 3,
        phaseCount: JOB_PHASE_COUNT,
        itemsCompleted: analysis.loadedDocumentCount,
        unit: "documents",
      },
    });

    const documents = analysis.documents;

    if (documents.length === 0) {
      throw new Error(`No indexable documents found in ${collection.sourcePath}. To prevent empty collections, build is aborted.`);
    }

    if (signal?.aborted) throw new Error("Build aborted");
    log(`Loaded ${documents.length} indexable documents from ${analysis.loadedDocumentCount} parsed source documents`);
    await onEvent?.({
      status: "running",
      stage: "chunking",
      code: "CHUNKING_STARTED",
      message: "Splitting parsed documents into chunks.",
      details: {
        indexedFileCount: analysis.sourceFiles.length,
        documentCount: documents.length,
      },
      progress: {
        phase: 4,
        phaseCount: JOB_PHASE_COUNT,
        itemsCompleted: documents.length,
        itemsTotal: documents.length,
        unit: "documents",
      },
    });

    const chunks = await splitDocuments(documents, {
      chunkSize: collection.chunkSize,
      chunkOverlap: collection.chunkOverlap,
    });
    const indexedChunks = addMetadataToChunks(
      chunks,
      collection,
      targetPhysicalCollection,
      targetVersion,
    );

    if (indexedChunks.length === 0) {
      throw new Error(`No indexable chunks produced from ${documents.length} documents. To prevent empty collections, build is aborted.`);
    }

    await onEvent?.({
      status: "running",
      stage: "chunking",
      code: "CHUNKING_COMPLETED",
      message: "Chunking completed.",
      details: {
        indexedFileCount: analysis.sourceFiles.length,
        documentCount: documents.length,
        chunkCount: indexedChunks.length,
        chunkSize: collection.chunkSize,
        chunkOverlap: collection.chunkOverlap,
      },
      progress: {
        phase: 4,
        phaseCount: JOB_PHASE_COUNT,
        itemsCompleted: indexedChunks.length,
        itemsTotal: indexedChunks.length,
        unit: "chunks",
      },
    });

    if (signal?.aborted) throw new Error("Build aborted");
    log(`Split documents into ${indexedChunks.length} chunks. Indexing into Chroma...`);
    await onEvent?.({
      status: "running",
      stage: "indexing",
      code: "VECTOR_INDEXING_STARTED",
      message: "Embedding chunks and writing them into the vector store.",
      details: {
        chunkCount: indexedChunks.length,
        targetPhysicalCollection,
      },
      progress: {
        phase: 5,
        phaseCount: JOB_PHASE_COUNT,
        itemsCompleted: 0,
        itemsTotal: indexedChunks.length,
        unit: "chunks",
      },
    });

    const vectorStore = vectorStoreFactory({
      collectionName: targetPhysicalCollection,
      runtimeConfig,
      embeddingProvider: collection.embeddingProvider,
      embeddingModel: collection.embeddingModel,
      embeddingTarget: input.embeddingTarget,
    });

    // The build embeds the chunks itself (the same instance and target the vector store uses), so it can report
    // progress while a slow model works. Per slice of WRITE_SLICE_SIZE chunks: embed in groups of the provider's
    // batch size, then write the vectors. Same chunks, ids, order and stored vectors as vectorStore.addDocuments.
    const embeddingTarget: EmbeddingTarget = input.embeddingTarget
      ?? { provider: collection.embeddingProvider, model: collection.embeddingModel };
    const embeddings = embeddingsFactory(runtimeConfig, embeddingTarget);
    const groupSize = documentEmbeddingBatchSize(embeddingTarget.provider);
    const total = indexedChunks.length;

    // Throttle: an event only when 2 s passed since the previous progress event of this step, or progress grew by
    // 5% of the total since then. Never for the final chunk (VECTOR_INDEXING_COMPLETED covers it).
    let lastEventAt = now();
    let lastEventCount = 0;
    const reportProgress = async (code: "CHUNKS_EMBEDDED" | "CHUNKS_WRITTEN", count: number) => {
      if (count >= total) return;
      const at = now();
      if (at - lastEventAt < PROGRESS_EVENT_MIN_INTERVAL_MS && count - lastEventCount < total * PROGRESS_EVENT_MIN_GROWTH) return;
      lastEventAt = at;
      lastEventCount = count;
      const embedding = code === "CHUNKS_EMBEDDED";
      await onEvent?.({
        status: "running",
        stage: "indexing",
        code,
        message: embedding
          ? `Embedding chunks (${count} of ${total}).`
          : `Writing chunks into the vector store (${count} of ${total}).`,
        details: embedding
          ? { chunkCount: total, chunksEmbedded: count }
          : { chunkCount: total, chunksWritten: count },
        progress: {
          phase: 5,
          phaseCount: JOB_PHASE_COUNT,
          itemsCompleted: count,
          itemsTotal: total,
          unit: "chunks",
        },
      });
    };

    for (let start = 0; start < total; start += WRITE_SLICE_SIZE) {
      if (signal?.aborted) throw new Error("Build aborted");
      const slice = indexedChunks.slice(start, start + WRITE_SLICE_SIZE);
      const vectors: number[][] = [];
      for (let groupStart = 0; groupStart < slice.length; groupStart += groupSize) {
        const group = slice.slice(groupStart, groupStart + groupSize);
        // Through the model's scheduler: batches of concurrent jobs take turns, searches go first, and a cancelled
        // job's waiting batch leaves the queue.
        vectors.push(...await embedDocumentBatch(embeddings, group.map((chunk) => chunk.pageContent), { jobId: input.jobId, signal }));
        if (signal?.aborted) throw new Error("Build aborted");
        await reportProgress("CHUNKS_EMBEDDED", start + vectors.length);
      }
      if (signal?.aborted) throw new Error("Build aborted");
      await vectorStore.addVectors(vectors, slice, {
        ids: slice.map((chunk) => `${chunk.metadata.documentId}:${chunk.metadata.chunkIndex}`),
      });
      // The slice is fully embedded, so the written count equals the embedded count (percent never goes back).
      await reportProgress("CHUNKS_WRITTEN", start + slice.length);
    }
    await onEvent?.({
      status: "running",
      stage: "indexing",
      code: "VECTOR_INDEXING_COMPLETED",
      message: "Chunk indexing completed.",
      details: {
        chunkCount: indexedChunks.length,
      },
      progress: {
        phase: 5,
        phaseCount: JOB_PHASE_COUNT,
        itemsCompleted: indexedChunks.length,
        itemsTotal: indexedChunks.length,
        unit: "chunks",
      },
    });

    if (signal?.aborted) throw new Error("Build aborted");
    log(`Verifying readability of physical collection "${targetPhysicalCollection}"`);
    await onEvent?.({
      status: "running",
      stage: "verifying",
      code: "READABILITY_CHECK_STARTED",
      message: "Checking that the new index version can be read.",
      details: {
        targetPhysicalCollection,
      },
      progress: {
        phase: 6,
        phaseCount: JOB_PHASE_COUNT,
      },
    });
    await assertReadable({
      name: targetPhysicalCollection,
      runtimeConfig,
      abortSignal: signal,
      timeoutMs: runtimeConfig.readyTimeoutMs,
    });
    await onEvent?.({
      status: "running",
      stage: "verifying",
      code: "READABILITY_CHECK_COMPLETED",
      message: "The new index version can be read.",
      details: {
        targetPhysicalCollection,
      },
      progress: {
        phase: 6,
        phaseCount: JOB_PHASE_COUNT,
      },
    });

    const output = {
      sourceDocumentCount: documents.length,
      parsedSourceDocumentCount: analysis.loadedDocumentCount,
      indexedFileCount: analysis.sourceFiles.length,
      chunkCount: indexedChunks.length,
    };

    emitOperationalLog(input.logEvent, {
      tenantId: collection.tenantId,
      collectionId: collection.id,
      physicalCollection: targetPhysicalCollection,
      jobId: input.jobId,
      operation: "index_build",
      status: "succeeded",
      latencyMs: Date.now() - startedAt,
      details: {
        targetVersion,
        sourceDocumentCount: output.sourceDocumentCount,
        parsedSourceDocumentCount: output.parsedSourceDocumentCount,
        indexedFileCount: output.indexedFileCount,
        chunkCount: output.chunkCount,
      },
    });

    return output;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`Build failed: ${message}. Attempting to clean up target physical collection...`);
    try {
      await deleteCollection({
        name: targetPhysicalCollection,
        runtimeConfig,
      });
    } catch (deleteError) {
      const deleteMessage = deleteError instanceof Error ? deleteError.message : String(deleteError);
      log(`Best-effort target physical cleanup failed: ${deleteMessage}`);
    }
    emitOperationalLog(input.logEvent, {
      tenantId: collection.tenantId,
      collectionId: collection.id,
      physicalCollection: targetPhysicalCollection,
      jobId: input.jobId,
      operation: "index_build",
      status: "failed",
      latencyMs: Date.now() - startedAt,
      errorCode: "INDEX_BUILD_FAILED",
      message,
      details: {
        targetVersion,
      },
    });
    throw error;
  }
}
