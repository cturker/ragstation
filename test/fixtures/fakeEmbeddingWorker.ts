import { parentPort, workerData } from "node:worker_threads";

/**
 * Stand-in for src/embeddings/builtinWorker.ts (same protocol, see src/workers/modelWorkerClient.ts) for tests:
 * no model, no download. Each run blocks this thread for `busyMs` (like synchronous ONNX inference), returns
 * [text length, 1] per text, and exits the thread when a text contains `crashOnText`. `failLoad` reports a load error.
 */

const options = workerData as {
  busyMs?: number;
  failLoad?: string;
  /** Never reports "loaded" (a download that goes on), and stays alive until it is terminated. */
  neverLoad?: boolean;
  crashOnText?: string;
  /** Posts these "progress" messages before "loaded" (a download in progress). */
  progress?: Array<{ file: string; loaded: number; total: number }>;
  /** Returns the model spec the host passed instead of text lengths: [dimensions, query prefix length, document prefix length, pooling code]. */
  echoSpec?: boolean;
  spec?: { dimensions: number; queryPrefix: string; documentPrefix: string; pooling: string };
};
const port = parentPort!;

if (options.neverLoad) {
  setInterval(() => {}, 1000);
} else if (options.failLoad) {
  port.postMessage({ type: "load-error", message: options.failLoad });
} else {
  port.on("message", (message: { type: string; id: number; payload: string[] }) => {
    if (message.type !== "run") return;
    const texts = message.payload;
    if (options.crashOnText && texts.some((text) => text.includes(options.crashOnText!))) process.exit(3);
    const until = Date.now() + (options.busyMs ?? 0);
    while (Date.now() < until) {
      // Busy wait: blocks this thread the way inference does.
    }
    const poolingCodes: Record<string, number> = { model: 0, mean: 1, cls: 2, last_token: 3 };
    const vectors = texts.map((text) => options.echoSpec && options.spec
      ? Float32Array.from([options.spec.dimensions, options.spec.queryPrefix.length, options.spec.documentPrefix.length, poolingCodes[options.spec.pooling] ?? -1])
      : Float32Array.from([text.length, 1]));
    port.postMessage({ type: "result", id: message.id, result: vectors }, vectors.map((vector) => vector.buffer));
  });
  for (const step of options.progress ?? []) port.postMessage({ type: "progress", ...step });
  port.postMessage({ type: "loaded" });
}
