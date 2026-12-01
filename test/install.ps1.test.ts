import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

/**
 * install.ps1, the Windows twin of install.sh. The first group reads the script (no PowerShell needed). The others run
 * it with PowerShell 7 (`pwsh` on the PATH, or the program RAG_TEST_PWSH names) and are skipped when there is none;
 * Windows PowerShell 5.1 runs it in CI (the windows job of .github/workflows/ci.yml). Nothing here talks to Docker.
 */
const root = process.cwd();
const script = fsSync.readFileSync(path.join(root, "install.ps1"), "utf8");
const shellScript = fsSync.readFileSync(path.join(root, "install.sh"), "utf8");
const folders: string[] = [];

function findPwsh(): string | undefined {
  for (const candidate of [process.env.RAG_TEST_PWSH, "pwsh"]) {
    if (!candidate) continue;
    if (spawnSync(candidate, ["-NoLogo", "-NoProfile", "-Command", "exit 0"]).status === 0) return candidate;
  }
  return undefined;
}
const pwsh = findPwsh();
const needsPwsh = pwsh ? false : "PowerShell 7 (pwsh) is not available; set RAG_TEST_PWSH to run these";
const hasBash = spawnSync("bash", ["--version"]).status === 0;
const notWindows = process.platform !== "win32";

const BUILTIN_FILES = ["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/model_quantized.onnx", "onnx/model_quantized.onnx_data"];
const COPIED = ["install.ps1", "install.sh", "docker-compose.yml", "docker-compose.ca.yml", "docker-compose.no-chroma.yml", "catalog/embedding-models.json", "catalog/chat-models.json"];

interface CatalogModel {
  id: string;
  provider: string;
  model: string;
  label: string;
  downloadMb: number;
  contextTokens: number;
}

function readCatalog(name: string): CatalogModel[] {
  return (JSON.parse(fsSync.readFileSync(path.join(root, "catalog", name), "utf8")) as { models: CatalogModel[] }).models;
}
const embeddingModels = readCatalog("embedding-models.json");
const chatModels = readCatalog("chat-models.json");
const builtinNumber = embeddingModels.findIndex((model) => model.provider === "builtin") + 1;
const ollamaNumber = embeddingModels.findIndex((model) => model.provider === "ollama") + 1;

async function makeFolder(leaveOut: string[] = []): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ragstation-install-ps1-"));
  folders.push(dir);
  await fs.mkdir(path.join(dir, "catalog"));
  for (const file of COPIED) {
    if (!leaveOut.includes(file)) await fs.copyFile(path.join(root, file), path.join(dir, file));
  }
  return dir;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function clean(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b[=>]/g, "").replace(/\r\n/g, "\n");
}

function installPs1(dir: string, args: string[], input = "", env: NodeJS.ProcessEnv = process.env) {
  const policy = notWindows ? [] : ["-ExecutionPolicy", "Bypass"];
  const result = spawnSync(pwsh ?? "pwsh", ["-NoLogo", "-NoProfile", ...policy, "-File", path.join(dir, "install.ps1"), ...args], {
    cwd: dir,
    input,
    encoding: "utf8",
    env: { ...env, TERM: "dumb", NO_COLOR: "1" },
  });
  return { status: result.status, stdout: clean(result.stdout ?? ""), stderr: clean(result.stderr ?? "") };
}

/** The .env a dry run prints: its lines, and its KEY=value pairs. */
function dryRunEnv(stdout: string): { lines: string[]; env: Map<string, string> } {
  const start = stdout.indexOf("--- .env (dry run: not written) ---");
  const end = stdout.indexOf("--- end of .env ---");
  assert.ok(start >= 0 && end > start, `no .env in the output:\n${stdout}`);
  const lines = stdout.slice(start, end).split("\n").slice(1);
  const env = new Map<string, string>();
  for (const line of lines) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line);
    const key = match?.[1];
    if (key !== undefined) env.set(key, match?.[2] ?? "");
  }
  return { lines, env };
}

function dryRun(dir: string, args: string[]) {
  const result = installPs1(dir, ["-DryRun", "-Yes", ...args]);
  assert.equal(result.status, 0, `install.ps1 failed:\n${result.stdout}\n${result.stderr}`);
  return { ...result, ...dryRunEnv(result.stdout) };
}

after(async () => {
  await Promise.all(folders.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/** The program of the TLS check in install.ps1 (a here-string), and as the script hands it to node: one line. */
const tlsJs = /\n\$TlsCheckJs = @'\n([\s\S]*?)\n'@\n/.exec(script)?.[1] ?? "";

describe("install.ps1 (the file)", () => {
  it("is plain ASCII with LF line ends and no byte order mark (Windows PowerShell 5.1 reads it)", () => {
    const bytes = fsSync.readFileSync(path.join(root, "install.ps1"));
    assert.notEqual(bytes[0], 0xef, "no byte order mark");
    assert.equal(bytes.findIndex((byte) => byte > 126 || byte === 13), -1, "only ASCII, no CR");
  });

  it("uses no PowerShell 7 syntax and the strict settings", () => {
    assert.match(script, /^Set-StrictMode -Version 2$/m);
    assert.match(script, /^\$ErrorActionPreference = 'Stop'$/m);
    // Outside the JavaScript of the TLS check and the comments: no &&, ||, ??, ?. and no ternary.
    const code = script.replace(tlsJs, "").split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
    assert.doesNotMatch(code, /&&|\|\||\?\?|\?\.|\?\[/);
    assert.doesNotMatch(code, /\)\s\?\s[^:\n]+\s:\s/, "no ternary");
    assert.doesNotMatch(code, /Get-Content|Set-Content|Out-File|Add-Content/, "files are read and written with System.IO.File (UTF-8, no BOM)");
    assert.match(code, /New-Object System\.Text\.UTF8Encoding\(\$false\)/);
  });

  it("has the parameters of the options of install.sh, and none for its Linux-only network", () => {
    const params = /\nparam\(\n([\s\S]*?)\n\)\n/.exec(script)?.[1] ?? "";
    const names = [...params.matchAll(/\]\$([A-Za-z]+)/g)].map((match) => match[1]);
    // Rest takes what is not an option, so that the script can refuse it by name.
    assert.deepEqual(names, ["Stores", "Models", "ChatModels", "Ollama", "CaBundle", "NoCa", "Build", "Yes", "DryRun", "ListModels", "Help", "Rest"]);
    assert.doesNotMatch(script, /subnet|--network/i);
  });

  it("knows the same files of a built-in model, addresses and images as install.sh", () => {
    assert.deepEqual([...(/^\$BuiltinModelFiles = @\((.+)\)$/m.exec(script)?.[1] ?? "").matchAll(/'([^']+)'/g)].map((match) => match[1]), BUILTIN_FILES);
    assert.deepEqual(/^BUILTIN_MODEL_FILES="([^"]+)"$/m.exec(shellScript)?.[1]?.split(" "), BUILTIN_FILES);
    const shared: Array<[string, string]> = [
      ["OLLAMA_DOCKER_URL", "OllamaDockerUrl"], ["OLLAMA_HOST_URL", "OllamaHostUrl"], ["TLS_CHECK_OLLAMA_URL", "TlsCheckOllamaUrl"],
      ["MODEL_FILES_URL", "ModelFilesUrl"], ["LOCAL_IMAGE", "LocalImage"], ["OFFICIAL_IMAGE", "OfficialImage"], ["NO_CHROMA_FILE", "NoChromaFile"],
    ];
    for (const [shellName, psName] of shared) {
      const shellValue = new RegExp(`^${shellName}="([^"]+)"$`, "m").exec(shellScript)?.[1];
      assert.ok(shellValue, shellName);
      assert.equal(new RegExp(`^\\$${psName} = '([^']+)'$`, "m").exec(script)?.[1], shellValue, psName);
    }
    const urls = /^TLS_CHECK_URLS="([^"]+)"$/m.exec(shellScript)?.[1]?.split(" ") ?? [];
    assert.deepEqual([...(/^\$TlsCheckUrls = @\((.+)\)$/m.exec(script)?.[1] ?? "").matchAll(/'([^']+)'/g)].map((match) => match[1]), urls);
  });

  it("asks the questions of install.sh, word for word", () => {
    const questions = [
      "Vector databases (one or more, e.g. 1,3):",
      "  1) Chroma   2) Qdrant   3) pgvector (PostgreSQL)   4) Weaviate   5) Milvus   6) LanceDB (no container)",
      "Embedding models (one or more, e.g. 1,2; none = no download):",
      "Chat model for written answers (Enter = none: search only). Runs in Ollama; one downloaded earlier stays:",
      "Ollama: 1) run in Docker (CPU)   2) use Ollama on this computer (found: http://localhost:11434)",
    ];
    for (const question of questions) {
      assert.ok(shellScript.includes(`"${question}"`), `install.sh: ${question}`);
      assert.ok(script.includes(`'${question}'`), `install.ps1: ${question}`);
    }
    const order = questions.map((question) => script.indexOf(question));
    assert.deepEqual([...order].sort((a, b) => a - b), order);
  });

  it("checks TLS with the program of install.sh, without a double quote, and Node runs it as one line", () => {
    assert.ok(tlsJs, "the TLS check is a here-string");
    assert.doesNotMatch(tlsJs, /"/, "Windows PowerShell passes no double quote inside an argument");
    const shellJs = /\ntls_check_js\(\) \{\n {2}cat <<'EOF'\n([\s\S]*?)\nEOF\n/.exec(shellScript)?.[1];
    assert.equal(tlsJs, shellJs?.replace(/"/g, "'"));
    const oneLine = tlsJs.split("\n").map((line) => line.trim()).join(" ");
    const result = spawnSync(process.execPath, ["-e", oneLine, "https://127.0.0.1:1/"], { encoding: "utf8" });
    assert.equal(result.stdout.trim(), "net ECONNREFUSED", result.stderr);
  });

  it("is a release asset, and README downloads it with the files it reads", async () => {
    const ci = await fs.readFile(path.join(root, ".github/workflows/ci.yml"), "utf8");
    assert.match(ci, /gh release create[^\n]*\\\n[^\n]*\sinstall\.ps1\s/);
    assert.match(ci, /runs-on: windows-latest/);
    const readme = await fs.readFile(path.join(root, "README.md"), "utf8");
    const line = readme.split("\n").find((candidate) => candidate.startsWith("curl.exe ")) ?? "";
    const files = /"https:\/\/github\.com\/kmkarakaya\/ragstation\/releases\/latest\/download\/\{([^}]+)\}"/.exec(line)?.[1]?.split(",") ?? [];
    assert.deepEqual(files, ["install.ps1", "docker-compose.yml", "docker-compose.ca.yml", "docker-compose.no-chroma.yml", "embedding-models.json", "chat-models.json"]);
    assert.ok(readme.includes("powershell -ExecutionPolicy Bypass -File .\\install.ps1"));
  });
});

describe("install.ps1 -DryRun", { skip: needsPwsh }, () => {
  it("lists the models as install.sh does", { skip: hasBash ? false : "bash is not available" }, async () => {
    const dir = await makeFolder();
    const result = installPs1(dir, ["-ListModels"]);
    assert.equal(result.status, 0, result.stderr);
    const shell = spawnSync("bash", [path.join(dir, "install.sh"), "--list-models"], { cwd: dir, encoding: "utf8" });
    assert.equal(result.stdout, shell.stdout);
    assert.equal(result.stdout.trim().split("\n").length, embeddingModels.length);
  });

  it("takes databases and models by number and by name", async () => {
    const dir = await makeFolder();
    const builtin = embeddingModels[builtinNumber - 1];
    assert.ok(builtin);
    const byNumber = dryRun(dir, ["-Stores", "3,2", "-Models", String(builtinNumber), "-ChatModels", "none"]);
    const byName = dryRun(dir, ["-Stores", "Qdrant;pgvector", "-Models", builtin.id, "-ChatModels", "none"]);
    for (const run of [byNumber, byName]) {
      assert.equal(run.env.get("RAG_VECTOR_STORES"), "qdrant,pgvector");
      assert.equal(run.env.get("COMPOSE_PROFILES"), "qdrant,pgvector");
      assert.match(run.env.get("PGVECTOR_PASSWORD") ?? "", /^[0-9a-f]{32}$/);
      assert.equal(run.env.has("RAG_OLLAMA_URL"), false);
      const downloads = run.stdout.split("\n").filter((line) => line.includes("/resolve/main/"));
      assert.deepEqual(downloads.map((line) => line.split(" ").pop()), BUILTIN_FILES.map((file) => `https://huggingface.co/${builtin.model}/resolve/main/${file}`));
      assert.deepEqual(downloads.map((line) => line.split(" ")[4]), BUILTIN_FILES.map((file) => `models/${builtin.model}/${file}`));
      assert.doesNotMatch(run.stdout, /ollama pull/);
      assert.match(run.stdout, /^\+ docker compose pull$/m);
      assert.match(run.stdout, /^\+ docker compose up -d$/m);
      assert.match(run.stdout, /^\+ \(wait for http:\/\/localhost:3010\/health\)$/m);
    }
    assert.equal(await fs.access(path.join(dir, ".env")).then(() => true, () => false), false, "a dry run writes nothing");
  });

  it("takes Chroma away from Docker when it is not chosen, and leaves the compose files alone when it is", async () => {
    const dir = await makeFolder();
    const without = dryRun(dir, ["-Stores", "lancedb", "-Models", "none"]);
    assert.equal(without.env.get("RAG_VECTOR_STORES"), "lancedb");
    assert.equal(without.env.get("COMPOSE_PROFILES"), "");
    assert.equal(without.env.get("COMPOSE_FILE"), "docker-compose.yml:docker-compose.no-chroma.yml");
    assert.equal(without.env.get("COMPOSE_PATH_SEPARATOR"), ":");
    assert.doesNotMatch(without.stdout, /resolve\/main/, "a model that was not chosen is not downloaded");
    const withChroma = dryRun(dir, ["-Stores", "1,qdrant", "-Models", "none"]);
    assert.equal(withChroma.env.get("RAG_VECTOR_STORES"), "chroma,qdrant");
    assert.equal(withChroma.env.has("COMPOSE_FILE"), false);
    assert.equal(withChroma.env.has("COMPOSE_PATH_SEPARATOR"), false);
    // The override file is written when the folder has none (a dry run says so).
    const bare = await makeFolder(["docker-compose.no-chroma.yml"]);
    assert.match(dryRun(bare, ["-Stores", "qdrant", "-Models", "none"]).stdout, /^\+ \(write docker-compose\.no-chroma\.yml\)$/m);
  });

  it("offers the built-in model on the first run only: a later run that names no model downloads none", async () => {
    const dir = await makeFolder();
    const first = dryRun(dir, ["-Stores", "chroma"]);
    assert.match(first.stdout, /Downloading the built-in model onnx-community\/embeddinggemma-2-ONNX/);
    // install.ps1 ran before (it wrote RAG_VECTOR_STORES), with an Ollama model: adding a database adds nothing else.
    await fs.writeFile(path.join(dir, ".env"), "RAG_VECTOR_STORES=weaviate,lancedb\nCOMPOSE_PROFILES=weaviate,ollama\nRAG_OLLAMA_URL=http://ollama:11434/v1\n");
    const later = dryRun(dir, ["-Stores", "chroma"]);
    assert.equal(later.env.get("RAG_VECTOR_STORES"), "chroma,weaviate,lancedb");
    assert.equal(later.env.get("RAG_OLLAMA_URL"), "http://ollama:11434/v1", "the Ollama of the first run stays");
    assert.match(later.stdout, /Installed earlier: the models downloaded then stay\. Enter = none/);
    assert.doesNotMatch(later.stdout, /Downloading the built-in model|resolve\/main|ollama pull/, "a model that was not chosen is not downloaded");
    // A model that is named is added as before.
    assert.match(dryRun(dir, ["-Stores", "chroma", "-Models", "1"]).stdout, /Downloading the built-in model/);
  });

  it("offers chat models as an optional choice: none pulls nothing and starts no Ollama", async () => {
    const dir = await makeFolder();
    const chat = chatModels[0];
    assert.ok(chat);
    const none = dryRun(dir, ["-Stores", "chroma", "-Models", "none", "-ChatModels", "none"]);
    assert.equal(none.env.get("COMPOSE_PROFILES"), "");
    assert.equal(none.env.has("RAG_OLLAMA_URL"), false);
    assert.doesNotMatch(none.stdout, /ollama/i);
    const one = dryRun(dir, ["-Stores", "chroma", "-Models", "none", "-ChatModels", "1"]);
    assert.equal(one.env.get("COMPOSE_PROFILES"), "ollama");
    assert.equal(one.env.get("RAG_OLLAMA_URL"), "http://ollama:11434/v1");
    assert.deepEqual(one.stdout.split("\n").filter((line) => line.includes("ollama pull")), [`+ docker compose exec -T ollama ollama pull ${chat.model}`]);
    // Without an answer (-Yes) the chat model is none.
    assert.doesNotMatch(dryRun(dir, ["-Stores", "chroma", "-Models", "none"]).stdout, /ollama pull/);
  });

  it("runs Ollama in Docker, or uses the one on this computer without a container", { skip: ollamaNumber > 0 ? false : "no Ollama model in the catalog" }, async () => {
    const dir = await makeFolder();
    const model = embeddingModels[ollamaNumber - 1];
    assert.ok(model);
    const docker = dryRun(dir, ["-Stores", "chroma", "-Models", String(ollamaNumber), "-Ollama", "docker"]);
    assert.equal(docker.env.get("COMPOSE_PROFILES"), "ollama");
    assert.equal(docker.env.get("RAG_OLLAMA_URL"), "http://ollama:11434/v1");
    assert.match(docker.stdout, new RegExp(`^\\+ docker compose exec -T ollama ollama pull ${escapeRegExp(model.model)}$`, "m"));
    const host = dryRun(dir, ["-Stores", "chroma", "-Models", String(ollamaNumber), "-Ollama", "host"]);
    assert.equal(host.env.get("COMPOSE_PROFILES"), "");
    assert.equal(host.env.get("RAG_OLLAMA_URL"), "http://host.docker.internal:11434/v1");
    assert.match(host.stdout, /^\+ \(check that Ollama on this computer answers the containers at http:\/\/host\.docker\.internal:11434\)$/m);
    assert.doesNotMatch(host.stdout, /docker compose exec/);
    assert.match(host.stdout, new RegExp(`^\\+ .*(ollama pull |api/pull -d ).*${escapeRegExp(model.model)}`, "m"));
    const wrong = installPs1(dir, ["-DryRun", "-Yes", "-Ollama", "cloud"]);
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /-Ollama is docker or host, not: cloud/);
  });

  it("turns on docker-compose.ca.yml for -CaBundle and skips the TLS check", async () => {
    const dir = await makeFolder();
    await fs.writeFile(path.join(dir, "company-ca.pem"), "-----BEGIN CERTIFICATE-----\n");
    const run = dryRun(dir, ["-Stores", "chroma", "-Models", "none", "-CaBundle", "company-ca.pem"]);
    assert.equal(run.env.get("EXTRA_CA_CERTS")?.replace(/^'|'$/g, ""), path.join(dir, "company-ca.pem").replace(/\\/g, "/"));
    assert.equal(run.env.get("COMPOSE_FILE"), "docker-compose.yml:docker-compose.ca.yml");
    assert.doesNotMatch(run.stdout, /TLS-inspecting/);
    assert.match(dryRun(dir, ["-Stores", "chroma", "-Models", "none"]).stdout, /^\+ \(check from a container, several times per address, whether a TLS-inspecting proxy re-signs HTTPS\)$/m);
    assert.doesNotMatch(dryRun(dir, ["-Stores", "chroma", "-Models", "none", "-NoCa"]).stdout, /TLS-inspecting/);
    const missing = installPs1(dir, ["-DryRun", "-Yes", "-CaBundle", "nothing.pem"]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /CA bundle not found or empty/);
  });

  it("-Build builds ragstation:local or the tag .env names, never the official name, without --network", async () => {
    const dir = await makeFolder();
    const refused = installPs1(dir, ["-DryRun", "-Yes", "-Build"]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /-Build needs a clone of the repository/);
    await fs.writeFile(path.join(dir, "Dockerfile"), "FROM scratch\n");
    const first = dryRun(dir, ["-Build", "-Stores", "chroma", "-Models", "none"]);
    assert.equal(first.env.get("RAGSTATION_IMAGE"), "ragstation:local");
    assert.match(first.stdout, /^\+ docker build --tag ragstation:local \.$/m);
    assert.match(first.stdout, /^\+ docker compose pull --ignore-buildable$/m);
    await fs.writeFile(path.join(dir, ".env"), "RAGSTATION_IMAGE=ghcr.io/kmkarakaya/ragstation:1.2.3\n");
    assert.match(dryRun(dir, ["-Build", "-Stores", "chroma", "-Models", "none"]).stdout, /^\+ docker build --tag ragstation:local \.$/m);
    await fs.writeFile(path.join(dir, ".env"), "RAGSTATION_IMAGE=registry.example/team/ragstation:dev\n");
    const own = dryRun(dir, ["-Build", "-Stores", "chroma", "-Models", "none"]);
    assert.equal(own.env.get("RAGSTATION_IMAGE"), "registry.example/team/ragstation:dev");
    assert.match(own.stdout, /^\+ docker build --tag registry\.example\/team\/ragstation:dev \.$/m);
    // A later run without -Build keeps the image built here and pulls nothing for the backend.
    await fs.writeFile(path.join(dir, ".env"), "RAGSTATION_IMAGE=ragstation:local\n");
    const later = dryRun(dir, ["-Stores", "chroma", "-Models", "none"]);
    assert.doesNotMatch(later.stdout, /docker build/);
    assert.match(later.stdout, /^\+ docker compose pull --ignore-buildable$/m);
  });

  it("merges .env: the user's lines, comments and profiles stay, and a database is never removed", async () => {
    const dir = await makeFolder();
    const mine = ["# my notes", "FOO=bar baz", "", "export BACKEND_HOST_PORT=4010", "RAG_VECTOR_STORES=qdrant,pgvector", "COMPOSE_PROFILES=qdrant,pgvector,mine",
      "PGVECTOR_PASSWORD=secret", "CHROMA_REPLICAS=0", "RAG_PORT=3010 # the port inside"];
    await fs.writeFile(path.join(dir, ".env"), `${mine.join("\r\n")}\r\n`);
    const run = dryRun(dir, ["-Stores", "chroma", "-Models", "none"]);
    assert.match(run.stdout, /^Keeping qdrant pgvector: install\.ps1 does not remove a database that is installed\.$/m);
    assert.deepEqual(run.lines.filter((line) => line !== ""), [
      "# my notes", "FOO=bar baz", "export BACKEND_HOST_PORT=4010", "RAG_VECTOR_STORES=chroma,qdrant,pgvector", "COMPOSE_PROFILES=mine,qdrant,pgvector",
      "PGVECTOR_PASSWORD=secret", "RAG_PORT=3010 # the port inside",
    ]);
    assert.match(run.stdout, /^\+ \(wait for http:\/\/localhost:4010\/health\)$/m);
    assert.equal(await fs.readFile(path.join(dir, ".env"), "utf8"), `${mine.join("\r\n")}\r\n`, "a dry run leaves .env alone");
  });

  it("asks the questions in order and takes the answers from the input; without an answer the defaults", async () => {
    const dir = await makeFolder();
    const answered = installPs1(dir, ["-DryRun"], "2, 6\nnone\n1\n");
    assert.equal(answered.status, 0, answered.stderr);
    const order = ["Vector databases (one or more", "Embedding models (one or more", "Chat model for written answers"].map((text) => answered.stdout.indexOf(text));
    assert.ok(order.every((at) => at >= 0), answered.stdout);
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    const { env } = dryRunEnv(answered.stdout);
    assert.equal(env.get("RAG_VECTOR_STORES"), "qdrant,lancedb");
    assert.equal(env.get("COMPOSE_PROFILES"), "qdrant,ollama");
    const defaults = installPs1(dir, ["-DryRun"], "");
    assert.equal(defaults.status, 0, defaults.stderr);
    assert.equal(dryRunEnv(defaults.stdout).env.get("RAG_VECTOR_STORES"), "chroma");
    assert.match(defaults.stdout, /resolve\/main\/onnx\/model_quantized\.onnx$/m);
    assert.doesNotMatch(defaults.stdout, /ollama pull/);
  });

  it("refuses unknown databases, models and options", async () => {
    const dir = await makeFolder();
    for (const [args, message] of [
      [["-Stores", "sqlite"], /Unknown vector database: sqlite/],
      [["-Models", "no-such-model"], /Unknown model: no-such-model/],
      [["-ChatModels", "no-such-model"], /Unknown chat model: no-such-model/],
      [["extra"], /unknown option: extra/],
    ] as Array<[string[], RegExp]>) {
      const result = installPs1(dir, ["-DryRun", "-Yes", ...args]);
      assert.equal(result.status, 1, `${args.join(" ")}:\n${result.stdout}`);
      assert.match(result.stderr, message);
      assert.doesNotMatch(result.stdout, /^\+ /m, "nothing runs");
    }
    const help = installPs1(dir, ["-Help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /-Stores LIST/);
    assert.match(help.stdout, /A database is never removed/);
  });
});

describe("install.ps1 and install.sh (parity)", { skip: needsPwsh || (hasBash && notWindows ? false : "needs bash") }, () => {
  const flags: Record<string, string> = { "-Stores": "--stores", "-Models": "--models", "-ChatModels": "--chat-models", "-Ollama": "--ollama", "-CaBundle": "--ca-bundle", "-NoCa": "--no-ca", "-Build": "--build" };
  const earlier = ["# earlier", "FOO=bar", "RAG_VECTOR_STORES=weaviate", "COMPOSE_PROFILES=weaviate,mine,ollama", "RAG_OLLAMA_URL=http://host.docker.internal:11434/v1",
    "COMPOSE_FILE=docker-compose.yml:docker-compose.no-chroma.yml", "COMPOSE_PATH_SEPARATOR=:", "RAGSTATION_IMAGE=ghcr.io/kmkarakaya/ragstation:latest", ""].join("\n");
  const cases: Array<{ name: string; args: string[]; env?: string }> = [
    { name: "the defaults", args: [] },
    { name: "three databases, no model", args: ["-Stores", "2,3,6", "-Models", "none", "-ChatModels", "none", "-NoCa"] },
    { name: "an Ollama model and a chat model in Docker", args: ["-Stores", "chroma,milvus", "-Models", `1,${Math.max(ollamaNumber, 1)}`, "-ChatModels", "1", "-Ollama", "docker"] },
    { name: "Ollama on this computer, a CA bundle and a build", args: ["-Stores", "lancedb", "-Models", "none", "-ChatModels", "1", "-Ollama", "host", "-CaBundle", "CA", "-Build"] },
    { name: "an earlier .env", args: ["-Stores", "chroma", "-Models", "none", "-Build"], env: earlier },
  ];
  for (const { name, args, env } of cases) {
    it(`writes the same .env: ${name}`, async () => {
      const shared = await makeFolder();
      await fs.writeFile(path.join(shared, "ca.pem"), "-----BEGIN CERTIFICATE-----\n");
      const results: Array<Map<string, string>> = [];
      for (const shell of ["bash", "pwsh"]) {
        const dir = await makeFolder();
        await fs.writeFile(path.join(dir, "Dockerfile"), "FROM scratch\n");
        if (env !== undefined) await fs.writeFile(path.join(dir, ".env"), env);
        const own = args.map((arg) => (arg === "CA" ? path.join(shared, "ca.pem") : arg));
        if (shell === "bash") {
          const result = spawnSync("bash", [path.join(dir, "install.sh"), "--dry-run", "--yes", ...own.map((arg) => flags[arg] ?? arg)], { cwd: dir, encoding: "utf8" });
          assert.equal(result.status, 0, result.stderr);
          results.push(dryRunEnv(result.stdout).env);
        } else {
          results.push(dryRun(dir, own).env);
        }
      }
      const [fromBash, fromPwsh] = results;
      assert.ok(fromBash && fromPwsh);
      for (const map of [fromBash, fromPwsh]) {
        if (map.has("PGVECTOR_PASSWORD")) {
          assert.match(map.get("PGVECTOR_PASSWORD") ?? "", /^[0-9a-f]{32}$/);
          map.set("PGVECTOR_PASSWORD", "(random)");
        }
      }
      assert.deepEqual([...fromPwsh.entries()], [...fromBash.entries()]);
    });
  }
});

/**
 * A real run needs Docker. These stand-ins for `docker` and `curl` answer what the installer asks (the Compose
 * version, the TLS check, /health), so everything around them is the real script: the files it writes.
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

function assertPlainText(bytes: Buffer, name: string): void {
  assert.notDeepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${name}: no byte order mark`);
  assert.equal(bytes.includes(13), false, `${name}: LF line ends`);
  assert.equal(bytes[bytes.length - 1], 10, `${name}: ends with a line end`);
}

describe("install.ps1 (a real run with stand-ins for docker and curl)", { skip: needsPwsh || (notWindows ? false : "the stand-ins are shell scripts") }, () => {
  it("writes .env and the override file as UTF-8 without a byte order mark and with LF, and backs the old .env up", async () => {
    const dir = await makeFolder(["docker-compose.no-chroma.yml"]);
    const standIns = await makeStandIns(dir, []);
    const before = "\ufeff# my notes\r\nFOO=bar\r\nBACKEND_HOST_PORT=4010\r\n";
    await fs.writeFile(path.join(dir, ".env"), before);
    const builtin = embeddingModels[builtinNumber - 1];
    assert.ok(builtin);
    const result = installPs1(dir, ["-Yes", "-NoCa", "-Stores", "qdrant", "-Models", String(builtinNumber)], "", standIns);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /RAGStation is running\. Vector databases: qdrant\./);
    assert.match(result.stdout, /Open http:\/\/localhost:4010\/admin and sign in\./);
    const env = await fs.readFile(path.join(dir, ".env"));
    assertPlainText(env, ".env");
    assert.deepEqual(env.toString("utf8").split("\n"), ["# my notes", "FOO=bar", "BACKEND_HOST_PORT=4010", "RAG_VECTOR_STORES=qdrant", "COMPOSE_PROFILES=qdrant",
      "COMPOSE_FILE=docker-compose.yml:docker-compose.no-chroma.yml", "COMPOSE_PATH_SEPARATOR=:", ""]);
    assert.equal(await fs.readFile(path.join(dir, ".env.bak"), "utf8"), before);
    const override = await fs.readFile(path.join(dir, "docker-compose.no-chroma.yml"));
    assertPlainText(override, "docker-compose.no-chroma.yml");
    assert.match(override.toString("utf8"), /^services:\n {2}chroma:\n {4}profiles: \["chroma-off"\]\n$/m);
    // Only what was chosen: the five files of the built-in model, in ./models, and no Ollama.
    for (const file of BUILTIN_FILES) assert.equal(await fs.readFile(path.join(dir, "models", builtin.model, file), "utf8"), "data\n");
    const calls = (await fs.readFile(path.join(dir, "docker-calls"), "utf8")).trim().split("\n");
    assert.ok(calls.includes("compose pull") && calls.includes("compose up -d"), calls.join("\n"));
    assert.equal(calls.some((call) => /ollama|compose run|build/.test(call)), false, calls.join("\n"));
    // A second run changes nothing and downloads nothing again.
    await fs.rm(path.join(dir, "curl-calls"));
    const again = installPs1(dir, ["-Yes", "-NoCa", "-Models", String(builtinNumber)], "", standIns);
    assert.equal(again.status, 0, `${again.stdout}\n${again.stderr}`);
    assert.deepEqual(await fs.readFile(path.join(dir, ".env")), env);
    assert.doesNotMatch(await fs.readFile(path.join(dir, "curl-calls"), "utf8"), /resolve\/main/);
  });

  it("takes one untrusted certificate as TLS inspection: exports this computer's certificates to ca-bundle.pem and turns it on", async () => {
    const dir = await makeFolder();
    const standIns = await makeStandIns(dir, ["tls SELF_SIGNED_CERT_IN_CHAIN huggingface.co", "ok"]);
    const result = installPs1(dir, ["-Yes", "-Stores", "chroma", "-Models", "none"], "", standIns);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const exported = fsSync.existsSync(path.join(dir, "ca-bundle.pem"));
    if (!exported) {
      // A computer whose certificate stores PowerShell cannot read: the installer says what to do instead.
      assert.match(result.stderr, /no CA bundle was found on this computer/);
      return;
    }
    assert.match(result.stdout, /TLS inspection found: a container does not trust the certificate of huggingface\.co \(SELF_SIGNED_CERT_IN_CHAIN\)\./);
    assert.match(result.stdout, /Containers trust it now \(docker-compose\.ca\.yml is on\)\./);
    const bundle = await fs.readFile(path.join(dir, "ca-bundle.pem"));
    assertPlainText(bundle, "ca-bundle.pem");
    const lines = bundle.toString("utf8").trimEnd().split("\n");
    assert.equal(lines[0], "-----BEGIN CERTIFICATE-----");
    assert.equal(lines[lines.length - 1], "-----END CERTIFICATE-----");
    assert.ok(lines.every((line) => line.length <= 64 && /^(-----(BEGIN|END) CERTIFICATE-----|[A-Za-z0-9+/=]+)$/.test(line)), "PEM, 64-character lines");
    const env = (await fs.readFile(path.join(dir, ".env"), "utf8")).split("\n");
    assert.ok(env.includes("EXTRA_CA_CERTS=./ca-bundle.pem"), env.join("\n"));
    assert.ok(env.includes("COMPOSE_FILE=docker-compose.yml:docker-compose.ca.yml"), env.join("\n"));
    const calls = (await fs.readFile(path.join(dir, "docker-calls"), "utf8")).trim().split("\n");
    assert.equal(calls.filter((call) => call.startsWith("compose run --rm --no-deps -T --entrypoint node backend -e ")).length, 2);
  });
});
