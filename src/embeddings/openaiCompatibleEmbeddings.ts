import { Embeddings } from "@langchain/core/embeddings";
import type { FetchLike } from "../providers/openaiCompatible.js";
import type { QueryEmbeddingHooks } from "./builtin.js";
import type { DocumentRequestOptions, EmbeddingScheduler, EmbedKind } from "./scheduler.js";

/**
 * Embeddings from any OpenAI-compatible `/v1/embeddings` API (Ollama, LM Studio, vLLM, OpenAI...). Every call
 * goes through the target's EmbeddingScheduler (queries first and merged, document batches round-robin by job),
 * and every HTTP request carries an abort signal, so a search whose client gave up is never sent, or is cancelled
 * when every search in its merged call gave up.
 *
 * Not LangChain's OpenAIEmbeddings: it cannot take an abort signal per call.
 */

/** Error for a non-2xx answer; `status` makes classifyProviderError report it as the provider's own error. */
export class EmbeddingHttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "EmbeddingHttpError";
  }
}

export type OpenAICompatibleEmbeddingsFields = {
  model: string;
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  batchSize: number;
  scheduler: EmbeddingScheduler;
  fetch?: FetchLike;
};

/** One request to POST {baseUrl}/embeddings; vectors come back in input order. */
export async function postEmbeddings(input: {
  baseUrl: string;
  apiKey: string;
  model: string;
  texts: string[];
  timeoutMs: number;
  signal?: AbortSignal;
  fetch?: FetchLike;
}): Promise<number[][]> {
  const fetchImpl = input.fetch ?? fetch;
  const signals = [AbortSignal.timeout(input.timeoutMs), ...(input.signal ? [input.signal] : [])];
  const response = await fetchImpl(`${input.baseUrl.replace(/\/+$/, "")}/embeddings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${input.apiKey}`,
    },
    // float, not base64: some local servers do not support base64.
    body: JSON.stringify({ model: input.model, input: input.texts, encoding_format: "float" }),
    // Redirects are not followed (as in the GET /models checks): document text and the key only go to the URL
    // the admin entered; a redirect fails as an HTTP error instead.
    redirect: "manual",
    signal: AbortSignal.any(signals),
  });
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const body = await response.json() as { error?: { message?: unknown } | string; message?: unknown };
      const detail = typeof body?.error === "string" ? body.error : body?.error?.message ?? body?.message;
      if (typeof detail === "string" && detail.trim()) message = detail.trim();
    } catch {
      // Not JSON: keep the status.
    }
    throw new EmbeddingHttpError(message, response.status);
  }
  const body = await response.json() as { data?: Array<{ index?: number; embedding?: unknown }> };
  if (!Array.isArray(body?.data)) throw new Error("The embedding service returned no data array.");
  const vectors: number[][] = new Array(input.texts.length);
  body.data.forEach((item, position) => {
    const index = typeof item.index === "number" ? item.index : position;
    if (Array.isArray(item.embedding)) vectors[index] = item.embedding as number[];
  });
  if (vectors.length !== input.texts.length || vectors.some((vector) => !vector)) {
    throw new Error(`The embedding service returned ${body.data.length} vectors for ${input.texts.length} texts.`);
  }
  return vectors;
}

function isRetryable(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (error instanceof EmbeddingHttpError) return error.status === 429 || error.status >= 500;
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return false;
  return true; // network errors
}

/** The scheduler's backend for one service + model: one retry for overload, server and network errors. */
export function createOpenAICompatibleBackend(fields: Omit<OpenAICompatibleEmbeddingsFields, "scheduler" | "batchSize">) {
  return async (texts: string[], _kind: EmbedKind, signal: AbortSignal): Promise<number[][]> => {
    const send = () => postEmbeddings({ ...fields, texts, signal });
    try {
      return await send();
    } catch (error) {
      if (!isRetryable(error, signal)) throw error;
      return send();
    }
  };
}

export class OpenAICompatibleEmbeddings extends Embeddings {
  readonly model: string;
  private readonly batchSize: number;
  private readonly scheduler: EmbeddingScheduler;

  constructor(fields: OpenAICompatibleEmbeddingsFields) {
    super({});
    this.model = fields.model;
    this.batchSize = fields.batchSize;
    this.scheduler = fields.scheduler;
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    const vectors: number[][] = [];
    for (let start = 0; start < texts.length; start += this.batchSize) {
      vectors.push(...await this.embedDocumentBatch(texts.slice(start, start + this.batchSize)));
    }
    return vectors;
  }

  /** One document batch, queued by job (round-robin between jobs); `signal` takes it out of the queue. */
  embedDocumentBatch(texts: string[], options: DocumentRequestOptions = {}): Promise<number[][]> {
    return this.scheduler.embedDocuments(texts, options);
  }

  /** `hooks` report the query's stage (retrieve/query); `hooks.signal` takes it out of the queue. */
  embedQuery(text: string, hooks: QueryEmbeddingHooks = {}): Promise<number[]> {
    return this.scheduler.embedQuery(text, { signal: hooks.signal, onWaiting: hooks.onWaiting, onStart: hooks.onStart });
  }
}
