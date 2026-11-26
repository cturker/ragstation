import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Embeddings } from "@langchain/core/embeddings";
import { runSlices } from "../src/indexing/buildPhysicalCollection.js";
import { documentCallsAtOnce } from "../src/embeddings/index.js";
import { OpenAICompatibleEmbeddings } from "../src/embeddings/openaiCompatibleEmbeddings.js";
import { EmbeddingScheduler } from "../src/embeddings/scheduler.js";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

/** A slice runner that records how many slices run at once. */
function tracker(delayMs = 10) {
  const state = { running: 0, peak: 0, starts: [] as number[] };
  const run = async (start: number) => {
    state.starts.push(start);
    state.running += 1;
    state.peak = Math.max(state.peak, state.running);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    state.running -= 1;
  };
  return { state, run };
}

describe("runSlices (one index job's slices on an external service)", () => {
  it("runs every slice once and never more than the limit at once", async () => {
    const { state, run } = tracker();
    await runSlices(10 * 64 + 5, 64, () => 3, run);
    assert.deepEqual(state.starts.sort((a, b) => a - b), Array.from({ length: 11 }, (_, i) => i * 64));
    assert.equal(state.peak, 3);
  });

  it("runs one slice at a time with a limit of 1 (the built-in model), in order", async () => {
    const { state, run } = tracker(1);
    await runSlices(5 * 64, 64, () => 1, run);
    assert.deepEqual(state.starts, [0, 64, 128, 192, 256]);
    assert.equal(state.peak, 1);
  });

  it("applies a changed limit to the next slices (maxParallelRequests edited while the job runs)", async () => {
    const { state, run } = tracker(20);
    let limit = 1;
    const done = runSlices(12 * 64, 64, () => limit, run);
    await tick();
    assert.equal(state.peak, 1);
    limit = 4;
    await done;
    assert.equal(state.peak, 4);
  });

  it("after one slice failed: starts no new slice, aborts the running ones, and throws its error once they ended", async () => {
    const started: number[] = [];
    const abortedSiblings: number[] = [];
    let running = 0;
    let runningWhenThrown = -1;
    const run = async (start: number, signal: AbortSignal) => {
      started.push(start);
      running += 1;
      try {
        if (start === 64) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          throw new Error("embedding failed");
        }
        // A sibling waits for its (slow) call until the pool aborts it.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2000);
          signal.addEventListener("abort", () => { clearTimeout(timer); abortedSiblings.push(start); resolve(); }, { once: true });
        });
        if (signal.aborted) throw new Error("Build aborted");
      } finally {
        running -= 1;
      }
    };
    const startedAt = Date.now();
    await assert.rejects(
      runSlices(20 * 64, 64, () => 2, run).catch((error) => { runningWhenThrown = running; throw error; }),
      /embedding failed/,
    );
    assert.equal(runningWhenThrown, 0);
    assert.deepEqual(started, [0, 64]);
    assert.deepEqual(abortedSiblings, [0]);
    assert.ok(Date.now() - startedAt < 1000, "the sibling was aborted, not waited for");
  });

  it("treats a limit that is not a positive number as 1", async () => {
    const { state, run } = tracker(1);
    await runSlices(4 * 64, 64, () => Number.NaN, run);
    assert.equal(state.peak, 1);
  });
});

describe("documentCallsAtOnce", () => {
  it("is the external service's live maxParallelRequests, and 1 for any other embeddings", () => {
    const scheduler = new EmbeddingScheduler(async (texts) => texts.map(() => [0]), { exclusive: false, maxDocumentCalls: 3 });
    const external = new OpenAICompatibleEmbeddings({ model: "m", batchSize: 64, scheduler } as ConstructorParameters<typeof OpenAICompatibleEmbeddings>[0]);
    assert.equal(documentCallsAtOnce(external), 3);
    scheduler.setMaxDocumentCalls(5);
    assert.equal(documentCallsAtOnce(external), 5);

    class Other extends Embeddings {
      async embedDocuments(texts: string[]) { return texts.map(() => [0]); }
      async embedQuery() { return [0]; }
    }
    assert.equal(documentCallsAtOnce(new Other({})), 1);
  });
});
