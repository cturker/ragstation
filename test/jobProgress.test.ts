import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { IndexJobEvent } from "../src/collections/types.js";
import { isActiveJob, summarizeJobProgress } from "../src/indexing/jobProgress.js";

let sequence = 0;
function event(input: Partial<IndexJobEvent> & Pick<IndexJobEvent, "code" | "message">): IndexJobEvent {
  sequence += 1;
  return {
    id: `job-1:evt:${sequence}`,
    jobId: "job-1",
    tenantId: "default",
    collectionId: "col-1",
    sequence,
    status: "running",
    stage: "loading_source",
    level: "info",
    createdAt: "2026-11-21T00:00:00.000Z",
    ...input,
  } as IndexJobEvent;
}

describe("summarizeJobProgress", () => {
  it("knows nothing before the first event", () => {
    assert.deepEqual(summarizeJobProgress([]), {
      step: null,
      stepCount: null,
      percent: null,
      message: null,
      indexedFileCount: null,
      chunkCount: null,
      stage: null,
      itemsCompleted: null,
      itemsTotal: null,
      unit: null,
      updatedAt: null,
    });
  });

  it("gives the last message when no event reports a step", () => {
    const progress = summarizeJobProgress([event({ code: "JOB_QUEUED", message: "Job queued." })]);
    assert.equal(progress.message, "Job queued.");
    assert.equal(progress.step, null);
    assert.equal(progress.percent, null);
  });

  it("computes the percent from the step and the items done within it", () => {
    const progress = summarizeJobProgress([
      event({ code: "SOURCE_ANALYSIS_COMPLETED", message: "Indexing source analysis completed.", progress: { phase: 3, phaseCount: 6 } }),
      event({
        code: "VECTOR_INDEXING_STARTED",
        message: "Embedding chunks and writing them into the vector store.",
        progress: { phase: 5, phaseCount: 6, itemsCompleted: 50, itemsTotal: 100, unit: "chunks" },
      }),
    ]);
    assert.equal(progress.step, 5);
    assert.equal(progress.stepCount, 6);
    // (5 - 1 + 0.5) / 6 = 75%
    assert.equal(progress.percent, 75);
    assert.equal(progress.message, "Embedding chunks and writing them into the vector store.");
  });

  it("uses the last event with a step when a later event has none, and clamps", () => {
    const progress = summarizeJobProgress([
      event({ code: "CHUNKING_COMPLETED", message: "Chunking completed.", progress: { phase: 6, phaseCount: 6, itemsCompleted: 9, itemsTotal: 3 } }),
      event({ code: "TARGET_RECORD_CREATED", message: "No step here." }),
    ]);
    assert.equal(progress.step, 6);
    assert.equal(progress.percent, 100);
    assert.equal(progress.message, "No step here.");
  });

  describe("stage, items and updatedAt", () => {
    const step5 = (code: IndexJobEvent["code"], itemsCompleted: number, createdAt: string, message = "Step 5.") => event({
      code,
      message,
      stage: "indexing",
      createdAt,
      details: { chunkCount: 200 },
      progress: { phase: 5, phaseCount: 6, itemsCompleted, itemsTotal: 200, unit: "chunks" },
    });

    it("is in the embedding stage after VECTOR_INDEXING_STARTED and after CHUNKS_EMBEDDED", () => {
      const started = summarizeJobProgress([step5("VECTOR_INDEXING_STARTED", 0, "2026-11-21T10:00:00.000Z")]);
      assert.equal(started.stage, "embedding");
      assert.equal(started.itemsCompleted, 0);

      const embedded = summarizeJobProgress([
        step5("VECTOR_INDEXING_STARTED", 0, "2026-11-21T10:00:00.000Z"),
        step5("CHUNKS_EMBEDDED", 40, "2026-11-21T10:00:30.000Z"),
      ]);
      assert.equal(embedded.stage, "embedding");
      assert.equal(embedded.itemsCompleted, 40);
      assert.equal(embedded.itemsTotal, 200);
      assert.equal(embedded.unit, "chunks");
      assert.equal(embedded.updatedAt, "2026-11-21T10:00:30.000Z");
      // (5 - 1 + 40/200) / 6 = 70%
      assert.equal(embedded.percent, 70);
    });

    it("is in the copying stage while an incremental job copies unchanged chunks (CHUNKS_REUSED)", () => {
      const copying = summarizeJobProgress([
        step5("VECTOR_INDEXING_STARTED", 0, "2026-11-21T10:00:00.000Z"),
        step5("CHUNKS_REUSED", 64, "2026-11-21T10:00:02.000Z", "Copying unchanged chunks (64 of 180)."),
      ]);
      assert.equal(copying.stage, "copying");
      assert.equal(copying.itemsCompleted, 64);
      assert.equal(copying.message, "Copying unchanged chunks (64 of 180).");
    });

    it("is in the writing stage when the latest progress event is CHUNKS_WRITTEN", () => {
      const written = summarizeJobProgress([
        step5("CHUNKS_EMBEDDED", 64, "2026-11-21T10:00:30.000Z"),
        step5("CHUNKS_WRITTEN", 64, "2026-11-21T10:00:31.000Z"),
      ]);
      assert.equal(written.stage, "writing");
      assert.equal(written.itemsCompleted, 64);
      assert.equal(written.updatedAt, "2026-11-21T10:00:31.000Z");
    });

    it("takes the values from the latest event that has progress, not from a later event without", () => {
      const progress = summarizeJobProgress([
        step5("CHUNKS_EMBEDDED", 40, "2026-11-21T10:00:30.000Z"),
        event({ code: "JOB_RUNNING", message: "No progress here.", createdAt: "2026-11-21T10:05:00.000Z" }),
      ]);
      assert.equal(progress.stage, "embedding");
      assert.equal(progress.updatedAt, "2026-11-21T10:00:30.000Z");
      assert.equal(progress.message, "No progress here.");
    });

    it("has no stage outside step 5, including after VECTOR_INDEXING_COMPLETED", () => {
      const chunking = summarizeJobProgress([event({
        code: "CHUNKING_COMPLETED",
        message: "Chunking completed.",
        createdAt: "2026-11-21T09:00:00.000Z",
        progress: { phase: 4, phaseCount: 6, itemsCompleted: 91, itemsTotal: 91, unit: "chunks" },
      })]);
      assert.equal(chunking.stage, null);
      assert.equal(chunking.itemsCompleted, 91);
      assert.equal(chunking.unit, "chunks");
      assert.equal(chunking.updatedAt, "2026-11-21T09:00:00.000Z");

      assert.equal(summarizeJobProgress([step5("VECTOR_INDEXING_COMPLETED", 200, "2026-11-21T10:10:00.000Z")]).stage, null);
    });

    it("has null items and unit when the latest progress event has none, and nulls when no event has progress", () => {
      const stepOnly = summarizeJobProgress([event({
        code: "PHYSICAL_COLLECTION_CREATING",
        message: "Creating.",
        createdAt: "2026-11-21T08:00:00.000Z",
        progress: { phase: 2, phaseCount: 6 },
      })]);
      assert.equal(stepOnly.itemsCompleted, null);
      assert.equal(stepOnly.itemsTotal, null);
      assert.equal(stepOnly.unit, null);
      assert.equal(stepOnly.updatedAt, "2026-11-21T08:00:00.000Z");

      const none = summarizeJobProgress([event({ code: "JOB_QUEUED", message: "Job queued." })]);
      assert.equal(none.stage, null);
      assert.equal(none.itemsCompleted, null);
      assert.equal(none.itemsTotal, null);
      assert.equal(none.unit, null);
      assert.equal(none.updatedAt, null);
    });
  });

  it("takes the latest file and chunk counts from the events", () => {
    const progress = summarizeJobProgress([
      event({ code: "SOURCE_ANALYSIS_COMPLETED", message: "Indexing source analysis completed.", details: { fileCount: 3, indexedFileCount: 2, parsedSourceDocumentCount: 22 } }),
      event({ code: "CHUNKING_COMPLETED", message: "Chunking completed.", details: { indexedFileCount: 2, documentCount: 22, chunkCount: 91 } }),
      event({ code: "TARGET_RECORD_CREATED", message: "Writing.", details: { chunkCount: "not a number" } }),
    ]);
    assert.equal(progress.indexedFileCount, 2);
    assert.equal(progress.chunkCount, 91);
  });
});

describe("isActiveJob", () => {
  it("is true only for queued and running jobs", () => {
    assert.equal(isActiveJob({ status: "queued" }), true);
    assert.equal(isActiveJob({ status: "running" }), true);
    assert.equal(isActiveJob({ status: "succeeded" }), false);
    assert.equal(isActiveJob({ status: "failed" }), false);
    assert.equal(isActiveJob({ status: "cancelled" }), false);
  });
});
