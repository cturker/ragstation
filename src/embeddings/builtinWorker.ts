import { parentPort, workerData } from "node:worker_threads";
import { serveModelWorker } from "../workers/modelWorkerClient.js";
import { isValidModelId } from "../localModels/types.js";
import { loadBuiltinModelWithTransformers } from "./builtin.js";
import { getBuiltinEmbeddingModelSpec, type BuiltinEmbeddingModelSpec } from "./models.js";

/**
 * Worker thread that owns a built-in embedding model (see builtinWorkerHost.ts). Inference blocks this thread, not
 * the HTTP server. transformers.js is only ever loaded here.
 */

if (!parentPort) throw new Error("builtinWorker must run as a worker thread.");

// The spec comes with the job: a model an admin added is only known to the main thread's catalog.
const { modelId, spec: givenSpec, cacheDir, threads } = workerData as { modelId: string; spec?: BuiltinEmbeddingModelSpec; cacheDir: string; threads?: number };

serveModelWorker<string[], Float32Array[]>(parentPort, async (reportProgress) => {
  const spec = givenSpec ?? getBuiltinEmbeddingModelSpec(modelId);
  // The id becomes a download URL and a cache folder: only Hugging Face ids (owner/name).
  if (!spec || !isValidModelId(spec.id)) throw new Error(`${modelId} is not a supported built-in embedding model.`);
  const model = await loadBuiltinModelWithTransformers(spec, cacheDir, { threads, onProgress: reportProgress });
  return async (texts) => (await model.embed(texts)).map((vector) => Float32Array.from(vector));
}, (vectors) => vectors.map((vector) => vector.buffer as ArrayBuffer));
