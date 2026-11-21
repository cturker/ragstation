import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createOpenAICompatibleBackend,
  EmbeddingHttpError,
  MAX_RETRY_AFTER_MS,
  parseRetryAfterMs,
  postEmbeddings,
  retryDelayMs,
} from "../src/embeddings/openaiCompatibleEmbeddings.js";

type Seen = { url: string; init: RequestInit };

/** A fetch that answers from a list of responses (the last one repeats) and records every request. */
function scriptedFetch(responses: Array<() => Response>) {
  const seen: Seen[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    if (init?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    const next = responses[Math.min(seen.length - 1, responses.length - 1)];
    return next();
  }) as typeof fetch;
  return { seen, fetchImpl };
}

const ok = (vectors: number[][]) => () => new Response(
  JSON.stringify({ data: vectors.map((embedding, index) => ({ index, embedding })) }),
  { status: 200, headers: { "content-type": "application/json" } },
);
const fail = (status: number, headers: Record<string, string> = {}) => () => new Response(
  JSON.stringify({ error: { message: `failed with ${status}` } }),
  { status, headers: { "content-type": "application/json", ...headers } },
);

const base = { baseUrl: "http://embed.test/v1/", apiKey: "secret-key", model: "m", timeoutMs: 5000 };

describe("postEmbeddings", () => {
  it("posts to {baseUrl}/embeddings with the key, the model, float encoding and no redirects", async () => {
    const { seen, fetchImpl } = scriptedFetch([ok([[1], [2]])]);
    const vectors = await postEmbeddings({ ...base, texts: ["a", "b"], fetch: fetchImpl });
    assert.deepEqual(vectors, [[1], [2]]);
    assert.equal(seen[0].url, "http://embed.test/v1/embeddings");
    const headers = seen[0].init.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer secret-key");
    assert.equal(seen[0].init.redirect, "manual");
    assert.deepEqual(JSON.parse(String(seen[0].init.body)), { model: "m", input: ["a", "b"], encoding_format: "float" });
  });

  it("puts vectors back in input order by their index", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({
      data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }],
    }), { status: 200 })) as typeof fetch;
    assert.deepEqual(await postEmbeddings({ ...base, texts: ["a", "b"], fetch: fetchImpl }), [[1], [2]]);
  });

  it("throws EmbeddingHttpError with the status, the service's message and its Retry-After", async () => {
    const { fetchImpl } = scriptedFetch([fail(429, { "retry-after": "3" })]);
    await assert.rejects(postEmbeddings({ ...base, texts: ["a"], fetch: fetchImpl }), (error: unknown) => {
      assert.ok(error instanceof EmbeddingHttpError);
      assert.equal(error.status, 429);
      assert.equal(error.retryAfterMs, 3000);
      assert.equal(error.message, "failed with 429");
      return true;
    });
  });

  it("fails when the service returns fewer vectors than texts", async () => {
    const { fetchImpl } = scriptedFetch([ok([[1]])]);
    await assert.rejects(postEmbeddings({ ...base, texts: ["a", "b"], fetch: fetchImpl }), /returned 1 vectors for 2 texts/);
  });
});

describe("parseRetryAfterMs and retryDelayMs", () => {
  it("reads delta-seconds and HTTP dates", () => {
    assert.equal(parseRetryAfterMs("2"), 2000);
    assert.equal(parseRetryAfterMs(null), null);
    assert.equal(parseRetryAfterMs("soon"), null);
    const now = Date.parse("2026-11-21T10:00:00Z");
    assert.equal(parseRetryAfterMs("Sat, 21 Nov 2026 10:00:04 GMT", now), 4000);
  });

  it("uses the service's Retry-After, else a growing backoff with jitter", () => {
    assert.equal(retryDelayMs(new EmbeddingHttpError("busy", 429, 1500), 1), 1500);
    assert.equal(retryDelayMs(new Error("fetch failed"), 1, () => 0), 500);
    assert.equal(retryDelayMs(new Error("fetch failed"), 2, () => 0), 1000);
    const jittered = retryDelayMs(new Error("fetch failed"), 1, () => 0.999);
    assert.ok(jittered >= 500 && jittered < 750);
  });
});

describe("createOpenAICompatibleBackend retries", () => {
  const waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); };

  it("retries a search once after 429, waiting for the service's Retry-After", async () => {
    waits.length = 0;
    const { seen, fetchImpl } = scriptedFetch([fail(429, { "retry-after": "1" }), ok([[7]])]);
    const backend = createOpenAICompatibleBackend({ ...base, fetch: fetchImpl, sleep });
    assert.deepEqual(await backend(["q"], "query", new AbortController().signal), [[7]]);
    assert.equal(seen.length, 2);
    assert.deepEqual(waits, [1000]);
  });

  it("gives a search one retry and a document batch two (408, 5xx and network errors)", async () => {
    waits.length = 0;
    const query = scriptedFetch([fail(503), fail(503), ok([[1]])]);
    await assert.rejects(
      createOpenAICompatibleBackend({ ...base, fetch: query.fetchImpl, sleep })(["q"], "query", new AbortController().signal),
      (error: unknown) => error instanceof EmbeddingHttpError && error.status === 503,
    );
    assert.equal(query.seen.length, 2);

    const documents = scriptedFetch([fail(408), () => { throw new TypeError("fetch failed"); }, ok([[1]])]);
    const vectors = await createOpenAICompatibleBackend({ ...base, fetch: documents.fetchImpl, sleep })(["d"], "document", new AbortController().signal);
    assert.deepEqual(vectors, [[1]]);
    assert.equal(documents.seen.length, 3);
  });

  it("does not retry other client errors or a Retry-After longer than the cap", async () => {
    const unauthorized = scriptedFetch([fail(401), ok([[1]])]);
    await assert.rejects(createOpenAICompatibleBackend({ ...base, fetch: unauthorized.fetchImpl, sleep })(["q"], "query", new AbortController().signal));
    assert.equal(unauthorized.seen.length, 1);

    const longWait = scriptedFetch([fail(429, { "retry-after": String(MAX_RETRY_AFTER_MS / 1000 + 5) }), ok([[1]])]);
    await assert.rejects(createOpenAICompatibleBackend({ ...base, fetch: longWait.fetchImpl, sleep })(["q"], "document", new AbortController().signal));
    assert.equal(longWait.seen.length, 1);
  });

  it("never retries after an abort", async () => {
    const controller = new AbortController();
    const { seen, fetchImpl } = scriptedFetch([() => {
      controller.abort();
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    }, ok([[1]])]);
    await assert.rejects(createOpenAICompatibleBackend({ ...base, fetch: fetchImpl, sleep })(["q"], "document", controller.signal));
    assert.equal(seen.length, 1);
  });
});
