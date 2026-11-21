/**
 * Embedding providers and the built-in model catalog. Dependency-free so config validation can use it.
 *
 * - builtin: runs inside the backend process (transformers.js, CPU); the model is downloaded on first use.
 * - openai-compatible: any OpenAI-compatible /v1/embeddings API (Ollama, OpenAI, LM Studio, vLLM, ...).
 *
 * Every collection stores the provider and model it was indexed with; the configured default only
 * applies to new collections.
 */
export const EMBEDDING_PROVIDERS = ["builtin", "openai-compatible"] as const;
export type EmbeddingProvider = (typeof EMBEDDING_PROVIDERS)[number];

/** Texts per embedding call, per provider: the single source of truth (index builds report progress between calls). */
export const BUILTIN_EMBEDDING_BATCH_SIZE = 4;
export const OPENAI_COMPATIBLE_EMBEDDING_BATCH_SIZE = 64;

/** The openai-compatible embedding service configured in .env / config (embedding.baseUrl). */
export const SERVER_EMBEDDING_SERVICE_ID = "server";

/**
 * The built-in model, listed read-only among the embedding services so its models and users are visible.
 * Not a connection: collections pick it with embeddingProvider "builtin", never with embeddingServiceId.
 */
export const BUILTIN_EMBEDDING_SERVICE_ID = "builtin";

export type BuiltinEmbeddingModelSpec = {
  id: string;
  /** Quantization is fixed per catalog entry: a different dtype produces different vectors. */
  dtype: "q8";
  dimensions: number;
  /** Task prefixes recommended by the model card; fixed for the same reason. */
  queryPrefix: string;
  documentPrefix: string;
  /** Files (relative to the model folder in the cache) that must exist for the model to count as downloaded. */
  requiredFiles: string[];
  approxDownloadMb: number;
};

export const DEFAULT_BUILTIN_EMBEDDING_MODEL = "onnx-community/embeddinggemma-2-ONNX";

export const BUILTIN_EMBEDDING_MODELS: Record<string, BuiltinEmbeddingModelSpec> = {
  [DEFAULT_BUILTIN_EMBEDDING_MODEL]: {
    id: DEFAULT_BUILTIN_EMBEDDING_MODEL,
    dtype: "q8",
    dimensions: 768,
    queryPrefix: "task: search result | query: ",
    documentPrefix: "title: none | text: ",
    requiredFiles: ["config.json", "tokenizer.json", "onnx/model_quantized.onnx", "onnx/model_quantized.onnx_data"],
    approxDownloadMb: 346,
  },
};

export function getBuiltinEmbeddingModelSpec(model: string): BuiltinEmbeddingModelSpec | undefined {
  return BUILTIN_EMBEDDING_MODELS[model];
}

/** Upper bound of the automatic thread count: more intra-op threads give no speed-up on a batch of a few texts. */
const MAX_AUTO_BUILTIN_THREADS = 8;

/**
 * onnxruntime intra-op threads for the built-in model. `setting` is embedding.builtinThreads: 0 = automatic,
 * half of the logical cores (at least 1, at most 8). Measured on a 12-thread CPU: 6 threads were the fastest for
 * a search and for a document batch, while 10 and 12 were slower and noisier (the model thread then competes with
 * the HTTP thread, the parsing worker and Chroma, and with hyper-threads that add no real cores).
 */
export function resolveBuiltinThreads(setting: number, cores: number): number {
  if (setting > 0) return setting;
  return Math.max(1, Math.min(MAX_AUTO_BUILTIN_THREADS, Math.floor(cores / 2)));
}

export function builtinEmbeddingModelIds(): string[] {
  return Object.keys(BUILTIN_EMBEDDING_MODELS);
}

export function isEmbeddingProvider(value: unknown): value is EmbeddingProvider {
  return typeof value === "string" && (EMBEDDING_PROVIDERS as readonly string[]).includes(value);
}
