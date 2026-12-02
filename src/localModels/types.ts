/**
 * Retrieval models an admin added from the Hugging Face hub (embedding or rerank), next to the catalog in code
 * (src/embeddings/models.ts, src/reranking/models.ts). Server-wide, not per tenant: a model is a file on this
 * server's disk, and there is one organisation per server. Dependency-free.
 */

export const LOCAL_MODEL_KINDS = ["embedding", "rerank"] as const;
export type LocalModelKind = (typeof LOCAL_MODEL_KINDS)[number];

/** q8 = onnx/model_quantized.onnx (preferred), fp32 = onnx/model.onnx (when the repository has no q8 file). */
export const LOCAL_MODEL_DTYPES = ["q8", "fp32"] as const;
export type LocalModelDtype = (typeof LOCAL_MODEL_DTYPES)[number];

/** How token vectors become one text vector. "model" = the model returns a sentence embedding itself. */
export const EMBEDDING_POOLINGS = ["model", "mean", "cls", "last_token"] as const;
export type EmbeddingPooling = (typeof EMBEDDING_POOLINGS)[number];

export type LocalModelState = "downloading" | "ready" | "failed";

/** "owner/name", the characters Hugging Face allows; nothing that could leave the cache folder ("..", more slashes). */
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

/** Whether a string is a Hugging Face model id; checked before it becomes a download URL or a cache folder. */
export function isValidModelId(model: string): boolean {
  return MODEL_ID_PATTERN.test(model) && !model.includes("..");
}

/** A model added by an admin, as stored in the registry table local_models. */
export type LocalModelRecord = {
  /** The Hugging Face id, e.g. "Xenova/multilingual-e5-small". */
  id: string;
  kind: LocalModelKind;
  dtype: LocalModelDtype;
  /** Embedding only (null for rerank). Fixed once added: a change would make new vectors differ from indexed ones. */
  pooling: EmbeddingPooling | null;
  queryPrefix: string;
  documentPrefix: string;
  /** Embedding only, known once the test after the download has run. */
  dimensions: number | null;
  /** Tokens per input (rerank: question + passage); null = the tokenizer's own limit. */
  maxLength: number | null;
  /** Files (relative to the model folder in the cache) the model needs; they make it count as downloaded. */
  files: string[];
  sizeMb: number;
  license: string | null;
  state: LocalModelState;
  error: string | null;
  /** Where the embedding settings came from: the check's source, or "admin" when the admin changed them. */
  suggestionsFrom: string | null;
  /** Share (0-1) of the test questions whose own passage came first; null before the test ran. */
  testHitAt1: number | null;
  /** A line for the admin: what the test changed, or a low score warning. */
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
};

export type NewLocalModel = Omit<LocalModelRecord, "state" | "error" | "createdAt" | "updatedAt" | "dimensions" | "testHitAt1" | "note">;

/** What updateLocalModelState may change; pooling and prefixes only when the test after the download tuned them. */
export type LocalModelStatePatch = {
  state: LocalModelState;
  error?: string | null;
  dimensions?: number | null;
  pooling?: EmbeddingPooling | null;
  queryPrefix?: string;
  documentPrefix?: string;
  testHitAt1?: number | null;
  note?: string | null;
};

/** A collection that uses a retrieval model (any tenant), for the delete check and the list. */
export type LocalModelUse = { tenantId: string; collectionId: string; displayName: string; as: "embedding" | "rerank" };

export function isLocalModelStore(value: unknown): value is LocalModelStore {
  const store = value as Partial<LocalModelStore> | null;
  return typeof store?.listLocalModels === "function" && typeof store.insertLocalModel === "function" && typeof store.listLocalModelUses === "function";
}

/** Registry access (src/collections/sqliteRegistry.ts). */
export type LocalModelStore = {
  listLocalModels(): Promise<LocalModelRecord[]>;
  getLocalModel(id: string): Promise<LocalModelRecord | null>;
  /** Inserts a new model in state "downloading"; throws when the id exists. */
  insertLocalModel(model: NewLocalModel, nowIso: string): Promise<LocalModelRecord>;
  /** Sets the state (and whatever else the patch gives); returns null when the model is gone. */
  updateLocalModelState(id: string, patch: LocalModelStatePatch, nowIso: string): Promise<LocalModelRecord | null>;
  deleteLocalModel(id: string): Promise<boolean>;
  /**
   * Collections of every tenant (archived, i.e. deleted, ones do not count) that use the model: as embedding (desired or active
   * provider "builtin" with this model) or as reranker (rerank_model).
   */
  listLocalModelUses(id: string): Promise<LocalModelUse[]>;
};
