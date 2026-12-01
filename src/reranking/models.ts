/**
 * Built-in rerank models (cross-encoders run in-process with transformers.js on CPU, downloaded on first use).
 * Dependency-free so request validation can use it.
 *
 * A reranker reads the question together with each retrieved passage and scores how well the passage answers it;
 * the best-scored passages are kept. It runs at query time only, so turning it on or changing it never needs a
 * re-index.
 */

export type BuiltinRerankModelSpec = {
  id: string;
  /** Quantization of the ONNX weights (onnx/model_quantized.onnx). */
  dtype: "q8";
  /** Tokens per question + passage pair; longer pairs are cut. */
  maxLength: number;
  /** Files (relative to the model folder in the cache) that must exist for the model to count as downloaded. */
  requiredFiles: string[];
  approxDownloadMb: number;
};

export const DEFAULT_BUILTIN_RERANK_MODEL = "Horizon-Labs/multilingual-reranker-small";

export const BUILTIN_RERANK_MODELS: Record<string, BuiltinRerankModelSpec> = {
  [DEFAULT_BUILTIN_RERANK_MODEL]: {
    id: DEFAULT_BUILTIN_RERANK_MODEL,
    dtype: "q8",
    maxLength: 512,
    requiredFiles: ["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/model_quantized.onnx"],
    approxDownloadMb: 303,
  },
};

/** Question + passage pairs per model call: bounds memory (padding grows with the longest pair). */
export const RERANK_BATCH_SIZE = 8;

/** Passages reranked per request when a collection does not set rerankCandidates, and the allowed range. 10 kept the
 * eval's quality of 20 (hit@1 98%, MRR 0.99) at half the time (~0.6 s per search on CPU). */
export const DEFAULT_RERANK_CANDIDATES = 10;
export const MIN_RERANK_CANDIDATES = 5;
export const MAX_RERANK_CANDIDATES = 50;

export function getBuiltinRerankModelSpec(model: string): BuiltinRerankModelSpec | undefined {
  return BUILTIN_RERANK_MODELS[model];
}

export function builtinRerankModelIds(): string[] {
  return Object.keys(BUILTIN_RERANK_MODELS);
}

/** Why a search came back in vector order although its collection has a reranker. */
export type RerankSkipReason = "model_loading" | "busy" | "timeout" | "failed";

/** What a collection's reranker is doing, as shown with the collection. */
export type RerankModelState = "not_downloaded" | "downloading" | "loading" | "ready" | "failed";
