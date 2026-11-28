import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { toPortablePath } from "../src/paths.js";

describe("toPortablePath", () => {
  const root = path.resolve(os.tmpdir(), "portable-root");

  it("makes absolute paths inside the project relative with forward slashes", () => {
    assert.equal(toPortablePath(path.join(root, "data", "dataset1"), root), "data/dataset1");
  });

  it("keeps relative paths inside the project relative", () => {
    assert.equal(toPortablePath("data", root), "data");
    assert.equal(toPortablePath("./data/dataset1/", root), "data/dataset1");
  });

  it("returns '.' for the project root itself", () => {
    assert.equal(toPortablePath(root, root), ".");
  });

  it("leaves paths outside the project unchanged", () => {
    const outside = path.resolve(os.tmpdir(), "elsewhere", "docs");
    assert.equal(toPortablePath(outside, root), outside);
  });
});
