import type { Document } from "@langchain/core/documents";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";

export type ChunkingOptions = { chunkSize: number; chunkOverlap: number };

/** Splits documents into chunks (in this thread; the parsing worker runs the same function). */
export function splitDocumentsInProcess(documents: Document[], options: ChunkingOptions): Promise<Document[]> {
  return new RecursiveCharacterTextSplitter(options).splitDocuments(documents);
}
