import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createProcessStatsSampler } from "../src/observability/processStats.js";

describe("process stats sampler", () => {
  it("reports memory, cores and a CPU / event loop window that follows the load", async () => {
    const sampler = createProcessStatsSampler();
    try {
      const first = sampler.read();
      assert.ok(first.rssMb > 0 && first.heapUsedMb > 0 && first.cores >= 1);
      assert.equal(first.cpuPercent, 0, "no window yet right after the first read");

      // Block the event loop for a while so the sampler sees CPU use and lag.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      const busyUntil = Date.now() + 400;
      while (Date.now() < busyUntil) { /* spin */ }
      await new Promise((resolve) => setTimeout(resolve, 1100));

      const second = sampler.read();
      assert.ok(second.cpuPercent > 0, `cpuPercent ${second.cpuPercent}`);
      assert.ok(second.eventLoopLagMs.max >= 100, `lag max ${second.eventLoopLagMs.max}`);
      assert.ok(second.eventLoopLagMs.p99 <= second.eventLoopLagMs.max);
    } finally {
      sampler.stop();
    }
  });
});
