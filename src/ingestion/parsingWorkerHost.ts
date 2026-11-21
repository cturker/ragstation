import type { Worker } from "node:worker_threads";
import { Document } from "@langchain/core/documents";
import { spawnWorker, workerScriptUrl } from "../workers/spawnWorker.js";
import { splitDocumentsInProcess, type ChunkingOptions } from "./chunking.js";
import { loadFileDocuments, type SourceFileToLoad } from "./pipeline.js";

/**
 * Runs file loading (PDF/DOC/DOCX/TXT/MD parsing, SHA-256) and chunking in a worker thread, so an index job never
 * stops the HTTP server while it reads documents. One worker is shared by every job: requests are handled one
 * file (or one split) at a time, jobs interleave between files.
 *
 * Protocol (see parsingWorker.ts):
 *   main -> worker  { type: "load-file", id, file } | { type: "split", id, documents, options }
 *   worker -> main  { type: "documents", id, documents } | { type: "error", id, message }
 *
 * A file that cannot be read rejects with the loader's own message, exactly as in-process, so per-file fault
 * tolerance (analyzeIndexingSource) is unchanged. If the worker itself dies (out of memory on a huge file), the
 * request that was running fails and the next request starts a new worker.
 */

/** A document as it crosses the thread boundary (class instances do not survive structured cloning). */
export type PlainDocument = { pageContent: string; metadata: Record<string, any>; id?: string };

export type ParsingRequest =
  | { type: "load-file"; id: number; file: SourceFileToLoad }
  | { type: "split"; id: number; documents: PlainDocument[]; options: ChunkingOptions };

export type ParsingResponse =
  | { type: "documents"; id: number; documents: PlainDocument[] }
  | { type: "error"; id: number; message: string };

/** What the index build needs to read and chunk documents; in-process (tests, CLI) or in the worker. */
export type SourceParser = {
  loadFile(file: SourceFileToLoad): Promise<Document[]>;
  splitDocuments(documents: Document[], options: ChunkingOptions): Promise<Document[]>;
};

export const inProcessParser: SourceParser = {
  loadFile: loadFileDocuments,
  splitDocuments: splitDocumentsInProcess,
};

export type ParsingWorkerClientOptions = {
  /** Worker script; defaults to parsingWorker (.ts under tsx, .js in dist). */
  workerUrl?: URL;
};

export type ParsingWorkerClient = SourceParser & {
  /** Stops the worker; requests still waiting are rejected. A later request starts a new one. */
  close(): Promise<void>;
  /** Requests waiting for an answer (tests, diagnostics). */
  pending(): number;
};

type Pending = { resolve: (documents: PlainDocument[]) => void; reject: (error: Error) => void };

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

  const rejectAll = (error: Error) => {
    const waiting = [...pending.values()];
    pending.clear();
    waiting.forEach((item) => item.reject(error));
  };

  const start = (): Worker => {
    const created = spawnWorker(options.workerUrl ?? workerScriptUrl(import.meta.url, "parsingWorker"), {});
    created.on("message", (message: ParsingResponse) => {
      const item = pending.get(message.id);
      if (!item) return;
      pending.delete(message.id);
      if (message.type === "documents") item.resolve(message.documents);
      else item.reject(new Error(message.message));
      syncRef();
    });
    const stopped = (error: Error) => {
      if (worker === created) worker = null;
      rejectAll(error);
    };
    created.on("error", (error) => stopped(new Error(`The document parsing worker failed: ${error.message}`)));
    created.on("exit", (code) => stopped(new Error(closing.has(created)
      ? "The document parsing worker was stopped (the server is shutting down)."
      : `The document parsing worker stopped unexpectedly (exit code ${code}); it is started again for the next file.`)));
    return created;
  };

  const request = (build: (id: number) => ParsingRequest): Promise<PlainDocument[]> => new Promise((resolve, reject) => {
    worker ??= start();
    const id = nextId++;
    pending.set(id, { resolve, reject });
    worker.postMessage(build(id));
    syncRef();
  });

  return {
    async loadFile(file) {
      return (await request((id) => ({ type: "load-file", id, file }))).map(toDocument);
    },
    async splitDocuments(documents, chunking) {
      return (await request((id) => ({ type: "split", id, documents: documents.map(toPlain), options: chunking }))).map(toDocument);
    },
    async close() {
      const current = worker;
      worker = null;
      if (!current) return;
      closing.add(current);
      await current.terminate();
      rejectAll(new Error("The document parsing worker was stopped (the server is shutting down)."));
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
