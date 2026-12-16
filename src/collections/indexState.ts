import type { DistanceMetric } from "../config.js";
import { isEmbeddingProvider, type EmbeddingProvider } from "../embeddings/models.js";
import { INDEX_FORMAT_VERSION } from "../ingestion/chunking.js";
import type { CollectionIndexReason, CollectionIndexSnapshot, CollectionIndexState, RagCollection } from "./types.js";

const INDEX_SNAPSHOT_FIELDS = [
  "distanceMetric",
  "chunkSize",
  "chunkOverlap",
  "embeddingProvider",
  "embeddingModel",
  "embeddingServiceId",
  "sourceFolder",
  "vectorStore",
] as const satisfies Array<keyof CollectionIndexSnapshot>;

/**
 * One value per embedding connection: builtin has no service; an openai-compatible collection names its service
 * (one added in the admin panel). A missing id stays null.
 */
export function normalizeEmbeddingServiceId(provider: EmbeddingProvider, serviceId: string | null | undefined): string | null {
  if (provider !== "openai-compatible") return null;
  return serviceId || null;
}

export function buildCollectionIndexSnapshot(collection: Pick<
  RagCollection,
  "distanceMetric" | "chunkSize" | "chunkOverlap" | "embeddingProvider" | "embeddingModel"
> & { embeddingServiceId?: string | null; sourceFolder?: string | null; vectorStore?: string }): CollectionIndexSnapshot {
  return {
    distanceMetric: collection.distanceMetric,
    chunkSize: collection.chunkSize,
    chunkOverlap: collection.chunkOverlap,
    embeddingProvider: collection.embeddingProvider,
    embeddingModel: collection.embeddingModel,
    embeddingServiceId: normalizeEmbeddingServiceId(collection.embeddingProvider, collection.embeddingServiceId),
    sourceFolder: collection.sourceFolder ?? null,
    vectorStore: collection.vectorStore ?? DEFAULT_VECTOR_STORE,
  };
}

/** The database of a snapshot that names none: every index built before snapshots recorded it was in Chroma. */
const DEFAULT_VECTOR_STORE = "chroma";

export function parseCollectionIndexSnapshot(input: unknown): CollectionIndexSnapshot | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const value = input as Partial<Record<keyof CollectionIndexSnapshot, unknown>>;

  // A snapshot from before collections stopped reading server folders also carries sourcePath; it is ignored.
  if (
    !isDistanceMetric(value.distanceMetric)
    || typeof value.chunkSize !== "number"
    || typeof value.chunkOverlap !== "number"
    || !isEmbeddingProvider(value.embeddingProvider)
    || typeof value.embeddingModel !== "string"
  ) {
    return null;
  }

  return {
    distanceMetric: value.distanceMetric,
    chunkSize: value.chunkSize,
    chunkOverlap: value.chunkOverlap,
    embeddingProvider: value.embeddingProvider,
    embeddingModel: value.embeddingModel,
    // A snapshot without a service id names none (old indexes of the removed "server" service): such a collection
    // shows re-index required once its embedding service is chosen.
    embeddingServiceId: normalizeEmbeddingServiceId(
      value.embeddingProvider,
      typeof value.embeddingServiceId === "string" && value.embeddingServiceId ? value.embeddingServiceId : null,
    ),
    // Snapshots from before folder collections have none: uploaded documents.
    sourceFolder: typeof value.sourceFolder === "string" && value.sourceFolder ? value.sourceFolder : null,
    // Snapshots from before it was recorded: Chroma, the only database there was.
    vectorStore: typeof value.vectorStore === "string" && value.vectorStore ? value.vectorStore : DEFAULT_VECTOR_STORE,
    // Only indexes built since incremental re-index carry it (older ones are rebuilt fully once).
    ...(typeof value.formatVersion === "number" ? { formatVersion: value.formatVersion } : {}),
    ...(typeof value.formatFingerprint === "string" ? { formatFingerprint: value.formatFingerprint } : {}),
    ...(typeof value.embeddingEndpoint === "string" || value.embeddingEndpoint === null
      ? { embeddingEndpoint: value.embeddingEndpoint as string | null }
      : {}),
  };
}

export function buildCollectionIndexState(
  collection: Pick<
    RagCollection,
    "distanceMetric" | "chunkSize" | "chunkOverlap" | "embeddingProvider" | "embeddingModel" | "activePhysicalCollection"
  > & { documentsChanged?: boolean; embeddingServiceId?: string | null; sourceFolder?: string | null; vectorStore?: string },
  activeSnapshot: CollectionIndexSnapshot | null,
  currentFormatVersion: number = INDEX_FORMAT_VERSION,
): CollectionIndexState {
  const desiredSnapshot = buildCollectionIndexSnapshot(collection);
  const documentsChanged = collection.documentsChanged === true;
  const state = (
    status: CollectionIndexState["status"],
    reasons: CollectionIndexReason[],
    changedFields: CollectionIndexState["changedFields"],
    note: string,
  ): CollectionIndexState => ({
    status,
    reindexRequired: status !== "synced",
    activeSnapshot,
    desiredSnapshot,
    changedFields,
    documentsChanged,
    reasons,
    note,
  });

  if (!collection.activePhysicalCollection) {
    return state("no_active_index", ["no_active_index"], [...INDEX_SNAPSHOT_FIELDS],
      "Not indexed yet. Add documents, then re-index to make the collection searchable.");
  }
  if (!activeSnapshot) {
    return state("reindex_required", ["settings_changed"], [...INDEX_SNAPSHOT_FIELDS],
      "The settings of the current index are not known. Re-index to apply the saved settings.");
  }

  // Every reason is listed; the note explains the first one.
  // An absent value (a snapshot from before folder collections) counts as null (uploaded documents).
  // An absent vectorStore (a snapshot from before it was recorded) counts as chroma.
  const value = (snapshot: CollectionIndexSnapshot, field: (typeof INDEX_SNAPSHOT_FIELDS)[number]) =>
    snapshot[field] ?? (field === "vectorStore" ? DEFAULT_VECTOR_STORE : null);
  const changedFields = INDEX_SNAPSHOT_FIELDS.filter((field) => value(activeSnapshot, field) !== value(desiredSnapshot, field));
  const reasons: CollectionIndexReason[] = [];
  if (changedFields.length > 0) reasons.push("settings_changed");
  if (documentsChanged) reasons.push("documents_changed");
  // Built by a version that read or split documents less well. Every index since 0.1.0 records its format version;
  // one without it is left alone here (its next re-index is a full rebuild anyway).
  if (typeof activeSnapshot.formatVersion === "number" && activeSnapshot.formatVersion < currentFormatVersion) {
    reasons.push("reading_improved");
  }

  if (reasons.length === 0) {
    return state("synced", [], [], "The index matches the saved settings.");
  }
  return state("reindex_required", reasons, changedFields, REASON_NOTES[reasons[0]]);
}

const REASON_NOTES: Record<CollectionIndexReason, string> = {
  no_active_index: "Not indexed yet. Add documents, then re-index to make the collection searchable.",
  settings_changed:
    "Some saved settings differ from the ones the current index was built with. Re-index to apply them; until then searches use the current index.",
  documents_changed: "Documents changed since the last index. Re-index to search the current documents.",
  reading_improved:
    "An improved way of reading documents is available. Re-index to use it; until then searches use the current index.",
};

export function isCollectionIndexState(value: unknown): value is CollectionIndexState {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
    && typeof (value as CollectionIndexState).status === "string"
    && typeof (value as CollectionIndexState).reindexRequired === "boolean";
}

function isDistanceMetric(value: unknown): value is DistanceMetric {
  return value === "l2" || value === "cosine" || value === "ip";
}
