import { closeModelWorkers, startModelWorker } from "../workers/modelWorkerClient.js";
import { workerScriptUrl } from "../workers/spawnWorker.js";
import type { BuiltinModelLoader, LoadedBuiltinModel } from "./builtin.js";

/**
 * Runs a built-in embedding model in a worker thread (see ../workers/modelWorkerClient.ts for the protocol and the
 * queue). The order of calls is decided before that, by the model's EmbeddingScheduler (scheduler.ts), which sends
 * one call at a time; the worker client's small queue only keeps queries ahead if it ever holds more.
 *
 * Payload: the texts to embed; result: one Float32Array per text.
 */

export type WorkerModelLoaderOptions = {
  /** Worker script; defaults to builtinWorker (.ts under tsx, .js in dist). */
  workerUrl?: URL;
  /** Extra data for the worker (tests use it to configure a fake worker). */
  workerData?: Record<string, unknown>;
};

export function defaultBuiltinWorkerUrl(): URL {
  return workerScriptUrl(import.meta.url, "builtinWorker");
}

/** Stops every built-in model worker (server shutdown, tests). Requests still waiting are rejected. */
export async function closeBuiltinWorkers(): Promise<void> {
  await closeModelWorkers();
}

/** A BuiltinModelLoader that loads the model in a worker thread (the default for BuiltinEmbeddings). */
export function createWorkerModelLoader(options: WorkerModelLoaderOptions = {}): BuiltinModelLoader {
  return async (spec, cacheDir, loadOptions) => {
    const worker = await startModelWorker<string[], Float32Array[]>(
      options.workerUrl ?? defaultBuiltinWorkerUrl(),
      { ...options.workerData, modelId: spec.id, spec, cacheDir, threads: loadOptions?.threads },
      `built-in embedding (${spec.id})`,
      { signal: loadOptions?.signal, onProgress: loadOptions?.onProgress },
    );
    const model: LoadedBuiltinModel = {
      embed: async (texts, embedOptions = {}) => (await worker.run(texts, embedOptions)).map((vector) => Array.from(vector)),
      onStopped: (listener) => worker.onStopped(listener),
      close: () => worker.close(),
    };
    return model;
  };
}

export const loadBuiltinModelInWorker: BuiltinModelLoader = createWorkerModelLoader();
