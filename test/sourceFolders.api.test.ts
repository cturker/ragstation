import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import { createApp } from "../src/app.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import type { ResolvedConfig } from "../src/config.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { createAdminAuthService } from "../src/http/adminAuth.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";
import { actionToken, loginAs, mutate, seedAdminUsers } from "./helpers/authSession.js";
import { makeTestRuntimeConfig } from "./helpers/collections.js";

const stubEmbeddingTarget = async () => ({
  provider: "builtin" as const,
  model: DEFAULT_BUILTIN_EMBEDDING_MODEL,
  configured: true,
  supported: true,
  downloaded: true,
  approxDownloadMb: 0,
  ok: true,
  latencyMs: 0,
});

const stubJobRunner = { start: () => {}, abort: () => false, drain: async () => {}, shutdown: async () => {} } as unknown as IndexJobRunner;

describe("server folder sources API", () => {
  let projectRoot: string;
  let cleanup: () => Promise<void>;
  let runtimeConfig: ResolvedConfig;
  let sourceRoot: string;
  let outsideDir: string;
  let registry: SqliteRegistry;
  let server: Server | undefined;
  let baseUrl: string;
  let admin: string;
  let operator: string;

  async function start(overrides: Partial<ResolvedConfig> = {}) {
    runtimeConfig = { ...runtimeConfig, ...overrides };
    const app = createApp({
      runtimeConfig,
      registry,
      jobRunner: stubJobRunner,
      adminAuth: createAdminAuthService({ users: registry }),
      healthChecks: { checkEmbeddingTarget: stubEmbeddingTarget } as any,
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    admin = await loginAs(baseUrl, "boss");
    operator = await loginAs(baseUrl, "op");
  }

  async function create(cookie: string, body: Record<string, unknown>): Promise<Response> {
    return mutate(baseUrl, cookie, "POST", "/v1/admin/collections", { displayName: "Folder docs", ...body });
  }

  async function createOk(body: Record<string, unknown>): Promise<any> {
    const response = await create(admin, body);
    assert.equal(response.status, 201, await response.clone().text());
    return ((await response.json()) as any).collection;
  }

  async function getJson(cookie: string, requestPath: string): Promise<{ status: number; body: any }> {
    const response = await fetch(`${baseUrl}${requestPath}`, { headers: { cookie } });
    return { status: response.status, body: await response.json().catch(() => null) };
  }

  async function patch(cookie: string, id: string, body: Record<string, unknown>): Promise<Response> {
    return mutate(baseUrl, cookie, "PATCH", `/v1/admin/collections/${id}`, body);
  }

  async function exists(target: string): Promise<boolean> {
    return fs.stat(target).then(() => true, () => false);
  }

  beforeEach(async () => {
    const made = await makeTestRuntimeConfig({ rateLimitEnabled: false, uploadMaxFileSizeBytes: 1024 });
    projectRoot = made.projectRoot;
    cleanup = made.cleanup;
    sourceRoot = path.join(projectRoot, "server-folders");
    outsideDir = path.join(projectRoot, "outside");
    await fs.mkdir(path.join(sourceRoot, "team", "docs", "sub"), { recursive: true });
    await fs.mkdir(path.join(sourceRoot, "team", "other"), { recursive: true });
    await fs.mkdir(path.join(sourceRoot, "hr"), { recursive: true });
    await fs.mkdir(path.join(sourceRoot, ".hidden"), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(sourceRoot, "team", "docs", "a.txt"), "Alpha text.");
    await fs.writeFile(path.join(sourceRoot, "team", "docs", "sub", "b.md"), "# Beta\nMarkdown.");
    await fs.writeFile(path.join(sourceRoot, "plain.txt"), "Not a folder.");
    await fs.writeFile(path.join(outsideDir, "secret.txt"), "Secret.");
    await fs.mkdir(path.join(projectRoot, "data"), { recursive: true });
    runtimeConfig = { ...made.runtimeConfig, embedding: { ...made.runtimeConfig.embedding }, sourceFoldersDir: sourceRoot };
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    await seedAdminUsers(registry, [{ username: "boss", role: "admin" }, { username: "op", role: "operator" }]);
  });

  afterEach(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    await cleanup();
  });

  it("lets an admin create a collection on a server folder and normalises the path", async () => {
    await start();
    const collection = await createOk({ sourceFolder: "team\\docs/" });
    const fetched = await getJson(admin, `/v1/admin/collections/${collection.id}`);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.collection.sourceFolder, "team/docs");

    const uploads = await createOk({ displayName: "Uploads" });
    assert.equal((await getJson(admin, `/v1/admin/collections/${uploads.id}`)).body.collection.sourceFolder, null);
  });

  it("keeps folder choices to admins: operators cannot create or change a folder but can edit other fields", async () => {
    await start();
    const forbiddenCreate = await create(operator, { sourceFolder: "team/docs" });
    assert.equal(forbiddenCreate.status, 403);
    assert.equal(((await forbiddenCreate.json()) as any).code, "FORBIDDEN");

    const collection = await createOk({ sourceFolder: "team/docs" });
    const forbiddenPatch = await patch(operator, collection.id, { sourceFolder: "team/other" });
    assert.equal(forbiddenPatch.status, 403);
    assert.equal((await getJson(admin, `/v1/admin/collections/${collection.id}`)).body.collection.sourceFolder, "team/docs");

    const allowed = await patch(operator, collection.id, { retrievalK: 7 });
    assert.equal(allowed.status, 200);
    const body = (await allowed.json()) as any;
    assert.equal(body.collection.retrievalK, 7);
    assert.equal(body.collection.sourceFolder, "team/docs");
  });

  it("rejects invalid folders with INVALID_SOURCE_FOLDER", async (t: TestContext) => {
    await start();
    const cases: Array<[string, string]> = [
      ["parent traversal", "../x"],
      ["absolute path", path.resolve(outsideDir)],
      ["hidden folder", ".hidden"],
      ["missing folder", "missing"],
      ["file instead of folder", "plain.txt"],
    ];
    for (const [label, value] of cases) {
      const response = await create(admin, { sourceFolder: value });
      assert.equal(response.status, 400, label);
      assert.equal(((await response.json()) as any).code, "INVALID_SOURCE_FOLDER", label);
    }

    const link = path.join(sourceRoot, "escape");
    try {
      await fs.symlink(outsideDir, link, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") {
        t.diagnostic("symlink creation not permitted; escape case skipped");
        return;
      }
      throw error;
    }
    const escaped = await create(admin, { sourceFolder: "escape" });
    assert.equal(escaped.status, 400);
    assert.equal(((await escaped.json()) as any).code, "INVALID_SOURCE_FOLDER");
  });

  it("answers 422 SOURCE_FOLDERS_NOT_CONFIGURED when no root is set", async () => {
    await start({ sourceFoldersDir: null });
    const response = await create(admin, { sourceFolder: "team/docs" });
    assert.equal(response.status, 422);
    assert.equal(((await response.json()) as any).code, "SOURCE_FOLDERS_NOT_CONFIGURED");

    const listed = await getJson(admin, "/v1/admin/source-folders");
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body, { configured: false, path: "", folders: [] });

    const info = await getJson(admin, "/v1/admin/server-info");
    assert.equal(info.status, 200);
    assert.equal(info.body.sourceFolders.configured, false);
  });

  it("reports sourceFolders.configured true in server-info when a root is set", async () => {
    await start();
    const info = await getJson(admin, "/v1/admin/server-info");
    assert.equal(info.status, 200);
    assert.equal(info.body.sourceFolders.configured, true);
  });

  it("fixes uploads vs folder at creation but lets a folder collection move to another folder", async () => {
    await start();
    const uploads = await createOk({ displayName: "Uploads" });
    const fixed = await patch(admin, uploads.id, { sourceFolder: "team/docs" });
    assert.equal(fixed.status, 400);
    assert.equal(((await fixed.json()) as any).code, "COLLECTION_SOURCE_FIXED");

    const collection = await createOk({ sourceFolder: "team/docs" });
    const moved = await patch(admin, collection.id, { sourceFolder: "team\\other" });
    assert.equal(moved.status, 200);
    assert.equal(((await moved.json()) as any).collection.sourceFolder, "team/other");
    assert.equal((await getJson(admin, `/v1/admin/collections/${collection.id}`)).body.collection.sourceFolder, "team/other");

    const invalid = await patch(admin, collection.id, { sourceFolder: "missing" });
    assert.equal(invalid.status, 400);
    assert.equal(((await invalid.json()) as any).code, "INVALID_SOURCE_FOLDER");
  });

  it("lists a folder collection's files read-only and refuses uploads and deletes", async () => {
    await start();
    const collection = await createOk({ sourceFolder: "team/docs" });
    const filesPath = `/v1/admin/collections/${collection.id}/files`;
    const folder = path.join(sourceRoot, "team", "docs");

    const listed = await getJson(admin, filesPath);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.writable, false);
    assert.equal(listed.body.sourceFolder, "team/docs");
    assert.deepEqual(listed.body.files.map((file: any) => file.name).sort(), ["a.txt", "sub/b.md"]);

    const form = new FormData();
    form.append("files", new Blob(["new"]), "new.txt");
    const token = await actionToken(baseUrl, admin, "POST", filesPath);
    const uploaded = await fetch(`${baseUrl}${filesPath}`, { method: "POST", headers: { cookie: admin, "x-admin-action-token": token }, body: form });
    assert.equal(uploaded.status, 409);
    const uploadBody = (await uploaded.json()) as any;
    assert.equal(uploadBody.code, "COLLECTION_FILES_READ_ONLY");
    assert.equal(uploadBody.details.sourceFolder, "team/docs");
    assert.equal(await exists(path.join(folder, "new.txt")), false);
    assert.deepEqual((await fs.readdir(folder)).sort(), ["a.txt", "sub"]);

    const deleted = await mutate(baseUrl, admin, "DELETE", `${filesPath}/a.txt`);
    assert.equal(deleted.status, 409);
    assert.equal(((await deleted.json()) as any).code, "COLLECTION_FILES_READ_ONLY");
    assert.equal(await fs.readFile(path.join(folder, "a.txt"), "utf8"), "Alpha text.");
  });

  it("deleting a folder collection leaves the server folder and its files alone", async () => {
    await start();
    const collection = await createOk({ sourceFolder: "team/docs" });
    const deleted = await mutate(baseUrl, admin, "DELETE", `/v1/admin/collections/${collection.id}`);
    assert.equal(deleted.status, 204);
    assert.equal(await fs.readFile(path.join(sourceRoot, "team", "docs", "a.txt"), "utf8"), "Alpha text.");
    assert.equal(await fs.readFile(path.join(sourceRoot, "team", "docs", "sub", "b.md"), "utf8"), "# Beta\nMarkdown.");
    assert.equal((await getJson(admin, `/v1/admin/collections/${collection.id}`)).status, 404);
  });

  it("lists server subfolders for admins only, sorted, without hidden ones", async () => {
    await start();
    const root = await getJson(admin, "/v1/admin/source-folders");
    assert.equal(root.status, 200);
    assert.equal(root.body.configured, true);
    assert.equal(root.body.path, "");
    assert.deepEqual(root.body.folders.map((folder: any) => folder.name), ["hr", "team"]);
    assert.deepEqual(root.body.folders.map((folder: any) => folder.path), ["hr", "team"]);

    const team = await getJson(admin, "/v1/admin/source-folders?path=team");
    assert.equal(team.status, 200);
    assert.equal(team.body.path, "team");
    assert.deepEqual(team.body.folders, [
      { name: "docs", path: "team/docs" },
      { name: "other", path: "team/other" },
    ]);

    assert.equal((await getJson(operator, "/v1/admin/source-folders")).status, 403);

    const traversal = await getJson(admin, "/v1/admin/source-folders?path=..");
    assert.equal(traversal.status, 400);
    assert.equal(traversal.body.code, "INVALID_SOURCE_FOLDER");
  });
});
