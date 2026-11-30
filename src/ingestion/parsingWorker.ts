import { parentPort } from "node:worker_threads";
import { Document } from "@langchain/core/documents";
import { splitDocumentsInProcess } from "./chunking.js";
import { hashSourceFile, loadFileDocuments } from "./pipeline.js";
import type { ParsingRequest, ParsingResponse, PlainDocument } from "./parsingWorkerHost.js";

/**
 * Worker thread that reads files and splits documents into chunks (see parsingWorkerHost.ts for the protocol).
 * PDF/DOCX parsing, hashing and chunking are CPU-bound and synchronous in places, so in the main thread they
 * stopped the HTTP server for hundreds of milliseconds when an index job started.
 */

const port = parentPort;
if (!port) throw new Error("parsingWorker must run as a worker thread.");

const toPlain = (document: Document): PlainDocument => ({ pageContent: document.pageContent, metadata: document.metadata, id: document.id });

port.on("message", async (request: ParsingRequest) => {
  try {
    if (request.type === "hash-file") {
      port.postMessage({ type: "hash", id: request.id, hash: await hashSourceFile(request.filePath) } satisfies ParsingResponse);
      return;
    }
    if (request.type === "load-file") {
      const loaded = await loadFileDocuments(request.file);
      port.postMessage({ type: "documents", id: request.id, documents: loaded.documents.map(toPlain), warnings: loaded.warnings } satisfies ParsingResponse);
      return;
    }
    const chunks = await splitDocumentsInProcess(request.documents.map((document) => new Document(document)), request.options);
    port.postMessage({ type: "documents", id: request.id, documents: chunks.map(toPlain) } satisfies ParsingResponse);
  } catch (error) {
    port.postMessage({ type: "error", id: request.id, message: error instanceof Error ? error.message : String(error) } satisfies ParsingResponse);
  }
});
