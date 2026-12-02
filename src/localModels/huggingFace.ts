import { HttpError } from "../http/errors.js";
import { isValidModelId, type EmbeddingPooling, type LocalModelDtype, type LocalModelKind } from "./types.js";

export { isValidModelId };

/**
 * Checks a Hugging Face model before anything is downloaded: is it public, does it ship ONNX weights and a
 * tokenizer that transformers.js can run, how large is the download, and (embedding) which pooling and prefixes
 * it expects. Only huggingface.co is ever asked; no token, so gated and private models are refused.
 */

export const MODEL_HUB_URL = "https://huggingface.co";

/** Downloads above this size get a warning (not refused). */
const LARGE_DOWNLOAD_MB = 1000;
/** Question + passage tokens a reranker reads at most (longer pairs are cut). */
const MAX_RERANK_LENGTH = 512;

export type HubFetch = (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type LocalModelCheck = {
  model: string;
  kind: LocalModelKind;
  dtype: LocalModelDtype;
  /** What is downloaded (relative to the model folder). */
  files: string[];
  sizeMb: number;
  license: string | null;
  pipelineTag: string | null;
  /** Embedding only: suggestions the admin can change before adding. */
  pooling: EmbeddingPooling | null;
  queryPrefix: string;
  documentPrefix: string;
  /** Where the embedding suggestions come from. */
  suggestionsFrom: "model files" | "original model files" | "model family" | "default" | null;
  maxLength: number | null;
  warnings: string[];
};

type HubSibling = { rfilename: string; size?: number };
type HubModelInfo = {
  id?: string;
  private?: boolean;
  gated?: boolean | string;
  disabled?: boolean;
  pipeline_tag?: string;
  tags?: string[];
  cardData?: { license?: string; base_model?: string | string[] };
  siblings?: HubSibling[];
};

/** Known embedding families whose card asks for prefixes, when the repository does not say it in its files. */
const EMBEDDING_FAMILIES: Array<{ match: RegExp; pooling: EmbeddingPooling; queryPrefix: string; documentPrefix: string }> = [
  { match: /qwen3-embedding/i, pooling: "last_token", queryPrefix: "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery:", documentPrefix: "" },
  { match: /bge-m3/i, pooling: "cls", queryPrefix: "", documentPrefix: "" },
  { match: /(^|[/-])(multilingual-)?e5-/i, pooling: "mean", queryPrefix: "query: ", documentPrefix: "passage: " },
  { match: /nomic-embed/i, pooling: "mean", queryPrefix: "search_query: ", documentPrefix: "search_document: " },
  { match: /mxbai-embed|bge-/i, pooling: "cls", queryPrefix: "Represent this sentence for searching relevant passages: ", documentPrefix: "" },
  { match: /gte-|minilm|mpnet|paraphrase/i, pooling: "mean", queryPrefix: "", documentPrefix: "" },
];

export async function checkHubModel(
  model: string,
  kind: LocalModelKind,
  options: { fetch?: HubFetch; timeoutMs?: number } = {},
): Promise<LocalModelCheck> {
  if (!isValidModelId(model)) {
    throw new HttpError(400, "RETRIEVAL_MODEL_NOT_SUPPORTED", `"${model}" is not a Hugging Face model id (owner/name).`);
  }
  const fetchJson = jsonFetcher(options.fetch ?? (globalThis.fetch as unknown as HubFetch), options.timeoutMs ?? 15_000);

  const info = await fetchJson(`${MODEL_HUB_URL}/api/models/${model}?blobs=true`) as HubModelInfo | null;
  if (!info) throw new HttpError(400, "RETRIEVAL_MODEL_NOT_SUPPORTED", `${model} was not found on Hugging Face.`);
  if (info.private || info.disabled) throw new HttpError(400, "RETRIEVAL_MODEL_NOT_SUPPORTED", `${model} is not public.`);
  if (info.gated && info.gated !== "false") {
    throw new HttpError(400, "RETRIEVAL_MODEL_NOT_SUPPORTED", `${model} is gated (it asks for an access request and a token); only public models can be added.`);
  }

  const siblings = new Map((info.siblings ?? []).map((sibling) => [sibling.rfilename, sibling.size ?? 0]));
  for (const required of ["config.json", "tokenizer.json"]) {
    if (!siblings.has(required)) {
      throw new HttpError(400, "RETRIEVAL_MODEL_NOT_SUPPORTED", `${model} has no ${required}, which transformers.js needs.`);
    }
  }
  const dtype: LocalModelDtype | null = siblings.has("onnx/model_quantized.onnx") ? "q8" : siblings.has("onnx/model.onnx") ? "fp32" : null;
  if (!dtype) {
    throw new HttpError(400, "RETRIEVAL_MODEL_NOT_SUPPORTED", `${model} has no ONNX weights (onnx/model_quantized.onnx or onnx/model.onnx); look for an ONNX version of it, often under onnx-community/ or Xenova/.`);
  }
  const onnxFile = dtype === "q8" ? "onnx/model_quantized.onnx" : "onnx/model.onnx";
  const files = [
    "config.json",
    "tokenizer.json",
    ...(siblings.has("tokenizer_config.json") ? ["tokenizer_config.json"] : []),
    onnxFile,
    // Large models keep their weights next to the graph (model.onnx_data, model.onnx_data_1, ...).
    ...[...siblings.keys()].filter((file) => file.startsWith(`${onnxFile}_data`)).sort(),
  ];
  const sizeMb = Math.max(1, Math.ceil(files.reduce((sum, file) => sum + (siblings.get(file) ?? 0), 0) / (1024 * 1024)));

  const warnings: string[] = [];
  const pipelineTag = info.pipeline_tag ?? null;
  const expectedTags = kind === "embedding" ? ["feature-extraction", "sentence-similarity"] : ["text-classification", "text-ranking"];
  if (pipelineTag && !expectedTags.includes(pipelineTag)) {
    warnings.push(`Hugging Face lists it as "${pipelineTag}", not as ${kind === "embedding" ? "an embedding" : "a reranking"} model; the test after the download will tell.`);
  }
  if (!(info.tags ?? []).includes("transformers.js")) {
    warnings.push("It is not tagged for transformers.js, so it may not load; the test after the download will tell.");
  }
  if (dtype === "fp32") warnings.push("It has no quantized (q8) weights, so the full-size weights are used: larger and slower.");
  if (sizeMb > LARGE_DOWNLOAD_MB) warnings.push(`The download is large (about ${sizeMb} MB) and the model needs about as much memory.`);
  const license = info.cardData?.license ?? (info.tags ?? []).find((tag) => tag.startsWith("license:"))?.slice("license:".length) ?? null;

  const resolve = (file: string) => `${MODEL_HUB_URL}/${model}/resolve/main/${file}`;
  const tokenizerConfig = siblings.has("tokenizer_config.json")
    ? await fetchJson(resolve("tokenizer_config.json")).catch(() => null) as { model_max_length?: number } | null
    : null;

  if (kind === "rerank") {
    const config = await fetchJson(resolve("config.json")) as { architectures?: string[]; id2label?: Record<string, string>; num_labels?: number } | null;
    const labels = config?.num_labels ?? (config?.id2label ? Object.keys(config.id2label).length : null);
    if (labels !== null && labels !== 1) {
      throw new HttpError(400, "RETRIEVAL_MODEL_NOT_SUPPORTED", `${model} gives ${labels} outputs per text; a reranker gives one relevance score (a cross-encoder).`);
    }
    if (!(config?.architectures ?? []).some((name) => name.endsWith("ForSequenceClassification"))) {
      warnings.push("Its configuration does not name a sequence-classification (cross-encoder) architecture; the test after the download will tell.");
    }
    const modelMax = tokenizerConfig?.model_max_length;
    const maxLength = typeof modelMax === "number" && modelMax > 0 ? Math.min(modelMax, MAX_RERANK_LENGTH) : MAX_RERANK_LENGTH;
    return { model, kind, dtype, files, sizeMb, license, pipelineTag, pooling: null, queryPrefix: "", documentPrefix: "", suggestionsFrom: null, maxLength, warnings };
  }

  const baseModel = info.cardData?.base_model;
  const baseModels = (Array.isArray(baseModel) ? baseModel : [baseModel]).filter((value): value is string => typeof value === "string");
  const suggestion = await embeddingSuggestions(model, siblings, resolve, fetchJson, baseModels);
  const { warnings: suggestionWarnings, ...suggested } = suggestion;
  return { model, kind, dtype, files, sizeMb, license, pipelineTag, ...suggested, maxLength: null, warnings: [...warnings, ...suggestionWarnings] };
}

/** Pooling and prefixes: the repository's sentence-transformers files, else the original model's, else the model family. */
async function embeddingSuggestions(
  model: string,
  siblings: Map<string, number>,
  resolve: (file: string) => string,
  fetchJson: (url: string) => Promise<unknown>,
  baseModels: string[],
): Promise<Pick<LocalModelCheck, "pooling" | "queryPrefix" | "documentPrefix" | "suggestionsFrom" | "warnings">> {
  const family = EMBEDDING_FAMILIES.find((entry) => entry.match.test(model));
  const warnings: string[] = [];
  const own = await readSentenceTransformersFiles(
    (file) => (siblings.has(file) ? fetchJson(resolve(file)).catch(() => null) : Promise.resolve(null)),
  );
  warnings.push(...own.warnings);
  let found: SentenceTransformersSettings = own;
  let source: "model files" | "original model files" = "model files";

  // ONNX copies (onnx-community/, Xenova/) often leave the two files out; the model they were made from has them.
  if (!hasSettings(found)) {
    const base = baseModels.find((candidate) => isValidModelId(candidate) && candidate.toLowerCase() !== model.toLowerCase());
    if (base) {
      const fromBase = await readSentenceTransformersFiles(
        (file) => fetchJson(`${MODEL_HUB_URL}/${base}/resolve/main/${file}`).catch(() => null),
      );
      if (hasSettings(fromBase)) {
        found = fromBase;
        source = "original model files";
        warnings.push(...fromBase.warnings);
      }
    }
  }

  return {
    pooling: found.pooling ?? family?.pooling ?? "mean",
    queryPrefix: found.queryPrefix ?? family?.queryPrefix ?? "",
    documentPrefix: found.documentPrefix ?? family?.documentPrefix ?? "",
    suggestionsFrom: hasSettings(found) ? source : family ? "model family" : "default",
    warnings,
  };
}

type SentenceTransformersSettings = { pooling: EmbeddingPooling | null; queryPrefix: string | null; documentPrefix: string | null; warnings: string[] };

function hasSettings(settings: SentenceTransformersSettings): boolean {
  return settings.pooling !== null || settings.queryPrefix !== null || settings.documentPrefix !== null;
}

/** Reads 1_Pooling/config.json and config_sentence_transformers.json through `read` (null = not there). */
async function readSentenceTransformersFiles(read: (file: string) => Promise<unknown>): Promise<SentenceTransformersSettings> {
  const settings: SentenceTransformersSettings = { pooling: null, queryPrefix: null, documentPrefix: null, warnings: [] };
  const poolingConfig = await read("1_Pooling/config.json") as Record<string, unknown> | null;
  if (poolingConfig && typeof poolingConfig === "object") {
    if (poolingConfig.pooling_mode_cls_token === true) settings.pooling = "cls";
    else if (poolingConfig.pooling_mode_lasttoken === true) settings.pooling = "last_token";
    else if (poolingConfig.pooling_mode_mean_tokens === true) settings.pooling = "mean";
    else {
      const unsupported = Object.keys(poolingConfig).filter((key) => key.startsWith("pooling_mode_") && poolingConfig[key] === true).map((key) => key.slice("pooling_mode_".length));
      if (unsupported.length > 0) settings.warnings.push(`Its pooling (${unsupported.join(", ")}) is not supported; mean is suggested.`);
    }
  }
  const sentenceConfig = await read("config_sentence_transformers.json") as { prompts?: Record<string, string> } | null;
  const prompts = sentenceConfig?.prompts;
  if (prompts && typeof prompts === "object") {
    if (typeof prompts.query === "string") settings.queryPrefix = prompts.query;
    const document = prompts.document ?? prompts.passage ?? prompts.corpus;
    if (typeof document === "string") settings.documentPrefix = document;
  }
  return settings;
}

/** GET as JSON with a timeout; null on 404, MODEL_HUB_UNREACHABLE when the hub cannot be reached. */
function jsonFetcher(fetchImpl: HubFetch, timeoutMs: number): (url: string) => Promise<unknown> {
  return async (url) => {
    let response: Awaited<ReturnType<HubFetch>>;
    try {
      response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new HttpError(502, "MODEL_HUB_UNREACHABLE", `Hugging Face could not be reached (${error instanceof Error ? error.message : String(error)}). The server needs internet access to add a model.`);
    }
    if (response.status === 404 || response.status === 401) return null;
    if (!response.ok) throw new HttpError(502, "MODEL_HUB_UNREACHABLE", `Hugging Face answered with HTTP ${response.status}.`);
    return response.json();
  };
}
