import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

/**
 * install.sh in dry-run mode: what it would write to .env and run, for the choices it is given. Nothing here talks to
 * Docker; each test works in a fresh folder with copies of the installer, the compose files and the model catalog.
 */
const root = process.cwd();
const hasBash = spawnSync("bash", ["--version"]).status === 0;
const folders: string[] = [];

interface CatalogModel {
  id: string;
  provider: string;
  model: string;
  label: string;
  downloadMb: number;
  contextTokens: number;
}

async function readCatalog(): Promise<CatalogModel[]> {
  const catalog = JSON.parse(await fs.readFile(path.join(root, "catalog/embedding-models.json"), "utf8")) as { models: CatalogModel[] };
  return catalog.models;
}

async function makeFolder(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ragstation-install-"));
  folders.push(dir);
  await fs.mkdir(path.join(dir, "catalog"));
  for (const file of ["install.sh", "docker-compose.yml", "docker-compose.ca.yml", "catalog/embedding-models.json"]) {
    await fs.copyFile(path.join(root, file), path.join(dir, file));
  }
  return dir;
}

function install(dir: string, args: string[], input = "") {
  const result = spawnSync("bash", [path.join(dir, "install.sh"), ...args], { cwd: dir, input, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** The .env a dry run prints. */
function dryRunEnv(stdout: string): Map<string, string> {
  const start = stdout.indexOf("--- .env (dry run: not written) ---");
  const end = stdout.indexOf("--- end of .env ---");
  assert.ok(start >= 0 && end > start, `no .env in the output:\n${stdout}`);
  const env = new Map<string, string>();
  for (const line of stdout.slice(start, end).split("\n").slice(1)) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line);
    const key = match?.[1];
    if (key !== undefined) env.set(key, match?.[2] ?? "");
  }
  return env;
}

function dryRun(dir: string, args: string[]) {
  const result = install(dir, ["--dry-run", "--yes", ...args]);
  assert.equal(result.status, 0, `install.sh failed:\n${result.stdout}\n${result.stderr}`);
  return { ...result, env: dryRunEnv(result.stdout) };
}

after(async () => {
  await Promise.all(folders.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("install.sh (dry run)", { skip: hasBash ? false : "bash is not available" }, () => {
  it("reads the model catalog as JSON.parse does (one model per line)", async () => {
    const dir = await makeFolder();
    const result = install(dir, ["--list-models"]);
    assert.equal(result.status, 0, result.stderr);
    const rows = result.stdout.trim().split("\n").map((line) => line.split("\t"));
    const models = await readCatalog();
    assert.deepEqual(rows, models.map((model, index) => [
      String(index + 1), model.id, model.provider, model.model, String(model.downloadMb), String(model.contextTokens), model.label,
    ]));
    assert.equal(models[0]?.provider, "builtin");
    for (const model of models) assert.ok(model.provider === "builtin" || model.provider === "ollama", model.id);
  });

  it("starts only the chosen databases and the Ollama of the chosen models", async () => {
    const dir = await makeFolder();
    const { stdout, env } = dryRun(dir, ["--stores", "chroma,pgvector", "--models", "1,2", "--ollama", "docker"]);
    assert.equal(env.get("RAG_VECTOR_STORES"), "chroma,pgvector");
    assert.equal(env.get("COMPOSE_PROFILES"), "pgvector,ollama");
    assert.equal(env.get("CHROMA_REPLICAS"), "1");
    assert.match(env.get("PGVECTOR_PASSWORD") ?? "", /^[0-9a-f]{32}$/);
    assert.equal(env.get("RAG_OLLAMA_URL"), "http://ollama:11434/v1");
    assert.equal(env.has("EXTRA_CA_CERTS"), false);
    assert.equal(env.has("COMPOSE_FILE"), false);
    assert.match(stdout, /^\+ docker compose pull$/m);
    assert.match(stdout, /^\+ docker compose up -d$/m);
    assert.match(stdout, /^\+ docker compose exec (-T )?ollama ollama pull bge-m3$/m);
    assert.doesNotMatch(stdout, /pull onnx-community/);
    await assert.rejects(fs.access(path.join(dir, ".env")), "a dry run writes no .env");
  });

  it("turns Chroma off when it is not chosen; LanceDB needs no container", async () => {
    const dir = await makeFolder();
    const { stdout, env } = dryRun(dir, ["--stores", "2,6", "--models", "none"]);
    assert.equal(env.get("RAG_VECTOR_STORES"), "qdrant,lancedb");
    assert.equal(env.get("COMPOSE_PROFILES"), "qdrant");
    assert.equal(env.get("CHROMA_REPLICAS"), "0");
    assert.equal(env.has("PGVECTOR_PASSWORD"), false);
    assert.equal(env.has("RAG_OLLAMA_URL"), false);
    assert.doesNotMatch(stdout, /ollama pull/);
  });

  it("keeps installed databases, the user's own lines and profiles, and the pgvector password", async () => {
    const dir = await makeFolder();
    const before = [
      "# mine",
      "BACKEND_HOST_PORT=3020",
      "RAG_VECTOR_STORES=chroma,weaviate",
      "COMPOSE_PROFILES=weaviate,mine",
      "PGVECTOR_PASSWORD=keepme",
      "",
    ].join("\n");
    await fs.writeFile(path.join(dir, ".env"), before);
    const { stdout, env } = dryRun(dir, ["--stores", "pgvector", "--models", "none"]);
    assert.match(stdout, /Keeping chroma weaviate/);
    assert.equal(env.get("RAG_VECTOR_STORES"), "chroma,pgvector,weaviate");
    assert.equal(env.get("COMPOSE_PROFILES"), "mine,pgvector,weaviate");
    assert.equal(env.get("CHROMA_REPLICAS"), "1");
    assert.equal(env.get("PGVECTOR_PASSWORD"), "keepme");
    assert.equal(env.get("BACKEND_HOST_PORT"), "3020");
    assert.match(stdout, /^# mine$/m);
    assert.equal(await fs.readFile(path.join(dir, ".env"), "utf8"), before, "a dry run leaves .env as it is");
  });

  it("keeps Chroma for an installation from before install.sh", async () => {
    const dir = await makeFolder();
    await fs.mkdir(path.join(dir, "data"));
    await fs.writeFile(path.join(dir, "data/registry.sqlite"), "");
    const { env } = dryRun(dir, ["--stores", "pgvector", "--models", "none"]);
    assert.equal(env.get("RAG_VECTOR_STORES"), "chroma,pgvector");
    assert.equal(env.get("CHROMA_REPLICAS"), "1");
  });

  it("turns on docker-compose.ca.yml for a CA bundle, keeping an override file", async () => {
    const dir = await makeFolder();
    await fs.writeFile(path.join(dir, "ca.pem"), "-----BEGIN CERTIFICATE-----\n");
    const { env } = dryRun(dir, ["--stores", "chroma", "--models", "none", "--ca-bundle", "ca.pem"]);
    assert.equal(env.get("EXTRA_CA_CERTS"), path.join(await fs.realpath(dir), "ca.pem"));
    assert.equal(env.get("COMPOSE_FILE"), "docker-compose.yml:docker-compose.ca.yml");
    assert.equal(env.get("COMPOSE_PATH_SEPARATOR"), ":");

    await fs.writeFile(path.join(dir, "docker-compose.override.yml"), "services: {}\n");
    const withOverride = dryRun(dir, ["--stores", "chroma", "--models", "none", "--ca-bundle", path.join(dir, "ca.pem")]);
    assert.equal(withOverride.env.get("COMPOSE_FILE"), "docker-compose.yml:docker-compose.override.yml:docker-compose.ca.yml");
  });

  it("uses Ollama on this computer without its container and checks that the containers reach it", async () => {
    const dir = await makeFolder();
    const { stdout, env } = dryRun(dir, ["--stores", "chroma", "--models", "2", "--ollama", "host"]);
    assert.equal(env.get("RAG_OLLAMA_URL"), "http://host.docker.internal:11434/v1");
    assert.equal(env.get("COMPOSE_PROFILES"), "");
    assert.match(stdout, /Ollama on this computer answers the containers at http:\/\/host\.docker\.internal:11434/);
    assert.match(stdout, /bge-m3/);
    assert.doesNotMatch(stdout, /docker compose exec (-T )?ollama/);
  });

  it("asks without a terminal: the defaults are Chroma and the built-in model", async () => {
    const dir = await makeFolder();
    const result = install(dir, ["--dry-run"]);
    assert.equal(result.status, 0, result.stderr);
    const env = dryRunEnv(result.stdout);
    assert.equal(env.get("RAG_VECTOR_STORES"), "chroma");
    assert.equal(env.get("CHROMA_REPLICAS"), "1");
    assert.equal(env.get("COMPOSE_PROFILES"), "");
    assert.doesNotMatch(result.stdout, /ollama pull/);
  });

  it("refuses unknown databases, models and options", async () => {
    const dir = await makeFolder();
    const store = install(dir, ["--dry-run", "--yes", "--stores", "mysql"]);
    assert.notEqual(store.status, 0);
    assert.match(store.stderr, /Unknown vector database: mysql/);
    const model = install(dir, ["--dry-run", "--yes", "--stores", "chroma", "--models", "99"]);
    assert.notEqual(model.status, 0);
    assert.match(model.stderr, /Unknown model: 99/);
    const option = install(dir, ["--dry-run", "--nope"]);
    assert.notEqual(option.status, 0);
    assert.match(option.stderr, /unknown option: --nope/);
  });
});

describe("docker-compose files", () => {
  it("has one profile per database with a container, and Chroma without a profile", async () => {
    const compose = await fs.readFile(path.join(root, "docker-compose.yml"), "utf8");
    for (const name of ["qdrant", "pgvector", "weaviate", "milvus", "ollama"]) {
      assert.match(compose, new RegExp(`\\n  ${name}:\\n(    .*\\n)*?    profiles: \\[${name}\\]\\n`), name);
    }
    const chroma = /\n {2}chroma:\n((?: {4}.*\n|\s*\n)*)/.exec(compose)?.[1] ?? "";
    assert.doesNotMatch(chroma, /profiles:/);
    assert.match(chroma, /replicas: \$\{CHROMA_REPLICAS:-1\}/);
    assert.match(compose, /RAG_VECTOR_STORES: \$\{RAG_VECTOR_STORES:-\}/);
  });

  it("keeps the CA bundle in its own file", async () => {
    const compose = await fs.readFile(path.join(root, "docker-compose.yml"), "utf8");
    const ca = await fs.readFile(path.join(root, "docker-compose.ca.yml"), "utf8");
    const settings = compose.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
    assert.doesNotMatch(settings, /EXTRA_CA_CERTS|SSL_CERT_FILE/);
    assert.match(ca, /NODE_EXTRA_CA_CERTS: \/etc\/ragstation\/ca-bundle\.pem/);
    assert.match(ca, /SSL_CERT_FILE: \/etc\/ragstation\/ca-bundle\.pem/);
    assert.match(ca, /\$\{EXTRA_CA_CERTS:\?/);
  });
});
