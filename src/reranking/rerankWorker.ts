import { parentPort, workerData } from "node:worker_threads";
import { serveModelWorker } from "../workers/modelWorkerClient.js";
import { isValidModelId } from "../localModels/types.js";
import { loadRerankModelWithTransformers, type RerankPayload } from "./builtinReranker.js";
import { getBuiltinRerankModelSpec, type BuiltinRerankModelSpec } from "./models.js";

/**
 * Worker thread that owns a built-in rerank model (see ../workers/modelWorkerClient.ts for the protocol). Inference
 * blocks this thread, not the HTTP server.
 */

if (!parentPort) throw new Error("rerankWorker must run as a worker thread.");

// The spec comes with the job: a model an admin added is only known to the main thread's catalog.
const { modelId, spec: givenSpec, cacheDir, threads } = workerData as { modelId: string; spec?: BuiltinRerankModelSpec; cacheDir: string; threads?: number };

serveModelWorker<RerankPayload, number[]>(parentPort, async (reportProgress) => {
  const spec = givenSpec ?? getBuiltinRerankModelSpec(modelId);
  // The id becomes a download URL and a cache folder: only Hugging Face ids (owner/name).
  if (!spec || !isValidModelId(spec.id)) throw new Error(`${modelId} is not a supported built-in rerank model.`);
  const model = await loadRerankModelWithTransformers(spec, cacheDir, { threads, onProgress: reportProgress });
  return (payload) => model.score(payload.query, payload.texts);
});
