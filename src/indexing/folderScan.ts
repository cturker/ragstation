import type { CollectionRegistry, RagCollection, RequestContext } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { resolveCollectionSource, sourceFingerprint } from "../documents/collectionFiles.js";
import { desiredEmbeddingTarget } from "../embeddings/index.js";
import { resolveEmbeddingTarget } from "../embeddings/services.js";
import { assertEmbeddingAvailable } from "../http/modelAvailability.js";
import { emitOperationalLog, type OperationalLogSink } from "../observability/logger.js";
import type { IndexJobRunner } from "./jobRunner.js";
import { startReindexJob } from "./jobs.js";

/**
 * The folder check: collections that read a server folder are looked at every `folderScanIntervalMinutes`
 * (setting; 0 = never). A folder whose fingerprint (file names, sizes, modification times) differs from the one
 * its last finished job saw gets an incremental re-index, started like the Reindex button would.
 *
 * Left alone: collections never indexed (the first index is started by a person), collections with a queued or
 * running job, and folders unchanged since the last finished job, failed ones included (no retry loop; Reindex
 * always works by hand).
 */

export type FolderScanOutcome =
  | "started"
  | "unchanged"
  | "never_indexed"
  | "job_active"
  | "folder_unavailable"
  | "embedding_unavailable"
  | "failed";

export type FolderScanResult = { collectionId: string; outcome: FolderScanOutcome; jobId?: string; message?: string };

const SCAN_USER = "system:folder-scan";

export function createFolderScanCycle(input: {
  registry: CollectionRegistry;
  jobRunner: Pick<IndexJobRunner, "start">;
  runtimeConfig: ResolvedConfig;
  log?: Pick<Console, "log" | "error">;
  logEvent?: OperationalLogSink;
  now?: () => number;
  checkEmbedding?: Parameters<typeof assertEmbeddingAvailable>[0]["check"];
}): () => Promise<FolderScanResult[]> {
  const { registry, jobRunner, runtimeConfig } = input;
  const log = input.log ?? console;
  const now = input.now ?? Date.now;
  let lastRunAt: number | null = null;
  let running = false;

  return async () => {
    const intervalMinutes = runtimeConfig.folderScanIntervalMinutes;
    if (running || !runtimeConfig.sourceFoldersDir || !intervalMinutes) return [];
    if (lastRunAt !== null && now() - lastRunAt < intervalMinutes * 60_000) return [];
    running = true;
    lastRunAt = now();
    try {
      const results: FolderScanResult[] = [];
      for (const collection of registry.listFolderCollections()) {
        const result = await scanCollection(collection).catch((error: unknown): FolderScanResult => ({
          collectionId: collection.id,
          outcome: "failed",
          message: error instanceof Error ? error.message : String(error),
        }));
        if (result.outcome === "failed") log.error(`Folder check of collection ${collection.id} failed: ${result.message}`);
        results.push(result);
      }
      return results;
    } catch (error) {
      log.error("Folder check failed:", error);
      return [];
    } finally {
      running = false;
    }
  };

  async function scanCollection(collection: RagCollection): Promise<FolderScanResult> {
    const collectionId = collection.id;
    const context: RequestContext = { tenantId: collection.tenantId, userId: SCAN_USER, requestId: `folder-scan-${now()}` };
    if (!collection.activePhysicalCollection) return { collectionId, outcome: "never_indexed" };
    if (await registry.getActiveJobForCollection(context, collectionId)) return { collectionId, outcome: "job_active" };

    let fingerprint: string;
    try {
      const source = await resolveCollectionSource(runtimeConfig, collection);
      fingerprint = await sourceFingerprint(source.folder);
    } catch (error) {
      return { collectionId, outcome: "folder_unavailable", message: error instanceof Error ? error.message : String(error) };
    }
    if (fingerprint === registry.getLastFinishedJobSourceFingerprint(collectionId)) return { collectionId, outcome: "unchanged" };

    await registry.markDocumentsChanged(context, collectionId);
    try {
      await assertEmbeddingAvailable({
        runtimeConfig,
        target: await resolveEmbeddingTarget({ registry, runtimeConfig, context, target: desiredEmbeddingTarget(collection) }),
        action: "The folder check cannot start a re-index.",
        check: input.checkEmbedding,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emitOperationalLog(input.logEvent, { ...context, collectionId, operation: "folder_scan", status: "skipped", message });
      return { collectionId, outcome: "embedding_unavailable", message };
    }

    const job = await startReindexJob({ registry, collectionId, context, runtimeConfig, mode: "auto" });
    jobRunner.start(job.id);
    log.log(`Files changed in the server folder of collection ${collectionId}; re-index started (job ${job.id}).`);
    emitOperationalLog(input.logEvent, { ...context, collectionId, jobId: job.id, operation: "folder_scan", status: "started" });
    return { collectionId, outcome: "started", jobId: job.id };
  }
}
