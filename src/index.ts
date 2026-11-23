import { fileURLToPath } from "node:url";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { config, type ResolvedConfig } from "./config.js";
import { startReindexJob, runIndexJob } from "./indexing/jobs.js";
import type { IndexJobRequestedMode } from "./collections/types.js";
import { createSqliteCollectionRegistry } from "./collections/sqliteRegistry.js";
import {
  analyzeIndexingSource as analyzeMixedIndexingSource,
  sourceScanExcludes,
  type UnsupportedSourceFile,
} from "./ingestion/pipeline.js";
import {
  createConsoleLogSink,
  createPersistentOperationalLogSink,
  type OperationalLogSink,
} from "./observability/logger.js";

export type IndexingSourceHealthDetails = {
  sourcePath: string;
  fileCount?: number;
  /** Files with indexable content (loadedDocumentCount counts loaded parts: a PDF gives one per page). */
  indexedFileCount?: number;
  loadedDocumentCount?: number;
  documentCount?: number;
  unsupportedFiles?: UnsupportedSourceFile[];
};

export type IndexingRunResult = {
  sourceDocumentCount: number;
  parsedSourceDocumentCount: number;
  indexedFileCount: number;
  chunkCount: number;
};

export async function analyzeIndexingSource(runtimeConfig = config) {
  return analyzeMixedIndexingSource({
    sourcePath: runtimeConfig.sourcePath,
    ...sourceScanExcludes(runtimeConfig),
  });
}

export async function checkIndexingSourceHealth(runtimeConfig = config): Promise<{
  ok: boolean;
  latencyMs: number;
  error?: string;
  details: IndexingSourceHealthDetails;
}> {
  const startedAt = Date.now();

  try {
    const analysis = await analyzeIndexingSource(runtimeConfig);

    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      details: {
        sourcePath: runtimeConfig.sourcePath,
        fileCount: analysis.fileCount,
        indexedFileCount: analysis.sourceFiles.length,
        loadedDocumentCount: analysis.loadedDocumentCount,
        documentCount: analysis.documents.length,
        unsupportedFiles: analysis.unsupportedFiles,
      },
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      details: {
        sourcePath: runtimeConfig.sourcePath,
      },
    };
  }
}

export async function runIndexing(
  runtimeConfig: ResolvedConfig = config,
  options: {
    collectionId?: string;
    /** "auto" (default): incremental when possible; "full": rebuild everything (--full). */
    mode?: IndexJobRequestedMode;
    log?: (message: string) => void;
    logEvent?: OperationalLogSink;
    deps?: {
      buildPhysicalCollection?: any;
    };
  } = {},
): Promise<void> {
  const log = options.log ?? console.log;
  const collectionId = options.collectionId;
  if (!collectionId) {
    throw new Error(
      "runIndexing now requires options.collectionId; multi-collection indexing must target an explicit logical collection.",
    );
  }

  const mode = options.mode ?? "auto";
  log(`Starting reindex job for logical collection "${collectionId}" (mode: ${mode})`);

  const registry = createSqliteCollectionRegistry({ dbPath: runtimeConfig.registryPath, projectRoot: runtimeConfig.projectRoot });
  const logEvent = createPersistentOperationalLogSink(options.logEvent ?? createConsoleLogSink(), registry);
  const context = {
    tenantId: "default",
    userId: "local-dev",
    requestId: "cli-reindex",
  };

  try {
    const job = await startReindexJob({ registry, collectionId, context, runtimeConfig, mode });
    log(`Started job ${job.id}`);
    
    const finishedJob = await runIndexJob({ 
      registry, 
      jobId: job.id, 
      runtimeConfig, 
      log, 
      logEvent,
      deps: options.deps
    });

    if (finishedJob.status !== "succeeded") {
      throw new Error(`Indexing job failed: ${finishedJob.error ?? "unknown error"}`);
    }
  } finally {
    registry.close?.();
  }
}

async function main(): Promise<void> {
  const { collectionId, mode } = parseIndexCliArgs(process.argv.slice(2));
  await runIndexing(config, { collectionId, mode });
}

/** `--collection-id <id>` picks the collection; `--full` rebuilds everything (default: incremental when possible). */
export function parseIndexCliArgs(argv: string[]): { collectionId: string | undefined; mode: IndexJobRequestedMode } {
  const index = argv.indexOf("--collection-id");
  const value = index === -1 ? undefined : argv[index + 1];
  if (index !== -1 && (value === undefined || value.startsWith("--"))) {
    throw new Error("Usage: npm run index -- --collection-id <id> [--full]  (--collection-id needs a collection id)");
  }
  return {
    collectionId: value,
    mode: argv.includes("--full") ? "full" : "auto",
  };
}

const isDirectExecution = process.argv[1] === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
