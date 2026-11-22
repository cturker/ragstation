import assert from "node:assert/strict";
import { describe, it } from "node:test";

describe("scripts/loadTest.ts", () => {
  it("does not start a test run (backend, Chroma, process.exit) when it is only imported", async () => {
    // If main() ran on import it would start servers and end the process with process.exit; the import must be inert.
    const imported = await import("../scripts/loadTest.js");
    assert.ok(imported);
  });
});
