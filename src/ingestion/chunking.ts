import type { Document } from "@langchain/core/documents";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";

/**
 * Version of how files become chunks: the loaders (pipeline.ts), text normalization and the splitter below.
 * Recorded in the index snapshot; an incremental re-index copies chunks only from an index built with the same
 * version. Raise it whenever a change would turn the same file into different chunks or metadata.
 */
export const INDEX_FORMAT_VERSION = 1;

export type ChunkingOptions = { chunkSize: number; chunkOverlap: number };

/** Splits documents into chunks (in this thread; the parsing worker runs the same function). */
export function splitDocumentsInProcess(documents: Document[], options: ChunkingOptions): Promise<Document[]> {
  return new RecursiveCharacterTextSplitter(options).splitDocuments(documents);
}
