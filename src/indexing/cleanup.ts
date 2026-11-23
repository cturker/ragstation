import type { CollectionRegistry } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { deletePhysicalChromaCollection, isChromaNotFoundError } from "../collections/chromaCollections.js";
import { emitOperationalLog, type OperationalLogSink } from "../observability/logger.js";

export type DeletePhysicalCollectionFn = (input: {
  name: string;
  runtimeConfig: ResolvedConfig;
}) => Promise<void>;

export async function cleanupRetiredPhysicalCollections(input: {
  registry: CollectionRegistry;
  runtimeConfig: ResolvedConfig;
  now?: Date;
  limit?: number;
  log?: (message: string) => void;
  logEvent?: OperationalLogSink;
  deletePhysicalCollection?: DeletePhysicalCollectionFn;
}): Promise<number> {
  const { registry, runtimeConfig } = input;
  const nowIso = (input.now ?? new Date()).toISOString();
  const limit = input.limit ?? 10;
  const log = input.log ?? console.log;
  const deletePhysicalCollection = input.deletePhysicalCollection ?? deletePhysicalChromaCollection;

  const dueCollections = await registry.listDuePhysicalCollectionsForCleanup(nowIso, limit);
  if (dueCollections.length === 0) {
    return 0;
  }

  let cleanedCount = 0;

  for (const record of dueCollections) {
    const startedAt = Date.now();
    log(`Attempting to clean up retired physical collection: ${record.name}`);
    try {
      await deletePhysicalCollection({
        name: record.name,
        runtimeConfig,
      });
      await registry.markPhysicalCollectionDeleted(record.name);
      log(`Successfully cleaned up: ${record.name}`);
      emitOperationalLog(input.logEvent, {
        tenantId: record.tenantId,
        collectionId: record.collectionId,
        physicalCollection: record.name,
        operation: "cleanup",
        status: "succeeded",
        latencyMs: Date.now() - startedAt,
        details: {
          previousStatus: record.status,
          idempotentStorageMissing: false,
        },
      });
      cleanedCount++;
    } catch (error) {
      if (isPhysicalCollectionMissingError(error)) {
        log(`Physical collection ${record.name} was already missing in storage. Marking as deleted.`);
        await registry.markPhysicalCollectionDeleted(record.name);
        emitOperationalLog(input.logEvent, {
          tenantId: record.tenantId,
          collectionId: record.collectionId,
          physicalCollection: record.name,
          operation: "cleanup",
          status: "succeeded",
          latencyMs: Date.now() - startedAt,
          details: {
            previousStatus: record.status,
            idempotentStorageMissing: true,
          },
        });
        cleanedCount++;
        continue;
      }

      const message = error instanceof Error ? error.message : String(error);
      log(`Failed to clean up ${record.name}: ${message}`);
      await registry.markPhysicalCollectionCleanupFailed(record.name, message, nextCleanupAttempt(new Date(), record.retiredAt));
      emitOperationalLog(input.logEvent, {
        tenantId: record.tenantId,
        collectionId: record.collectionId,
        physicalCollection: record.name,
        operation: "cleanup",
        status: "failed",
        latencyMs: Date.now() - startedAt,
        errorCode: "PHYSICAL_CLEANUP_FAILED",
        message,
        details: {
          previousStatus: record.status,
        },
      });
    }
  }

  return cleanedCount;
}

/** First retry 10 minutes after a failed cleanup; the wait grows with the record's age (about doubling), up to 6 h. */
export const CLEANUP_RETRY_MIN_MS = 10 * 60 * 1000;
export const CLEANUP_RETRY_MAX_MS = 6 * 60 * 60 * 1000;

/**
 * When to try again after a failed cleanup, so an unreachable Chroma is not retried every minute: the wait is the
 * time since the collection was retired (each failure roughly doubles its age), between 10 minutes and 6 hours.
 */
export function nextCleanupAttempt(now: Date, retiredAt: string | undefined): string {
  const retired = retiredAt ? Date.parse(retiredAt) : Number.NaN;
  const age = Number.isFinite(retired) ? Math.max(0, now.getTime() - retired) : 0;
  const wait = Math.min(CLEANUP_RETRY_MAX_MS, Math.max(CLEANUP_RETRY_MIN_MS, age));
  return new Date(now.getTime() + wait).toISOString();
}

function isPhysicalCollectionMissingError(error: unknown): boolean {
  return isChromaNotFoundError(error);
}
