import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { Document } from "@langchain/core/documents";
import { Chroma } from "@langchain/community/vectorstores/chroma";
import { ChromaClient } from "chromadb";
import { ChatOpenAICompletions } from "@langchain/openai";
import { config } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { answerQuestion, type NeighbourChunkFetcher } from "../src/rag.js";

// Query embedding is stubbed: these tests never download the built-in model.
mock.method(BuiltinEmbeddings.prototype, "embedQuery", async () => [0.1, 0.2, 0.3]);
const EMBEDDING = { embeddingProvider: "builtin" as const, embeddingModel: "onnx-community/embeddinggemma-2-ONNX" };
const PHYSICAL = "rag_default_neighbours_v1";
const CHAT = {
  chatTarget: {
    source: "tenant" as const,
    serviceId: "llm-1",
    model: "test-model",
    connection: { serviceId: "llm-1", baseUrl: "http://chat.test/v1", apiKey: "secret-key-123", version: "v1" },
  },
};

/** A vector hit as Chroma's store returns it: [document, distance]. */
const hit = (documentId: string, chunkIndex: number, distance: number, text: string) =>
  [{ metadata: { documentId, chunkIndex, sourcePath: `data/a.md` }, pageContent: text }, distance];

/** A neighbouring chunk as getChunksByIndexes returns it. */
const neighbour = (chunkIndex: number, text: string) => new Document({
  pageContent: text,
  metadata: { documentId: "n42", chunkIndex, sourcePath: "data/a.md" },
});

function mockVector(t: any, hits: unknown[]) {
  t.mock.method(ChromaClient.prototype, "getCollection", async () => ({ count: async () => hits.length }) as any);
  t.mock.method(Chroma.prototype, "similaritySearchVectorWithScore", async () => hits as any);
}

const base = { collectionName: PHYSICAL, ...EMBEDDING, collectionVerified: true };
const FOUND_TEXT = "Annual leave. Employees may take in a calendar year";
const NEIGHBOUR_TEXT = "20 working days, prorated by start year";

describe("neighbouring passages in answerQuestion", () => {
  it("gives the chat model the neighbour too; sources and the neighbours block report the found passages", async (t) => {
    mockVector(t, [hit("a", 41, 0.1, FOUND_TEXT)]);
    const invoke = t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({ content: "An answer." }) as any);
    const audit: Record<string, unknown> = {};
    const result = await answerQuestion("how many days", {
      ...base, ...CHAT, runtimeConfig: config, neighbours: { window: null }, audit,
      fetchNeighbourChunks: async () => [neighbour(42, NEIGHBOUR_TEXT)],
    });
    const messages = invoke.mock.calls[0]!.arguments[0] as Array<{ content: string }>;
    const sent = messages.map((message) => String(message.content)).join("\n");
    assert.ok(sent.includes(NEIGHBOUR_TEXT), "the neighbour is in the context");
    assert.ok(sent.includes(FOUND_TEXT), "the passage found is in the context");
    assert.deepEqual(result.sources.map((source) => source.chunkIndex), [41], "sources list only the passages found");
    assert.deepEqual(result.neighbours, { applied: true, window: 1, added: 1 });
    assert.equal(typeof result.timings?.neighboursMs, "number");
    assert.deepEqual(audit.neighbours, { applied: true, window: 1, added: 1 });
  });

  it("asks for the chunks around the passages found (index ± window)", async (t) => {
    mockVector(t, [hit("a", 41, 0.1, FOUND_TEXT)]);
    t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({ content: "An answer." }) as any);
    const asked: number[][] = [];
    const fetchNeighbourChunks: NeighbourChunkFetcher = async (input) => {
      asked.push([...input.chunkIndexes]);
      return [neighbour(42, NEIGHBOUR_TEXT)];
    };
    await answerQuestion("how many days", {
      ...base, ...CHAT, runtimeConfig: config, neighbours: { window: 1 }, fetchNeighbourChunks,
    });
    assert.deepEqual(asked, [[40, 42]]);
  });

  it("a failed load never fails the answer: neighbours reports fetch_failed", async (t) => {
    mockVector(t, [hit("a", 41, 0.1, FOUND_TEXT)]);
    t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({ content: "An answer." }) as any);
    t.mock.method(console, "log", () => {});
    const audit: Record<string, unknown> = {};
    const result = await answerQuestion("how many days", {
      ...base, ...CHAT, runtimeConfig: config, neighbours: { window: null }, audit,
      fetchNeighbourChunks: async () => { throw new Error("boom"); },
    });
    assert.equal(result.answer, "An answer.");
    assert.deepEqual(result.neighbours, { applied: false, window: 1, added: 0, reason: "fetch_failed" });
    assert.deepEqual(audit.neighbours, { applied: false, window: 1, added: 0 });
  });

  it("without neighbours the loader is never called and nothing extra is reported", async (t) => {
    mockVector(t, [hit("a", 41, 0.1, FOUND_TEXT)]);
    t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({ content: "An answer." }) as any);
    const result = await answerQuestion("how many days", {
      ...base, ...CHAT, runtimeConfig: config,
      fetchNeighbourChunks: async () => { throw new Error("must not be called"); },
    });
    assert.equal("neighbours" in result, false);
    assert.equal("neighboursMs" in result.timings!, false);
  });
});