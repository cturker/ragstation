import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { configSchema, readConfigFile } from "../src/config.js";

describe("shipped config/rag.config.yaml", () => {
  it("lists every setting with exactly its schema default", () => {
    // Optional sections only appear in the parsed defaults when given, so pass them empty.
    const defaults = configSchema.parse({
      chat: {},
      cleanup: {},
      limits: {},
      rateLimit: {},
      observability: {},
    });
    const shipped = readConfigFile(path.resolve(process.cwd(), "config/rag.config.yaml"));

    // The raw file (not the parsed one) is compared, so a missing, extra or changed key fails.
    assert.deepEqual(shipped, defaults);
  });
});
