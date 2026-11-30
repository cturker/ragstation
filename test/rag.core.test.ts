import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { Chroma } from "@langchain/community/vectorstores/chroma";
import { ChromaClient } from "chromadb";
import { ChatOpenAICompletions } from "@langchain/openai";
import { config, type ResolvedConfig } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import path from "node:path";
import {
  answerQuestion,
  buildSystemPrompt,
  describeSourceLocation,
  overFetchCount,
  removeOverlappingSources,
  RagQueryError,
  retrieveSources,
  selectSourcesForGeneration,
  sourceLocation,
  stripNoAnswerSignal,
  type RagSource,
} from "../src/rag.js";

// Query embedding is stubbed: these tests never download the built-in model.
mock.method(BuiltinEmbeddings.prototype, "embedQuery", async () => [0.1, 0.2, 0.3]);
const EMBEDDING = { embeddingProvider: "builtin" as const, embeddingModel: "onnx-community/embeddinggemma-2-ONNX" };

const chatEnabledConfig: ResolvedConfig = config;

/** The tenant's chat choice (admin panel: Chat services): a chat service and a model. */
const CHAT = {
  chatTarget: {
    source: "tenant" as const,
    serviceId: "llm-1",
    model: "test-model",
    connection: { serviceId: "llm-1", baseUrl: "http://chat.test/v1", apiKey: "secret-key-123", version: "v1" },
  },
};

describe("rag core", () => {
  it("NO_RELEVANT_CONTEXT reports the effective retrievalK in error details", async (t) => {
    const runtimeConfig = {
      ...chatEnabledConfig,
      retrievalK: 9,
      retrievalDistanceThreshold: 0.5,
    };

    t.mock.method(ChromaClient.prototype, "getCollection", async () => ({
      count: async () => 1,
    }) as any);

    t.mock.method(Chroma.prototype, "similaritySearchVectorWithScore", async (_vector: number[], k: number) => {
      assert.equal(k, overFetchCount(2), "more than k, so near-copies can be replaced");

      return [[
        {
          metadata: {
            documentId: "doc-1",
          },
          pageContent: "irrelevant chunk",
        },
        0.9,
      ]] as any;
    });

    await assert.rejects(
      answerQuestion("thresholded question", {
        collectionName: "test-core-collection", ...EMBEDDING, ...CHAT,
        runtimeConfig,
        retrievalK: 2,
      }),
      (error) => {
        assert.ok(error instanceof RagQueryError);
        assert.equal(error.code, "NO_RELEVANT_CONTEXT");
        assert.equal(error.details?.retrievalK, 2);
        assert.notEqual(error.details?.retrievalK, runtimeConfig.retrievalK);
        assert.equal(error.details?.distanceScoreThreshold, 0.5);
        return true;
      },
    );
  });
});

describe("stripNoAnswerSignal", () => {
  it("removes exact and loosely formatted no-answer markers", () => {
    assert.equal(stripNoAnswerSignal("__NO_ANSWER_FROM_CONTEXT__"), "");
    assert.equal(stripNoAnswerSignal("**NO_ANSWER_FROM_CONTEXT**"), "");
    assert.equal(stripNoAnswerSignal("`no answer from context`."), "");
  });

  it("keeps the answer when a marker is appended to it", () => {
    assert.equal(
      stripNoAnswerSignal("Murat Karakaya üniversitede hocadır.\n\n**NO_ANSWER_FROM_CONTEXT**"),
      "Murat Karakaya üniversitede hocadır.",
    );
    assert.equal(stripNoAnswerSignal("Çanakkale 1915."), "Çanakkale 1915.");
  });
});

describe("retrieveSources", () => {
  it("returns source paths relative to the project root", async (t) => {
    const projectRoot = path.resolve("project-root");
    const runtimeConfig = { ...config, projectRoot, retrievalDistanceThreshold: 1 };

    t.mock.method(ChromaClient.prototype, "getCollection", async () => ({
      count: async () => 2,
    }) as any);
    t.mock.method(Chroma.prototype, "similaritySearchVectorWithScore", async () => [
      [{ metadata: { documentId: "a", sourcePath: path.join(projectRoot, "data", "docs", "a.txt") }, pageContent: "a" }, 0.1],
      [{ metadata: { documentId: "b", sourcePath: path.resolve("elsewhere", "b.txt") }, pageContent: "b" }, 0.2],
    ] as any);

    const result = await retrieveSources("question", { collectionName: "test-core-collection", ...EMBEDDING, runtimeConfig });

    assert.deepEqual(result.sources.map((source) => source.sourcePath), [
      "data/docs/a.txt",
      path.resolve("elsewhere", "b.txt"),
    ]);
  });

  it("returns the location fields a chunk carries, only when valid, and labels them for the LLM", async (t) => {
    const runtimeConfig = { ...config, retrievalDistanceThreshold: 1 };
    t.mock.method(ChromaClient.prototype, "getCollection", async () => ({ count: async () => 3 }) as any);
    t.mock.method(Chroma.prototype, "similaritySearchVectorWithScore", async () => [
      [{ metadata: { documentId: "p", sourcePath: "data/h.pdf", sourceType: "pdf", pageNumber: 2, pageEnd: 3 }, pageContent: "pdf" }, 0.1],
      [{ metadata: { documentId: "x", sourcePath: "data/o.xlsx", sourceType: "xlsx", sheet: "Offices", rowStart: 2, rowEnd: 21, section: "  " }, pageContent: "xlsx" }, 0.2],
      // Invalid values (a page 0, an end page before the start, text pages) are dropped, not passed through.
      [{ metadata: { documentId: "t", sourcePath: "data/n.txt", sourceType: "text", pageNumber: 0, pageEnd: "4", slideNumber: 1.5 }, pageContent: "txt" }, 0.3],
    ] as any);

    const result = await retrieveSources("question", { collectionName: "c", ...EMBEDDING, runtimeConfig });
    const [pdf, xlsx, txt] = result.sources;
    assert.equal(pdf.pageNumber, 2);
    assert.equal(pdf.pageEnd, 3);
    assert.deepEqual([xlsx.sheet, xlsx.rowStart, xlsx.rowEnd, "section" in xlsx], ["Offices", 2, 21, false]);
    assert.equal("pageNumber" in txt || "pageEnd" in txt || "slideNumber" in txt, false);

    const prompt = buildSystemPrompt(result.sources);
    assert.match(prompt, /Source 1 \| file=data\/h\.pdf \| location=pages 2-3 \| type=pdf/);
    assert.match(prompt, /Source 2 \| file=data\/o\.xlsx \| location=sheet Offices, rows 2-21 \| type=xlsx/);
    assert.match(prompt, /Source 3 \| file=data\/n\.txt \| type=text\n/);
  });
});

describe("near-copies in search results", () => {
  const text = (n: number) => Array.from({ length: 12 }, (_, i) => `Sentence ${n}.${i} about leave.`).join(" ");
  it("leaves out a neighbouring chunk that repeats the better one through overlap, and identical texts", () => {
    const a = text(1);
    const overlapping = `${a.slice(-150)} ${text(2)}`.slice(0, a.length);
    const sources: RagSource[] = [
      { sourcePath: "f.md", chunkIndex: 4, content: a, distanceScore: 0.1 },
      { sourcePath: "f.md", chunkIndex: 5, content: overlapping, distanceScore: 0.2 },
      { sourcePath: "g.md", chunkIndex: 9, content: a, distanceScore: 0.3 },
      { sourcePath: "f.md", chunkIndex: 7, content: text(3), distanceScore: 0.4 },
      { sourcePath: "h.md", chunkIndex: 5, content: overlapping, distanceScore: 0.5 },
    ];
    assert.deepEqual(removeOverlappingSources(sources).map((source) => source.distanceScore), [0.1, 0.4, 0.5]);
  });

  it("keeps neighbouring chunks that share little text", () => {
    const sources: RagSource[] = [
      { sourcePath: "f.md", chunkIndex: 1, content: text(1) },
      { sourcePath: "f.md", chunkIndex: 2, content: text(2) },
    ];
    assert.equal(removeOverlappingSources(sources).length, 2);
  });

  it("asks for three times k, at most 150, never less than k", () => {
    assert.deepEqual([overFetchCount(5), overFetchCount(50), overFetchCount(60)], [15, 150, 150]);
  });
});

describe("source locations", () => {
  it("keeps valid fields and describes them", () => {
    assert.deepEqual(sourceLocation({ pageNumber: 4, pageEnd: 4, slideNumber: 2, section: " A > B ", sheet: "", rowStart: 5, rowEnd: 5 }), {
      pageNumber: 4, slideNumber: 2, section: "A > B", rowStart: 5, rowEnd: 5,
    });
    assert.equal(describeSourceLocation({ pageNumber: 4 }), "page 4");
    assert.equal(describeSourceLocation({ slideNumber: 7, section: "Intro" }), "slide 7, section Intro");
    assert.equal(describeSourceLocation({ rowStart: 5, rowEnd: 5 }), "row 5");
    assert.equal(describeSourceLocation({}), undefined);
  });
});

describe("answer generation with the optional chat LLM", () => {
  function mockRetrieval(t: { mock: { method: (...args: any[]) => unknown } }) {
    t.mock.method(ChromaClient.prototype, "getCollection", async () => ({ count: async () => 1 }) as any);
    t.mock.method(Chroma.prototype, "similaritySearchVectorWithScore", async () => [
      [{ metadata: { documentId: "doc-1", sourcePath: "data/a.txt" }, pageContent: "Murat Karakaya is a professor." }, 0.1],
    ] as any);
  }

  it("rejects /query with CHAT_NOT_CONFIGURED when no chat LLM is configured", async () => {
    await assert.rejects(
      answerQuestion("q", { collectionName: "c", ...EMBEDDING, runtimeConfig: config }),
      (error) => {
        assert.ok(error instanceof RagQueryError);
        assert.equal(error.code, "CHAT_NOT_CONFIGURED");
        assert.equal(error.statusCode, 503);
        return true;
      },
    );
  });

  it("returns the generated answer and the global chat model", async (t) => {
    mockRetrieval(t);
    t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({ content: "He is a professor." }) as any);

    const result = await answerQuestion("Who is Murat Karakaya?", { collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: chatEnabledConfig });
    assert.equal(result.answer, "He is a professor.");
    assert.equal(result.chatModel, "test-model");
    assert.equal(result.sources.length, 1);
  });

  it("maps provider and connection failures to clear errors without leaking the API key", async (t) => {
    mockRetrieval(t);
    const invoke = t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => {
      throw Object.assign(new Error("Incorrect API key provided: secret-key-123"), { status: 401 });
    });

    await assert.rejects(answerQuestion("q", { collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: chatEnabledConfig }), (error) => {
      assert.ok(error instanceof RagQueryError);
      assert.equal(error.code, "CHAT_PROVIDER_ERROR");
      assert.equal(error.statusCode, 502);
      assert.equal(error.details?.upstreamStatus, 401);
      assert.ok(!JSON.stringify({ message: error.message, details: error.details }).includes("secret-key-123"));
      return true;
    });

    invoke.mock.mockImplementation(async () => {
      throw Object.assign(new Error("Connection error."), { name: "APIConnectionError" });
    });
    await assert.rejects(answerQuestion("q", { collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: chatEnabledConfig }), (error) => {
      assert.ok(error instanceof RagQueryError);
      assert.equal(error.code, "CHAT_PROVIDER_UNREACHABLE");
      assert.equal(error.statusCode, 503);
      return true;
    });
  });
});

describe("generation context and prompt", () => {
  const sources: RagSource[] = Array.from({ length: 5 }, (_, index) => ({
    documentId: `doc-${index}`,
    content: "x".repeat(400),
  }));

  it("sends every retrieved source unless chat.maxContextTokens caps it", () => {
    assert.equal(selectSourcesForGeneration(sources, chatEnabledConfig).length, 5);

    const capped = { ...chatEnabledConfig, chat: { ...chatEnabledConfig.chat, maxContextTokens: 700 } };
    const selected = selectSourcesForGeneration(sources, capped);
    assert.ok(selected.length >= 1 && selected.length < 5);
  });

  it("uses a domain-neutral grounding prompt", () => {
    const prompt = buildSystemPrompt(sources.slice(0, 1));
    assert.doesNotMatch(prompt, /tax|ruling|Turkish/i);
    assert.match(prompt, /__NO_ANSWER_FROM_CONTEXT__/);
    assert.match(prompt, /language of the question/);
  });

  describe("why an answer stopped (logged as details.cause)", () => {
    const failing = (t: any, invoke: (options: any) => Promise<unknown>) => {
      t.mock.method(ChromaClient.prototype, "getCollection", async () => ({ count: async () => 1 }) as any);
      t.mock.method(Chroma.prototype, "similaritySearchVectorWithScore", async () => [
        [{ metadata: { documentId: "doc-1", sourcePath: "data/a.txt" }, pageContent: "A passage." }, 0.1],
      ] as any);
      t.mock.method(ChatOpenAICompletions.prototype, "invoke", async (_messages: unknown, options: any) => invoke(options));
    };
    const waitForAbort = (options: any) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(Object.assign(new Error("Request was aborted."), { name: "AbortError" })), { once: true });
    });
    const logged: any[] = [];
    const logEvent = (event: any) => { logged.push(event); };

    it("the client closed the connection: CLIENT_CLOSED_REQUEST, not a timeout", async (t) => {
      failing(t, waitForAbort);
      const client = new AbortController();
      setTimeout(() => client.abort(), 30);
      await assert.rejects(
        answerQuestion("q", { collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: chatEnabledConfig, abortSignal: client.signal, logEvent }),
        (error) => error instanceof RagQueryError && error.code === "CLIENT_CLOSED_REQUEST" && error.statusCode === 499 && error.details?.cause === "client_closed",
      );
      const failure = logged.filter((event: any) => event.operation === "query" && event.status === "failed").pop();
      assert.equal(failure.errorCode, "CLIENT_CLOSED_REQUEST");
      assert.equal(failure.details.cause, "client_closed", "the log says who stopped it");
    });

    it("RAGStation's step timeout: says so and names the setting", async (t) => {
      failing(t, waitForAbort);
      await assert.rejects(
        answerQuestion("q", { collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: { ...chatEnabledConfig, ragTimeoutMs: 40 } }),
        (error) => error instanceof RagQueryError && error.code === "MODEL_BACKPRESSURE" && error.details?.cause === "step_timeout"
          && /step timeout .*Settings > Load > Step timeout/.test(error.message),
      );
    });

    it("the model's service stopped it: provider_timeout", async (t) => {
      failing(t, async () => { throw Object.assign(new Error("Request timed out."), { name: "TimeoutError" }); });
      await assert.rejects(
        answerQuestion("q", { collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: chatEnabledConfig }),
        (error) => error instanceof RagQueryError && error.code === "MODEL_BACKPRESSURE" && error.details?.cause === "provider_timeout"
          && /cut off by the model's service/.test(error.message),
      );
    });
  });
});
