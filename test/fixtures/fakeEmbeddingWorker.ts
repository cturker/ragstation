import { parentPort, workerData } from "node:worker_threads";

/**
 * Stand-in for src/embeddings/builtinWorker.ts (same protocol, see src/workers/modelWorkerClient.ts) for tests:
 * no model, no download. Each run blocks this thread for `busyMs` (like synchronous ONNX inference), returns
 * [text length, 1] per text, and exits the thread when a text contains `crashOnText`. `failLoad` reports a load error.
 */

const options = workerData as { busyMs?: number; failLoad?: string; crashOnText?: string };
const port = parentPort!;

if (options.failLoad) {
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
    const vectors = texts.map((text) => Float32Array.from([text.length, 1]));
    port.postMessage({ type: "result", id: message.id, result: vectors }, vectors.map((vector) => vector.buffer));
  });
  port.postMessage({ type: "loaded" });
}
