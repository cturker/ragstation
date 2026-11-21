import { Worker } from "node:worker_threads";

/**
 * Where a worker script lives, next to the module that starts it. Under tsx (npm run dev, npm test) the modules
 * are .ts sources and the worker must be too; compiled (dist/), both are .js.
 */
export function workerScriptUrl(importMetaUrl: string, name: string): URL {
  return new URL(importMetaUrl.endsWith(".ts") ? `./${name}.ts` : `./${name}.js`, importMetaUrl);
}

/** Starts a worker for a script; a TypeScript script (development only) is loaded through tsx. */
export function spawnWorker(url: URL, workerData: Record<string, unknown>): Worker {
  if (!url.pathname.endsWith(".ts")) return new Worker(url, { workerData });
  // tsx's --import hook transforms TypeScript in a worker but does not map the NodeNext ".js" specifiers to their
  // ".ts" files there (tsx 4.21); registering tsx's API inside the worker does. Never used from dist/.
  const tsxApi = import.meta.resolve("tsx/esm/api");
  const code = `import { register } from ${JSON.stringify(tsxApi)}; register(); await import(${JSON.stringify(url.href)});`;
  return new Worker(code, { eval: true, workerData, execArgv: [] });
}
