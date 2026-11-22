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
 * half of `cores` (at least 1, at most 8; callers pass detectAvailableCpus, which respects a container's CPU limit). Measured on a 12-thread CPU: 6 threads were the fastest for
 * a search and for a document batch, while 10 and 12 were slower and noisier (the model thread then competes with
 * the HTTP thread, the parsing worker and Chroma, and with hyper-threads that add no real cores).
 */
export function resolveBuiltinThreads(setting: number, cores: number): number {
  if (setting > 0) return setting;
  return Math.max(1, Math.min(MAX_AUTO_BUILTIN_THREADS, Math.floor(cores / 2)));
}

/** Reads a text file; returns null when it does not exist or cannot be read (Windows, macOS, no cgroup). */
export type CpuLimitFileReader = (path: string) => string | null;

/**
 * CPUs the process may use, for sizing the built-in model's threads. `os.availableParallelism()` ignores a container's
 * CPU limit (docker --cpus, Kubernetes limits), so the cgroup quota is read as well: cgroup v2 `cpu.max`
 * ("max 100000" = unlimited, "200000 100000" = 2 CPUs) and cgroup v1 `cpu.cfs_quota_us` + `cpu.cfs_period_us`
 * (-1 = unlimited). The result is min(availableParallelism, ceil(quota / period)); without a readable limit it is
 * `availableParallelism` itself. Pure: the file reader is a parameter.
 */
export function detectAvailableCpus(availableParallelism: number, readFile: CpuLimitFileReader): number {
  const quota = readCgroupCpuLimit(readFile);
  return quota === null ? availableParallelism : Math.max(1, Math.min(availableParallelism, quota));
}

function readCgroupCpuLimit(readFile: CpuLimitFileReader): number | null {
  const v2 = readFile("/sys/fs/cgroup/cpu.max");
  if (v2 !== null) {
    const [quota, period] = v2.trim().split(/\s+/);
    return cpusFromQuota(quota, period);
  }
  const quotaV1 = readFile("/sys/fs/cgroup/cpu/cpu.cfs_quota_us");
  const periodV1 = readFile("/sys/fs/cgroup/cpu/cpu.cfs_period_us");
  if (quotaV1 !== null && periodV1 !== null) return cpusFromQuota(quotaV1.trim(), periodV1.trim());
  return null;
}

function cpusFromQuota(quota: string | undefined, period: string | undefined): number | null {
  if (quota === undefined || period === undefined || quota === "max") return null;
  const quotaUs = Number(quota);
  const periodUs = Number(period);
  if (!Number.isFinite(quotaUs) || !Number.isFinite(periodUs) || quotaUs <= 0 || periodUs <= 0) return null;
  return Math.ceil(quotaUs / periodUs);
}

export function builtinEmbeddingModelIds(): string[] {
  return Object.keys(BUILTIN_EMBEDDING_MODELS);
}

export function isEmbeddingProvider(value: unknown): value is EmbeddingProvider {
  return typeof value === "string" && (EMBEDDING_PROVIDERS as readonly string[]).includes(value);
}
