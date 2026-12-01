import { parentPort, workerData } from "node:worker_threads";
import { serveModelWorker } from "../workers/modelWorkerClient.js";
import { loadBuiltinModelWithTransformers } from "./builtin.js";
import { getBuiltinEmbeddingModelSpec } from "./models.js";

/**
 * Worker thread that owns a built-in embedding model (see builtinWorkerHost.ts). Inference blocks this thread, not
 * the HTTP server. transformers.js is only ever loaded here.
 */

if (!parentPort) throw new Error("builtinWorker must run as a worker thread.");

const { modelId, cacheDir, threads } = workerData as { modelId: string; cacheDir: string; threads?: number };

serveModelWorker<string[], Float32Array[]>(parentPort, async () => {
  const spec = getBuiltinEmbeddingModelSpec(modelId);
  if (!spec) throw new Error(`${modelId} is not a supported built-in embedding model.`);
  const model = await loadBuiltinModelWithTransformers(spec, cacheDir, { threads });
  return async (texts) => (await model.embed(texts)).map((vector) => Float32Array.from(vector));
}, (vectors) => vectors.map((vector) => vector.buffer as ArrayBuffer));
