import { parentPort, workerData } from "node:worker_threads";
import { serveModelWorker } from "../workers/modelWorkerClient.js";
import { loadRerankModelWithTransformers, type RerankPayload } from "./builtinReranker.js";
import { getBuiltinRerankModelSpec } from "./models.js";

/**
 * Worker thread that owns a built-in rerank model (see ../workers/modelWorkerClient.ts for the protocol). Inference
 * blocks this thread, not the HTTP server.
 */

if (!parentPort) throw new Error("rerankWorker must run as a worker thread.");

const { modelId, cacheDir, threads } = workerData as { modelId: string; cacheDir: string; threads?: number };

serveModelWorker<RerankPayload, number[]>(parentPort, async () => {
  const spec = getBuiltinRerankModelSpec(modelId);
  if (!spec) throw new Error(`${modelId} is not a supported built-in rerank model.`);
  const model = await loadRerankModelWithTransformers(spec, cacheDir, { threads });
  return (payload) => model.score(payload.query, payload.texts);
});
