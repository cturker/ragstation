import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { BUILTIN_EMBEDDING_MODELS } from "../src/embeddings/models.js";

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
  for (const file of ["install.sh", "docker-compose.yml", "docker-compose.ca.yml", "catalog/embedding-models.json", "catalog/chat-models.json"]) {
    await fs.copyFile(path.join(root, file), path.join(dir, file));
  }
  return dir;
}

function install(dir: string, args: string[], input = "", env: NodeJS.ProcessEnv = process.env) {
  const result = spawnSync("bash", [path.join(dir, "install.sh"), ...args], { cwd: dir, input, encoding: "utf8", env });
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

/** The files of a built-in model that install.sh downloads into ./models/<model>. */
const BUILTIN_FILES = ["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/model_quantized.onnx", "onnx/model_quantized.onnx_data"];

describe("install.sh (dry run)", { skip: hasBash ? false : "bash is not available" }, () => {
  it("knows the files the backend needs of every built-in model", async () => {
    const script = await fs.readFile(path.join(root, "install.sh"), "utf8");
    assert.deepEqual(/^BUILTIN_MODEL_FILES="([^"]+)"$/m.exec(script)?.[1]?.split(" "), BUILTIN_FILES);
    for (const spec of Object.values(BUILTIN_EMBEDDING_MODELS)) {
      for (const file of spec.requiredFiles) assert.ok(BUILTIN_FILES.includes(file), `${spec.id}: ${file}`);
    }
  });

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
    assert.equal(env.has("CHROMA_REPLICAS"), false);
    assert.match(env.get("PGVECTOR_PASSWORD") ?? "", /^[0-9a-f]{32}$/);
    assert.equal(env.get("RAG_OLLAMA_URL"), "http://ollama:11434/v1");
    assert.equal(env.has("EXTRA_CA_CERTS"), false);
    assert.equal(env.has("COMPOSE_FILE"), false);
    assert.equal(env.has("RAGSTATION_IMAGE"), false, "the official image unless --build");
    assert.match(stdout, /^\+ docker compose pull$/m);
    assert.match(stdout, /^\+ docker compose up -d$/m);
    assert.match(stdout, /^\+ docker compose exec (-T )?ollama ollama pull bge-m3$/m);
    assert.doesNotMatch(stdout, /pull onnx-community/);
    // Only what was chosen is downloaded: the files of the built-in model and the one Ollama model.
    const modelFiles = [...stdout.matchAll(/^\+ curl -fL -o models\/(\S+) https:\/\/huggingface\.co\/(\S+)$/gm)].map((match) => [match[1], match[2]]);
    assert.deepEqual(modelFiles, BUILTIN_FILES.map((file) => [
      `onnx-community/embeddinggemma-2-ONNX/${file}`,
      `onnx-community/embeddinggemma-2-ONNX/resolve/main/${file}`,
    ]));
    assert.deepEqual(stdout.match(/ollama pull \S+/g), ["ollama pull bge-m3"]);
    await assert.rejects(fs.access(path.join(dir, ".env")), "a dry run writes no .env");
  });

  it("turns Chroma off when it is not chosen; LanceDB needs no container", async () => {
    const dir = await makeFolder();
    const { stdout, env } = dryRun(dir, ["--stores", "2,6", "--models", "none"]);
    assert.equal(env.get("RAG_VECTOR_STORES"), "qdrant,lancedb");
    assert.equal(env.get("COMPOSE_PROFILES"), "qdrant");
    // Chroma that was not chosen is taken away from Docker (no image pull, no container); the file is written when missing.
    assert.equal(env.get("COMPOSE_FILE"), "docker-compose.yml:docker-compose.no-chroma.yml");
    assert.equal(env.get("COMPOSE_PATH_SEPARATOR"), ":");
    assert.equal(env.has("CHROMA_REPLICAS"), false);
    assert.match(stdout, /^\+ \(write docker-compose\.no-chroma\.yml\)$/m);
    assert.match(stdout, /^\+ docker compose pull$/m);
    assert.equal(env.has("PGVECTOR_PASSWORD"), false);
    assert.equal(env.has("RAG_OLLAMA_URL"), false);
    assert.doesNotMatch(stdout, /ollama pull/);
    assert.doesNotMatch(stdout, /\/resolve\/main\//, "no model file for a model that was not chosen");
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
    assert.equal(env.has("CHROMA_REPLICAS"), false);
    assert.equal(env.has("COMPOSE_FILE"), false, "Chroma is chosen: the plain compose file");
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
    assert.equal(env.has("CHROMA_REPLICAS"), false);
    assert.equal(env.has("COMPOSE_FILE"), false, "Chroma is chosen: the plain compose file");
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

    // An override file made after the CA bundle was turned on is read as well (and every file is named once).
    await fs.writeFile(path.join(dir, ".env"), `EXTRA_CA_CERTS=${path.join(dir, "ca.pem")}\nCOMPOSE_FILE=docker-compose.yml:docker-compose.ca.yml\n`);
    const later = dryRun(dir, ["--stores", "chroma", "--models", "none"]);
    assert.equal(later.env.get("COMPOSE_FILE"), "docker-compose.yml:docker-compose.ca.yml:docker-compose.override.yml");
    await fs.writeFile(path.join(dir, ".env"), `EXTRA_CA_CERTS=${path.join(dir, "ca.pem")}\nCOMPOSE_FILE=${later.env.get("COMPOSE_FILE")}\n`);
    assert.equal(dryRun(dir, ["--stores", "chroma", "--models", "none"]).env.get("COMPOSE_FILE"), later.env.get("COMPOSE_FILE"));
  });

  it("uses Ollama on this computer without its container and checks that the containers reach it", async () => {
    const dir = await makeFolder();
    const { stdout, env } = dryRun(dir, ["--stores", "chroma", "--models", "2", "--ollama", "host"]);
    assert.equal(env.get("RAG_OLLAMA_URL"), "http://host.docker.internal:11434/v1");
    assert.equal(env.get("COMPOSE_PROFILES"), "");
    assert.match(stdout, /Ollama on this computer answers the containers at http:\/\/host\.docker\.internal:11434/);
    assert.match(stdout, /bge-m3/);
    assert.doesNotMatch(stdout, /docker compose exec (-T )?ollama/);
    // With the ollama command when this computer has it, else through Ollama's API: the chosen model only.
    const pulled = [...stdout.matchAll(/ollama pull (\S+)|api\/pull -d \{"model":"([^"]+)"/g)].map((match) => match[1] ?? match[2]);
    assert.deepEqual(pulled, ["bge-m3"]);
    assert.doesNotMatch(stdout, /\/resolve\/main\//, "the built-in model was not chosen: none of its files");
  });

  it("asks without a terminal: the defaults are Chroma and the built-in model", async () => {
    const dir = await makeFolder();
    const result = install(dir, ["--dry-run"]);
    assert.equal(result.status, 0, result.stderr);
    const env = dryRunEnv(result.stdout);
    assert.equal(env.get("RAG_VECTOR_STORES"), "chroma");
    assert.equal(env.has("CHROMA_REPLICAS"), false);
    assert.equal(env.has("COMPOSE_FILE"), false, "Chroma is chosen: the plain compose file");
    assert.equal(env.get("COMPOSE_PROFILES"), "");
    assert.doesNotMatch(result.stdout, /ollama pull/);
  });

  it("moves the Chroma switch of an earlier install.sh (CHROMA_REPLICAS=0) to the override file, and back when Chroma is chosen", async () => {
    const dir = await makeFolder();
    await fs.copyFile(path.join(root, "docker-compose.no-chroma.yml"), path.join(dir, "docker-compose.no-chroma.yml"));
    await fs.writeFile(path.join(dir, ".env"), "RAG_VECTOR_STORES=qdrant\nCOMPOSE_PROFILES=qdrant\nCHROMA_REPLICAS=0\n");
    const old = dryRun(dir, ["--models", "none"]);
    assert.equal(old.env.get("RAG_VECTOR_STORES"), "qdrant");
    assert.equal(old.env.has("CHROMA_REPLICAS"), false);
    assert.equal(old.env.get("COMPOSE_FILE"), "docker-compose.yml:docker-compose.no-chroma.yml");
    assert.doesNotMatch(old.stdout, /write docker-compose\.no-chroma\.yml/, "the file of the release is kept");

    await fs.writeFile(path.join(dir, ".env"), [
      "RAG_VECTOR_STORES=qdrant", "COMPOSE_PROFILES=qdrant", "EXTRA_CA_CERTS=/etc/ca.pem",
      "COMPOSE_FILE=docker-compose.yml:docker-compose.no-chroma.yml:docker-compose.ca.yml", "COMPOSE_PATH_SEPARATOR=:", "",
    ].join("\n"));
    const added = dryRun(dir, ["--stores", "chroma", "--models", "none"]);
    assert.equal(added.env.get("RAG_VECTOR_STORES"), "chroma,qdrant");
    assert.equal(added.env.get("COMPOSE_FILE"), "docker-compose.yml:docker-compose.ca.yml");
  });

  it("offers chat models as an optional choice: none pulls nothing and starts no Ollama", async () => {
    const dir = await makeFolder();
    const chat = JSON.parse(await fs.readFile(path.join(root, "catalog/chat-models.json"), "utf8")) as { models: { id: string; model: string; label: string }[] };
    const first = chat.models[0];
    assert.ok(first);

    const asked = install(dir, ["--dry-run"]);
    assert.equal(asked.status, 0, asked.stderr);
    assert.match(asked.stdout, /Chat model for written answers \(Enter = none: search only\)/);
    for (const model of chat.models) assert.ok(asked.stdout.includes(model.label), model.label);
    assert.ok(asked.stdout.indexOf("Embedding models") < asked.stdout.indexOf("Chat model for written answers"), "the third question");
    assert.doesNotMatch(asked.stdout, /ollama pull/);
    assert.equal(dryRunEnv(asked.stdout).get("COMPOSE_PROFILES"), "");

    const none = dryRun(dir, ["--stores", "chroma", "--models", "1", "--chat-models", "none"]);
    assert.equal(none.env.get("COMPOSE_PROFILES"), "");
    assert.equal(none.env.has("RAG_OLLAMA_URL"), false);
    assert.doesNotMatch(none.stdout, /ollama pull/);

    // One chat model, no Ollama embedding model: Ollama starts for it and only that model is pulled.
    const one = dryRun(dir, ["--stores", "chroma", "--models", "1", "--chat-models", "1"]);
    assert.equal(one.env.get("COMPOSE_PROFILES"), "ollama");
    assert.equal(one.env.get("RAG_OLLAMA_URL"), "http://ollama:11434/v1");
    assert.deepEqual(one.stdout.match(/ollama pull \S+/g), [`ollama pull ${first.model}`]);

    // By id, with an Ollama embedding model, on this computer's Ollama: both are pulled there, no container.
    const host = dryRun(dir, ["--stores", "chroma", "--models", "2", "--chat-models", first.id, "--ollama", "host"]);
    assert.equal(host.env.get("COMPOSE_PROFILES"), "");
    assert.equal(host.env.get("RAG_OLLAMA_URL"), "http://host.docker.internal:11434/v1");
    assert.doesNotMatch(host.stdout, /docker compose exec (-T )?ollama/);
    assert.ok(host.stdout.includes("bge-m3") && host.stdout.includes(first.model), host.stdout);

    // A later run that names no chat model keeps the Ollama that was set up, and pulls nothing.
    await fs.writeFile(path.join(dir, ".env"), "RAG_VECTOR_STORES=chroma\nCOMPOSE_PROFILES=ollama\nRAG_OLLAMA_URL=http://ollama:11434/v1\n");
    const later = dryRun(dir, ["--models", "none"]);
    assert.equal(later.env.get("COMPOSE_PROFILES"), "ollama");
    assert.doesNotMatch(later.stdout, /ollama pull/);

    const unknown = install(dir, ["--dry-run", "--yes", "--stores", "chroma", "--models", "none", "--chat-models", "nope"]);
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, /Unknown chat model: nope/);
  });

  it("--subnet pins the network of the containers in docker-compose.network.yml", async () => {
    const dir = await makeFolder();
    const { stdout, env } = dryRun(dir, ["--stores", "chroma", "--models", "none", "--subnet", "10.231.5.0/24"]);
    assert.equal(env.get("COMPOSE_FILE"), "docker-compose.yml:docker-compose.network.yml");
    assert.match(stdout, /^\+ \(write docker-compose\.network\.yml\)$/m);
    for (const bad of ["10.231.5.0", "10.231.5.0/33", "300.1.1.0/24", "a.b.c.d/24"]) {
      const result = install(dir, ["--dry-run", "--yes", "--stores", "chroma", "--models", "none", "--subnet", bad]);
      assert.notEqual(result.status, 0, bad);
      assert.match(result.stderr, /--subnet needs a network like/);
    }
  });

  it("--build builds ragstation:local, never the official name, and .env keeps it for later runs", async () => {
    const dir = await makeFolder();
    const noClone = install(dir, ["--dry-run", "--yes", "--build", "--stores", "chroma", "--models", "none"]);
    assert.notEqual(noClone.status, 0);
    assert.match(noClone.stderr, /--build needs a clone of the repository/);

    await fs.writeFile(path.join(dir, "Dockerfile"), "FROM scratch\n");
    const built = dryRun(dir, ["--build", "--stores", "chroma", "--models", "none"]);
    assert.equal(built.env.get("RAGSTATION_IMAGE"), "ragstation:local");
    assert.match(built.stdout, /^\+ docker build --network host --tag ragstation:local \.$/m);
    assert.match(built.stdout, /^\+ docker compose pull --ignore-buildable$/m);
    assert.doesNotMatch(built.stdout, /^\+ docker compose pull$/m);

    await fs.writeFile(path.join(dir, ".env"), "RAGSTATION_IMAGE=ragstation:local\n");
    const again = dryRun(dir, ["--stores", "chroma", "--models", "none"]);
    assert.equal(again.env.get("RAGSTATION_IMAGE"), "ragstation:local");
    assert.doesNotMatch(again.stdout, /docker build/);
    assert.match(again.stdout, /^\+ docker compose pull --ignore-buildable$/m, "an image built here is not pulled");

    await fs.writeFile(path.join(dir, ".env"), "RAGSTATION_IMAGE=ghcr.io/kmkarakaya/ragstation:0.2.1\n");
    const pinned = dryRun(dir, ["--stores", "chroma", "--models", "none"]);
    assert.equal(pinned.env.get("RAGSTATION_IMAGE"), "ghcr.io/kmkarakaya/ragstation:0.2.1");
    assert.match(pinned.stdout, /^\+ docker compose pull$/m);

    // --build with a name of its own in .env: that tag is built, and stays.
    await fs.writeFile(path.join(dir, ".env"), "RAGSTATION_IMAGE=registry.example/team/ragstation:dev\n");
    const named = dryRun(dir, ["--build", "--stores", "chroma", "--models", "none"]);
    assert.equal(named.env.get("RAGSTATION_IMAGE"), "registry.example/team/ragstation:dev");
    assert.match(named.stdout, /^\+ docker build --network host --tag registry\.example\/team\/ragstation:dev \.$/m);
    assert.doesNotMatch(named.stdout, /ragstation:local/);

    await fs.writeFile(path.join(dir, ".env"), "RAGSTATION_IMAGE=ghcr.io/kmkarakaya/ragstation:0.2.1\n");
    const official = dryRun(dir, ["--build", "--stores", "chroma", "--models", "none"]);
    assert.equal(official.env.get("RAGSTATION_IMAGE"), "ragstation:local");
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

/**
 * A real run needs Docker. These stand-ins for `docker` and `curl` answer what install.sh asks (the Compose version,
 * the TLS check, /health), so everything around them is the real script: the .env it writes and what it says.
 */
async function makeStandIns(dir: string, tlsAnswers: string[]): Promise<NodeJS.ProcessEnv> {
  const bin = path.join(dir, "stand-ins");
  await fs.mkdir(bin);
  await fs.writeFile(path.join(dir, "tls-answers"), `${tlsAnswers.join("\n")}\n`);
  await fs.writeFile(path.join(bin, "docker"), [
    "#!/bin/sh",
    `echo "$*" >> "${dir}/docker-calls"`,
    'case "$*" in',
    '  "compose version --short") echo 2.29.1 ;;',
    `  "compose run "*) head -n 1 "${dir}/tls-answers"; sed -i.old 1d "${dir}/tls-answers" ;;`,
    "esac",
    "exit 0",
    "",
  ].join("\n"), { mode: 0o755 });
  // curl: /health answers, and a download (-o FILE) writes that file.
  await fs.writeFile(path.join(bin, "curl"), [
    "#!/bin/sh",
    `echo "$*" >> "${dir}/curl-calls"`,
    'out=""',
    'while [ $# -gt 0 ]; do',
    '  if [ "$1" = -o ]; then out=$2; shift; fi',
    "  shift",
    "done",
    'if [ -n "$out" ] && [ "$out" != /dev/null ]; then echo data > "$out"; fi',
    "exit 0",
    "",
  ].join("\n"), { mode: 0o755 });
  return { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` };
}

/** The places install.sh looks for this computer's CA bundle (Linux). */
const hostBundle = process.platform === "linux"
  ? [
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/ca-bundle.pem",
    "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
    "/etc/ssl/cert.pem",
  ].find((file) => fsSync.existsSync(file) && fsSync.statSync(file).size > 0)
  : undefined;

describe("install.sh (a real run with stand-ins for docker and curl)", { skip: hasBash && process.platform !== "win32" ? false : "needs bash" }, () => {
  it("writes .env for its owner only, keeps the user's lines and backs the old file up", async () => {
    const dir = await makeFolder();
    const env = await makeStandIns(dir, ["ok"]);
    const before = "# mine\nBACKEND_HOST_PORT=3020\nMY_OWN=1 # stays\n";
    await fs.writeFile(path.join(dir, ".env"), before);
    await fs.chmod(path.join(dir, ".env"), 0o644);
    const result = install(dir, ["--yes", "--stores", "chroma,pgvector", "--models", "none"], "", env);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

    const written = await fs.readFile(path.join(dir, ".env"), "utf8");
    assert.ok(written.startsWith(before), written);
    assert.match(written, /^RAG_VECTOR_STORES=chroma,pgvector$/m);
    assert.match(written, /^PGVECTOR_PASSWORD=[0-9a-f]{32}$/m);
    assert.equal((await fs.stat(path.join(dir, ".env"))).mode & 0o777, 0o600, ".env holds the database password");
    assert.equal(await fs.readFile(path.join(dir, ".env.bak"), "utf8"), before);
    assert.equal((await fs.stat(path.join(dir, ".env.bak"))).mode & 0o777, 0o600);
    assert.doesNotMatch(result.stdout + result.stderr, /[0-9a-f]{32}/, "the password is not printed");
    assert.match(result.stdout, /RAGStation is running\. Vector databases: chroma, pgvector\./);
    assert.match(result.stdout, /http:\/\/localhost:3020\/admin/);
  });

  it("offers the built-in model on the first run only: a later run that names no model downloads none", async () => {
    const dir = await makeFolder();
    const first = dryRun(dir, ["--stores", "chroma"]);
    assert.match(first.stdout, /Downloading the built-in model onnx-community\/embeddinggemma-2-ONNX/);
    // install.sh ran before (it wrote RAG_VECTOR_STORES), with an Ollama model: adding a database adds nothing else.
    await fs.writeFile(path.join(dir, ".env"), "RAG_VECTOR_STORES=weaviate,lancedb\nCOMPOSE_PROFILES=weaviate,ollama\nRAG_OLLAMA_URL=http://ollama:11434/v1\n");
    const later = dryRun(dir, ["--stores", "chroma"]);
    assert.equal(later.env.get("RAG_VECTOR_STORES"), "chroma,weaviate,lancedb");
    assert.equal(later.env.get("RAG_OLLAMA_URL"), "http://ollama:11434/v1", "the Ollama of the first run stays");
    assert.match(later.stdout, /Installed earlier: the models downloaded then stay\. Enter = none/);
    assert.doesNotMatch(later.stdout, /Downloading the built-in model|resolve\/main|ollama pull/, "a model that was not chosen is not downloaded");
    // A model that is named is added as before.
    assert.match(dryRun(dir, ["--stores", "chroma", "--models", "1"]).stdout, /Downloading the built-in model/);
  });

  it("downloads the files of a chosen built-in model into ./models, once, and nothing for a model that was not chosen", async () => {
    const dir = await makeFolder();
    const env = await makeStandIns(dir, ["ok", "ok", "ok"]);
    const downloads = () => fsSync.readFileSync(path.join(dir, "curl-calls"), "utf8").split("\n").filter((line) => line.includes("/resolve/main/"));

    const none = install(dir, ["--yes", "--stores", "chroma", "--models", "none"], "", env);
    assert.equal(none.status, 0, `${none.stdout}\n${none.stderr}`);
    assert.deepEqual(await fs.readdir(path.join(dir, "models")), []);
    assert.deepEqual(downloads(), []);

    // A later run that names no model: the built-in one is not downloaded behind the user's back.
    const later = install(dir, ["--yes", "--stores", "chroma"], "", env);
    assert.equal(later.status, 0, `${later.stdout}\n${later.stderr}`);
    assert.deepEqual(await fs.readdir(path.join(dir, "models")), []);
    assert.deepEqual(downloads(), []);

    const first = install(dir, ["--yes", "--stores", "chroma", "--models", "1"], "", env);
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
    const modelDir = path.join(dir, "models/onnx-community/embeddinggemma-2-ONNX");
    for (const file of BUILTIN_FILES) assert.equal(await fs.readFile(path.join(modelDir, file), "utf8"), "data\n", file);
    assert.deepEqual((await fs.readdir(modelDir, { recursive: true })).filter((name) => name.endsWith(".part")), [], "no unfinished file is left");
    assert.deepEqual(downloads().map((line) => line.split(" ").pop()), BUILTIN_FILES.map((file) => `https://huggingface.co/onnx-community/embeddinggemma-2-ONNX/resolve/main/${file}`));

    const second = install(dir, ["--yes", "--stores", "chroma", "--models", "1"], "", env);
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
    assert.equal(downloads().length, BUILTIN_FILES.length, "files that are there are not downloaded again");
  });

  it("takes one untrusted certificate as TLS inspection and turns the CA bundle on", { skip: hostBundle ? false : "no CA bundle in a known place" }, async () => {
    const dir = await makeFolder();
    const env = await makeStandIns(dir, ["tls SELF_SIGNED_CERT_IN_CHAIN us.aws.cdn.hf.co", "ok"]);
    const result = install(dir, ["--yes", "--stores", "chroma", "--models", "2", "--ollama", "docker"], "", env);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /TLS inspection found: a container does not trust the certificate of us\.aws\.cdn\.hf\.co \(SELF_SIGNED_CERT_IN_CHAIN\)/);
    assert.match(result.stdout, /Containers trust it now/);

    const written = await fs.readFile(path.join(dir, ".env"), "utf8");
    assert.ok(written.includes(`\nEXTRA_CA_CERTS=${hostBundle}\n`), written);
    assert.match(written, /^COMPOSE_FILE=docker-compose\.yml:docker-compose\.ca\.yml$/m);
    // Asked: the Hugging Face API, a model file (its redirect leads to the CDN) and, for Ollama models, its registry.
    const calls = await fs.readFile(path.join(dir, "docker-calls"), "utf8");
    assert.match(calls, /^\}\)\(\); https:\/\/huggingface\.co\/api\/models\?limit=1 https:\/\/huggingface\.co\/onnx-community\/embeddinggemma-2-ONNX\/resolve\/main\/onnx\/model_quantized\.onnx https:\/\/registry\.ollama\.ai\/v2\/$/m);
  });

  it("pulls and starts nothing of Chroma when it is not chosen, and writes the override file when it is missing", async () => {
    const dir = await makeFolder();
    const env = await makeStandIns(dir, ["ok"]);
    const result = install(dir, ["--yes", "--no-ca", "--stores", "qdrant", "--models", "none"], "", env);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const override = await fs.readFile(path.join(dir, "docker-compose.no-chroma.yml"), "utf8");
    assert.match(override, /\nservices:\n {2}chroma:\n {4}profiles: \["chroma-off"\]\n$/);
    const written = await fs.readFile(path.join(dir, ".env"), "utf8");
    assert.match(written, /^COMPOSE_FILE=docker-compose\.yml:docker-compose\.no-chroma\.yml$/m);
    assert.match(written, /^COMPOSE_PROFILES=qdrant$/m);
    const calls = (await fs.readFile(path.join(dir, "docker-calls"), "utf8")).trim().split("\n");
    // Every image comes through `docker compose pull`, which reads the profiles and the override of .env.
    assert.deepEqual(calls.filter((call) => /\bpull\b/.test(call)), ["compose pull"]);
    assert.equal(calls.some((call) => /chroma/i.test(call)), false);
    assert.ok(calls.indexOf("compose pull") < calls.indexOf("compose up -d"));
  });

  it("moves the containers to a free network when a route of this computer covers the one Docker chose", async () => {
    const dir = await makeFolder();
    const env = await makeStandIns(dir, ["ok"]);
    const id = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
    // Docker chose 172.20.0.0/16; a VPN (ppp0) routes 172.20.0.0/14 and the first candidate, 10.231.0.0/24.
    await fs.writeFile(path.join(dir, "stand-ins", "docker"), [
      "#!/bin/sh",
      `echo "$*" >> "${dir}/docker-calls"`,
      'case "$*" in',
      '  "compose version --short") echo 2.29.1 ;;',
      '  "compose config") echo "name: ragtest" ;;',
      `  "network ls "*) echo ${id} ;;`,
      '  "network inspect "*) echo "172.20.0.0/16 " ;;',
      "esac",
      "exit 0",
      "",
    ].join("\n"), { mode: 0o755 });
    await fs.writeFile(path.join(dir, "stand-ins", "ip"), [
      "#!/bin/sh",
      "cat <<'EOF'",
      "default via 192.168.1.1 dev eth0 proto dhcp metric 100",
      "0.0.0.0/1 dev ppp0 scope link",
      "10.231.0.0/24 dev ppp0 scope link",
      "172.20.0.0/14 dev ppp0 scope link",
      "172.20.0.0/16 dev br-abcdef012345 proto kernel scope link src 172.20.0.1",
      "192.168.1.0/24 dev eth0 proto kernel scope link src 192.168.1.20",
      "EOF",
      "",
    ].join("\n"), { mode: 0o755 });
    const result = install(dir, ["--yes", "--no-ca", "--stores", "chroma", "--models", "none"], "", env);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /network 172\.20\.0\.0\/16 overlaps the route 172\.20\.0\.0\/14 \(ppp0\)/);
    assert.match(result.stdout, /Using 10\.232\.0\.0\/24 instead/);
    assert.match(await fs.readFile(path.join(dir, "docker-compose.network.yml"), "utf8"), /\nnetworks:\n {2}default:\n {4}ipam:\n {6}config:\n {8}- subnet: 10\.232\.0\.0\/24\n$/);
    assert.match(await fs.readFile(path.join(dir, ".env"), "utf8"), /^COMPOSE_FILE=docker-compose\.yml:docker-compose\.network\.yml$/m);
    const calls = (await fs.readFile(path.join(dir, "docker-calls"), "utf8")).trim().split("\n");
    const down = calls.indexOf("compose down --remove-orphans");
    assert.ok(down > calls.indexOf("compose pull") && down < calls.indexOf("compose up -d"), calls.join("\n"));
    assert.equal(calls.some((call) => /--volumes|volume rm| -v\b/.test(call)), false, "data is never removed");
  });

  it("leaves a network alone that no route covers, and takes --subnet as given", async () => {
    const dir = await makeFolder();
    const env = await makeStandIns(dir, ["ok"]);
    const id = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
    await fs.writeFile(path.join(dir, "stand-ins", "docker"), [
      "#!/bin/sh",
      `echo "$*" >> "${dir}/docker-calls"`,
      'case "$*" in',
      '  "compose version --short") echo 2.29.1 ;;',
      '  "compose config") echo "name: ragtest" ;;',
      `  "network ls "*) echo ${id} ;;`,
      '  "network inspect "*) echo "172.20.0.0/16 " ;;',
      "esac",
      "exit 0",
      "",
    ].join("\n"), { mode: 0o755 });
    // The network's own bridge route is not a clash.
    await fs.writeFile(path.join(dir, "stand-ins", "ip"),
      "#!/bin/sh\necho 'default via 192.168.1.1 dev eth0'\necho '172.20.0.0/16 dev br-abcdef012345 proto kernel scope link src 172.20.0.1'\n", { mode: 0o755 });
    const free = install(dir, ["--yes", "--no-ca", "--stores", "chroma", "--models", "none"], "", env);
    assert.equal(free.status, 0, `${free.stdout}\n${free.stderr}`);
    await assert.rejects(fs.access(path.join(dir, "docker-compose.network.yml")));
    assert.doesNotMatch(await fs.readFile(path.join(dir, "docker-calls"), "utf8"), /compose down/);

    const pinned = install(dir, ["--yes", "--no-ca", "--stores", "chroma", "--models", "none", "--subnet", "10.240.7.0/24"], "", env);
    assert.equal(pinned.status, 0, `${pinned.stdout}\n${pinned.stderr}`);
    assert.match(pinned.stdout, /Moving the containers to the network 10\.240\.7\.0\/24 \(it was 172\.20\.0\.0\/16\)/);
    assert.match(await fs.readFile(path.join(dir, "docker-compose.network.yml"), "utf8"), /- subnet: 10\.240\.7\.0\/24\n$/);
    assert.match(await fs.readFile(path.join(dir, "docker-calls"), "utf8"), /^compose down --remove-orphans$/m);
  });

  it("reports the backend that does not answer instead of saying that it runs", async () => {
    const dir = await makeFolder();
    const env = await makeStandIns(dir, ["ok"]);
    // curl fails: /health never answers. `sleep` is replaced so the three minutes pass at once.
    await fs.writeFile(path.join(dir, "stand-ins", "curl"), "#!/bin/sh\nexit 7\n", { mode: 0o755 });
    await fs.writeFile(path.join(dir, "stand-ins", "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const result = install(dir, ["--yes", "--no-ca", "--stores", "chroma", "--models", "none"], "", env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /the backend does not answer on http:\/\/localhost:3010/);
    assert.doesNotMatch(result.stdout, /RAGStation is running/);
  });
});

describe("the TLS check of install.sh", () => {
  it("is JavaScript that Node runs, and says when nothing answers", () => {
    const script = fsSync.readFileSync(path.join(root, "install.sh"), "utf8");
    const js = /\ntls_check_js\(\) \{\n {2}cat <<'EOF'\n([\s\S]*?)\nEOF\n/.exec(script)?.[1];
    assert.ok(js, "tls_check_js is a here-document");
    const result = spawnSync(process.execPath, ["-e", js, "https://127.0.0.1:1/"], { encoding: "utf8" });
    assert.equal(result.stdout.trim(), "net ECONNREFUSED", result.stderr);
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
    assert.doesNotMatch(compose, /CHROMA_REPLICAS|replicas:/);
    // Chroma not chosen: an override puts it in a profile that nothing turns on, so pull and up leave it alone.
    const noChroma = await fs.readFile(path.join(root, "docker-compose.no-chroma.yml"), "utf8");
    assert.match(noChroma, /\nservices:\n {2}chroma:\n {4}profiles: \["chroma-off"\]\n/);
    assert.match(compose, /\n {6}chroma:\n {8}condition: service_started\n {8}required: false\n/);
    assert.match(compose, /RAG_VECTOR_STORES: \$\{RAG_VECTOR_STORES:-\}/);
    // The official image unless .env names another one (install.sh --build: ragstation:local).
    assert.match(compose, /\n {4}image: \$\{RAGSTATION_IMAGE:-ghcr\.io\/kmkarakaya\/ragstation:latest\}\n/);
  });

  it("ships in a release what install.sh reads next to itself", { skip: hasBash ? false : "bash is not available" }, async () => {
    const files = ["install.sh", "docker-compose.yml", "docker-compose.ca.yml", "docker-compose.no-chroma.yml", "catalog/embedding-models.json", "catalog/chat-models.json"];
    const ci = await fs.readFile(path.join(root, ".github/workflows/ci.yml"), "utf8");
    const readme = await fs.readFile(path.join(root, "README.md"), "utf8");
    const download = /releases\/latest\/download\/\{([^}]+)\}/.exec(readme)?.[1]?.split(",") ?? [];
    // A release folder is flat: the catalogs are next to install.sh, not in catalog/.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ragstation-install-"));
    folders.push(dir);
    for (const file of files) {
      assert.match(ci, new RegExp(`\\s${file.replace(/[.\/]/g, "\\$&")}(\\s|$)`), `${file} is a release asset`);
      assert.ok(download.includes(path.basename(file)), `README downloads ${file}`);
      await fs.copyFile(path.join(root, file), path.join(dir, path.basename(file)));
    }
    const { stdout, env } = dryRun(dir, ["--stores", "qdrant", "--models", "none", "--chat-models", "1"]);
    assert.equal(env.get("COMPOSE_FILE"), "docker-compose.yml:docker-compose.no-chroma.yml");
    assert.equal(env.get("COMPOSE_PROFILES"), "qdrant,ollama");
    assert.match(stdout, /ollama pull \S+/);
  });

  it("keeps the CA bundle in its own file", async () => {
    const compose = await fs.readFile(path.join(root, "docker-compose.yml"), "utf8");
    const ca = await fs.readFile(path.join(root, "docker-compose.ca.yml"), "utf8");
    const settings = compose.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
    assert.doesNotMatch(settings, /EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR/);
    // Both containers ADD the bundle to their own CA list. Ollama (Go) reads it from a folder of its own, named
    // before the image's folder; SSL_CERT_FILE would replace the image's list, so an incomplete bundle would break it.
    const caSettings = ca.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
    assert.match(caSettings, /NODE_EXTRA_CA_CERTS: \/etc\/ragstation\/ca-bundle\.pem\n/);
    assert.match(caSettings, /SSL_CERT_DIR: \/etc\/ragstation\/ca:\/etc\/ssl\/certs\n/);
    assert.doesNotMatch(caSettings, /SSL_CERT_FILE/);
    assert.match(caSettings, /\$\{EXTRA_CA_CERTS:\?[^}]*\}:\/etc\/ragstation\/ca-bundle\.pem:ro\n/);
    assert.match(caSettings, /\$\{EXTRA_CA_CERTS:\?[^}]*\}:\/etc\/ragstation\/ca\/extra-ca\.pem:ro\n/);
  });
});
