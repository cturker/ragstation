import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import {
  listSourceSubfolders,
  normalizeSourceFolder,
  resolveCollectionSource,
  resolveSourceFolder,
} from "../src/documents/collectionFiles.js";
import { HttpError } from "../src/http/errors.js";

// The security boundary of server folders: a collection may only read a real subfolder of the root the machine owner
// set. These tests try to leave it in every way a client-given path could.

let base: string;
let root: string;
let outside: string;
let canLink = true;

async function link(target: string, at: string): Promise<void> {
  // Junctions need no special rights on Windows; elsewhere a directory symlink.
  await fs.symlink(target, at, process.platform === "win32" ? "junction" : "dir");
}

before(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "source-folders-"));
  root = path.join(base, "root");
  outside = path.join(base, "outside");
  await fs.mkdir(path.join(root, "team", "docs"), { recursive: true });
  await fs.mkdir(path.join(root, ".hidden"), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(root, "team", "docs", "a.txt"), "a");
  await fs.writeFile(path.join(root, "note.txt"), "n");
  await fs.writeFile(path.join(outside, "secret.txt"), "s");
  try {
    await link(outside, path.join(root, "escape"));
    await link(path.join(root, "team"), path.join(root, "alias"));
  } catch {
    canLink = false;
  }
});

after(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

async function rejects(input: string, status: number, code: string, config = { sourceFoldersDir: root }) {
  await assert.rejects(resolveSourceFolder(config, input), (error: unknown) => {
    assert.ok(error instanceof HttpError, `expected HttpError for ${JSON.stringify(input)}`);
    assert.equal(error.statusCode, status, `status for ${JSON.stringify(input)}`);
    assert.equal(error.code, code, `code for ${JSON.stringify(input)}`);
    return true;
  });
}

test("normalizeSourceFolder accepts relative paths in either separator and rejects everything else", () => {
  assert.deepEqual(normalizeSourceFolder("team\\docs/"), { ok: true, relative: "team/docs" });
  assert.deepEqual(normalizeSourceFolder(" team/docs "), { ok: true, relative: "team/docs" });
  for (const bad of ["", "/", "/etc", "\\\\server\\share", "C:\\data", "c:/data", "..", "../x", "team/../..", "team//docs", "./team", ".hidden", "team/.git", "a|b", "a\u0000b"]) {
    assert.equal(normalizeSourceFolder(bad).ok, false, JSON.stringify(bad));
  }
});

test("resolveSourceFolder returns a real subfolder of the root", async () => {
  const resolved = await resolveSourceFolder({ sourceFoldersDir: root }, "team/docs");
  assert.equal(resolved.relative, "team/docs");
  assert.equal(resolved.folder, path.join(path.resolve(root), "team", "docs"));
});

test("resolveSourceFolder refuses paths outside the root, hidden, missing, files and the root itself", async () => {
  await rejects("../outside", 400, "INVALID_SOURCE_FOLDER");
  await rejects(outside, 400, "INVALID_SOURCE_FOLDER");
  await rejects(".hidden", 400, "INVALID_SOURCE_FOLDER");
  await rejects("missing", 400, "INVALID_SOURCE_FOLDER");
  await rejects("note.txt", 400, "INVALID_SOURCE_FOLDER");
  await rejects("note.txt/x", 400, "INVALID_SOURCE_FOLDER");
  await rejects("", 400, "INVALID_SOURCE_FOLDER");
});

test("a symlink inside the root that leads outside is refused; one that stays inside is allowed", async (t) => {
  if (!canLink) return t.skip("cannot create symlinks here");
  await rejects("escape", 400, "INVALID_SOURCE_FOLDER");
  const alias = await resolveSourceFolder({ sourceFoldersDir: root }, "alias/docs");
  assert.equal(alias.relative, "alias/docs");
});

test("without a root, or with a missing one, server folders are not configured", async () => {
  await rejects("team", 422, "SOURCE_FOLDERS_NOT_CONFIGURED", { sourceFoldersDir: null as unknown as string });
  await rejects("team", 422, "SOURCE_FOLDERS_NOT_CONFIGURED", { sourceFoldersDir: path.join(base, "nope") });
});

test("listSourceSubfolders lists the root's visible real subfolders only and stays inside the root", async () => {
  const top = await listSourceSubfolders({ sourceFoldersDir: root }, "");
  assert.equal(top.path, "");
  // Hidden folders, files and symlinks (escape, alias) are left out.
  assert.deepEqual(top.folders, [{ name: "team", path: "team" }]);
  const team = await listSourceSubfolders({ sourceFoldersDir: root }, "team");
  assert.deepEqual(team.folders, [{ name: "docs", path: "team/docs" }]);
  await assert.rejects(listSourceSubfolders({ sourceFoldersDir: root }, ".."), { code: "INVALID_SOURCE_FOLDER" });
  await assert.rejects(listSourceSubfolders({ sourceFoldersDir: root }, outside), { code: "INVALID_SOURCE_FOLDER" });
});

test("resolveCollectionSource: uploads stay in the collection's own folder, server folders are read-only and checked", async () => {
  const uploadsDir = path.join(base, "uploads");
  const uploads = await resolveCollectionSource({ uploadsDir, sourceFoldersDir: root }, { id: "c1", sourceFolder: null });
  assert.deepEqual(uploads, { kind: "uploads", folder: path.join(path.resolve(uploadsDir), "c1"), writable: true });

  const folder = await resolveCollectionSource({ uploadsDir, sourceFoldersDir: root }, { id: "c2", sourceFolder: "team/docs" });
  assert.equal(folder.kind, "folder");
  assert.equal(folder.writable, false);
  assert.equal(folder.folder, path.join(path.resolve(root), "team", "docs"));

  // A stored value is checked again on every use (e.g. a registry edited by hand).
  await assert.rejects(
    resolveCollectionSource({ uploadsDir, sourceFoldersDir: root }, { id: "c3", sourceFolder: "../outside" }),
    { code: "INVALID_SOURCE_FOLDER" },
  );
  // The root was removed from .env after the collection was made.
  await assert.rejects(
    resolveCollectionSource({ uploadsDir, sourceFoldersDir: null }, { id: "c2", sourceFolder: "team/docs" }),
    { code: "SOURCE_FOLDERS_NOT_CONFIGURED" },
  );
});
