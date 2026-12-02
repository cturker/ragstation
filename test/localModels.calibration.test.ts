import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CALIBRATION_PAIRS, rankScores } from "../src/localModels/calibration.js";

describe("calibration pairs", () => {
  it("are ten, five Turkish and five English, with distinct questions and passages", () => {
    assert.equal(CALIBRATION_PAIRS.length, 10);
    assert.equal(CALIBRATION_PAIRS.filter((pair) => pair.language === "tr").length, 5);
    assert.equal(CALIBRATION_PAIRS.filter((pair) => pair.language === "en").length, 5);
    assert.equal(new Set(CALIBRATION_PAIRS.map((pair) => pair.question)).size, 10);
    assert.equal(new Set(CALIBRATION_PAIRS.map((pair) => pair.passage)).size, 10);
  });
});

describe("rankScores", () => {
  it("scores a perfect matrix 1 / 1", () => {
    assert.deepEqual(rankScores([[1, 0, 0], [0, 1, 0], [0, 0, 1]]), { hitAt1: 1, mrr: 1 });
  });

  it("counts the rank of the own passage", () => {
    // Question 0 finds its passage second, question 1 first, question 2 third.
    const { hitAt1, mrr } = rankScores([[0.5, 0.9, 0.1], [0, 1, 0], [0.9, 0.8, 0.1]]);
    assert.equal(hitAt1, 1 / 3);
    assert.ok(Math.abs(mrr - (1 / 2 + 1 + 1 / 3) / 3) < 1e-12);
  });

  it("lets a tie count against the right passage, and an empty matrix score zero", () => {
    assert.deepEqual(rankScores([[1, 1], [1, 1]]), { hitAt1: 0, mrr: 0.5 });
    assert.deepEqual(rankScores([]), { hitAt1: 0, mrr: 0 });
  });

  it("never counts a score that is not a number as a hit", () => {
    assert.equal(rankScores([[Number.NaN, 0.1], [0.1, Number.NaN]]).hitAt1, 0);
  });
});
