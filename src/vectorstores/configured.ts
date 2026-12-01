import { ChromaVectorStore } from "./chroma.js";
import type { VectorStore } from "./types.js";

/**
 * The vector store a runtime config points at: today its Chroma server (RAG_CHROMA_URL). One adapter (and client) per
 * address, kept for the life of the process, so the client's server checks are not repeated for every call.
 * Indexing, retrieval, readiness and cleanup reach the database only through this store.
 */
const chromaStores = new Map<string, ChromaVectorStore>();

export function configuredVectorStore(runtimeConfig: { chromaUrl: string }): VectorStore {
  let store = chromaStores.get(runtimeConfig.chromaUrl);
  if (!store) {
    store = new ChromaVectorStore({ url: runtimeConfig.chromaUrl });
    chromaStores.set(runtimeConfig.chromaUrl, store);
  }
  return store;
}
