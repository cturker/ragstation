import assert from "node:assert/strict";
import { describe, it } from "node:test";
import path from "node:path";
import { analyzeIndexingSource } from "../src/ingestion/pipeline.js";

describe("recursive ingestion", () => {
  it("should find files in subdirectories", async () => {
    const sourcePath = path.resolve("test/data/recursive");
    
    const analysis = await analyzeIndexingSource({
      sourcePath,
    });
    
    const foundFiles = analysis.sourceFiles.map(f => f.path);
    assert.ok(foundFiles.some(f => f.endsWith(path.join("sub", "test.txt"))));
  });
});
