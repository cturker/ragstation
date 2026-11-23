import type { Worker } from "node:worker_threads";
import { Document } from "@langchain/core/documents";
import { spawnWorker, workerScriptUrl } from "../workers/spawnWorker.js";
import { splitDocumentsInProcess, type ChunkingOptions } from "./chunking.js";
import { hashSourceFile, loadFileDocuments, type SourceFileToLoad } from "./pipeline.js";

/**
 * Runs file loading (PDF/DOC/DOCX/TXT/MD parsing, SHA-256) and chunking in a worker thread, so an index job never
 * stops the HTTP server while it reads documents. One worker is shared by every job. The worker accepts requests
 * as they arrive and does not queue them itself: the asynchronous parts (file reads, async loaders) of several
 * requests interleave, while the CPU-bound parts (PDF/DOCX parsing, hashing, splitting) run one after another on
 * the worker's single thread. Jobs share it request by request (one file or one split each), so a long file delays
 * the others but never the HTTP thread.
 *
 * Protocol (see parsingWorker.ts):
 *   main -> worker  { type: "load-file", id, file } | { type: "split", id, documents, options } | { type: "hash-file", id, filePath }
 *   worker -> main  { type: "documents", id, documents } | { type: "hash", id, hash } | { type: "error", id, message }
 *
 * A file that cannot be read rejects with the loader's own message, exactly as in-process, so per-file fault
 * tolerance (analyzeIndexingSource) is unchanged. If the worker itself dies (for example out of memory), every
 * request waiting on it fails with a clear error and the next request starts a new worker. While reading, a build
 * skips only the file that failed; when the worker dies during chunking, the whole index job fails.
 */

/** A document as it crosses the thread boundary (class instances do not survive structured cloning). */
export type PlainDocument = { pageContent: string; metadata: Record<string, any>; id?: string };

export type ParsingRequest =
  | { type: "load-file"; id: number; file: SourceFileToLoad }
  | { type: "split"; id: number; documents: PlainDocument[]; options: ChunkingOptions }
  | { type: "hash-file"; id: number; filePath: string };

export type ParsingResponse =
  | { type: "documents"; id: number; documents: PlainDocument[] }
  | { type: "hash"; id: number; hash: string }
  | { type: "error"; id: number; message: string };

/** What the index build needs to read and chunk documents; in-process (tests, CLI) or in the worker. */
export type SourceParser = {
  loadFile(file: SourceFileToLoad): Promise<Document[]>;
  splitDocuments(documents: Document[], options: ChunkingOptions): Promise<Document[]>;
  /**
   * SHA-256 of a file without parsing it (incremental re-index: unchanged files are not loaded). Optional for
   * test doubles; the build hashes in this thread when it is missing.
   */
  hashFile?(filePath: string): Promise<string>;
};

export const inProcessParser: SourceParser = {
  loadFile: loadFileDocuments,
  splitDocuments: splitDocumentsInProcess,
  hashFile: hashSourceFile,
};

export type ParsingWorkerClientOptions = {
  /** Worker script; defaults to parsingWorker (.ts under tsx, .js in dist). */
  workerUrl?: URL;
};

export type ParsingWorkerClient = SourceParser & {
  /** Stops the worker; requests still waiting on it are rejected. A later request starts a new one. */
  close(): Promise<void>;
  /** Requests waiting for an answer (tests, diagnostics). */
  pending(): number;
};

/** A request waiting for its answer, and the worker it was sent to (only that worker's end can fail it). */
type Pending = { worker: Worker; resolve: (message: ParsingResponse) => void; reject: (error: Error) => void };

const toDocument = (plain: PlainDocument) => new Document(plain);
const toPlain = (document: Document): PlainDocument => ({ pageContent: document.pageContent, metadata: document.metadata, id: document.id });

export function createParsingWorkerClient(options: ParsingWorkerClientOptions = {}): ParsingWorkerClient {
  let worker: Worker | null = null;
  let nextId = 1;
  const pending = new Map<number, Pending>();
  const closing = new WeakSet<Worker>();

  // Keeps the process alive only while there is work, so a CLI or test run can exit once it is done.
  const syncRef = () => {
    if (!worker) return;
    if (pending.size > 0) worker.ref();
    else worker.unref();
  };

  // A worker that ends fails only the requests it was given; requests already sent to a newer worker (started after
  // an "error" but before the old worker's "exit") or made while it was being stopped are not touched.
  const rejectRequestsOf = (ended: Worker, error: Error) => {
    for (const [id, item] of pending) {
      if (item.worker !== ended) continue;
      pending.delete(id);
      item.reject(error);
    }
  };

  const start = (): Worker => {
    const created = spawnWorker(options.workerUrl ?? workerScriptUrl(import.meta.url, "parsingWorker"), {});
    created.on("message", (message: ParsingResponse) => {
      const item = pending.get(message.id);
      if (!item) return;
      pending.delete(message.id);
      if (message.type === "error") item.reject(new Error(message.message));
      else item.resolve(message);
      syncRef();
    });
    const stopped = (error: Error) => {
      if (worker === created) worker = null;
      rejectRequestsOf(created, error);
      syncRef();
    };
    created.on("error", (error) => stopped(new Error(`The document parsing worker failed: ${error.message}`)));
    created.on("exit", (code) => stopped(new Error(closing.has(created)
      ? "The document parsing worker was stopped (the server is shutting down)."
      : `The document parsing worker stopped unexpectedly (exit code ${code}); it is started again for the next file.`)));
    return created;
  };

  const request = (build: (id: number) => ParsingRequest): Promise<ParsingResponse> => new Promise((resolve, reject) => {
    const target = (worker ??= start());
    const id = nextId++;
    pending.set(id, { worker: target, resolve, reject });
    try {
      target.postMessage(build(id));
    } catch (error) {
      // e.g. a DataCloneError: the request never reached the worker, so it must not stay pending (and keep it ref'd).
      pending.delete(id);
      syncRef();
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    syncRef();
  });

  const documentsOf = (message: ParsingResponse): Document[] => (message.type === "documents" ? message.documents.map(toDocument) : []);

  return {
    async loadFile(file) {
      return documentsOf(await request((id) => ({ type: "load-file", id, file })));
    },
    async splitDocuments(documents, chunking) {
      return documentsOf(await request((id) => ({ type: "split", id, documents: documents.map(toPlain), options: chunking })));
    },
    async hashFile(filePath) {
      const message = await request((id) => ({ type: "hash-file", id, filePath }));
      if (message.type !== "hash") throw new Error("The document parsing worker returned no hash.");
      return message.hash;
    },
    async close() {
      const current = worker;
      worker = null;
      if (!current) return;
      closing.add(current);
      await current.terminate();
      rejectRequestsOf(current, new Error("The document parsing worker was stopped (the server is shutting down)."));
    },
    pending: () => pending.size,
  };
}

let sharedClient: ParsingWorkerClient | null = null;

/** The parsing worker every index job uses (started on first use). */
export function getSharedParser(): SourceParser {
  sharedClient ??= createParsingWorkerClient();
  return sharedClient;
}

/** Stops the shared parsing worker (server shutdown, tests). */
export async function closeParsingWorker(): Promise<void> {
  const client = sharedClient;
  sharedClient = null;
  await client?.close();
}
