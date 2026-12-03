import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { sourceFingerprint, sourceSnapshot, type SourceFileStamp } from "../src/documents/collectionFiles.js";
import { diffSourceFiles } from "../src/indexing/sourceChanges.js";
import { makeTestRuntimeConfig } from "./helpers/collections.js";

const stamp = (name: string, sizeBytes = 10, modifiedAt = "2026-01-01T00:00:00.000Z"): SourceFileStamp => ({ name, sizeBytes, modifiedAt });

describe("diffSourceFiles", () => {
  it("tells added, changed, removed and unchanged files apart", () => {
    const before = [stamp("keep.txt"), stamp("size.txt", 1), stamp("time.txt", 5, "2026-01-01T00:00:00.000Z"), stamp("gone.md")];
    const after = [
      stamp("keep.txt"),
      stamp("size.txt", 2),
      stamp("time.txt", 5, "2026-02-02T00:00:00.000Z"),
      stamp("new.pdf"),
    ];
    assert.deepEqual(diffSourceFiles(before, after), {
      added: 1,
      changed: 2,
      removed: 1,
      unchanged: 1,
      addedFiles: ["new.pdf"],
      changedFiles: ["size.txt", "time.txt"],
      removedFiles: ["gone.md"],
    });
  });

  it("sorts names and caps the lists at 20 while the counts stay complete", () => {
    const names = Array.from({ length: 25 }, (_, index) => `f${String(24 - index).padStart(2, "0")}.txt`);
    const added = diffSourceFiles([], names.map((name) => stamp(name)));
    assert.equal(added.added, 25);
    assert.equal(added.addedFiles.length, 20);
    assert.equal(added.addedFiles[0], "f00.txt");
    assert.equal(added.addedFiles[19], "f19.txt");

    const removed = diffSourceFiles(names.map((name) => stamp(name)), []);
    assert.equal(removed.removed, 25);
    assert.equal(removed.removedFiles.length, 20);
    assert.deepEqual(removed.removedFiles, [...removed.removedFiles].sort());

    // The files route asks for the full lists.
    assert.equal(diffSourceFiles([], names.map((name) => stamp(name)), Infinity).addedFiles.length, 25);
  });

  it("reports nothing for equal lists, in any order", () => {
    const files = [stamp("b.txt"), stamp("a.txt")];
    assert.deepEqual(diffSourceFiles(files, [...files].reverse()), {
      added: 0, changed: 0, removed: 0, unchanged: 2, addedFiles: [], changedFiles: [], removedFiles: [],
    });
  });
});

describe("sourceSnapshot", () => {
  let folder: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    const made = await makeTestRuntimeConfig();
    cleanup = made.cleanup;
    folder = await fs.mkdtemp(path.join(made.projectRoot, "snap-"));
  });
  afterEach(async () => cleanup());

  it("lists supported files sorted by name and gives the same fingerprint as sourceFingerprint", async () => {
    await fs.mkdir(path.join(folder, "sub"));
    await fs.writeFile(path.join(folder, "b.txt"), "bb");
    await fs.writeFile(path.join(folder, "a.md"), "# a");
    await fs.writeFile(path.join(folder, "sub", "c.txt"), "ccc");
    await fs.writeFile(path.join(folder, "ignored.unknownext"), "nope");
    const snapshot = await sourceSnapshot(folder);
    assert.deepEqual(snapshot.files.map((file) => [file.name, file.sizeBytes]), [["a.md", 3], ["b.txt", 2], ["sub/c.txt", 3]]);
    assert.match(snapshot.files[0]!.modifiedAt, /^\d{4}-\d\d-\d\dT/);
    assert.equal(snapshot.fingerprint, await sourceFingerprint(folder));
    assert.match(snapshot.fingerprint, /^[0-9a-f]{64}$/);
  });

  it("treats a missing folder as having no files", async () => {
    const snapshot = await sourceSnapshot(path.join(folder, "nope"));
    assert.deepEqual(snapshot.files, []);
  });
});
