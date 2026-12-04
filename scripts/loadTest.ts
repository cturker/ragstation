/**
 * Load test and measurement for the concurrency work (`npm run test:load`).
 *
 * A pure HTTP client of the RAGStation API: it starts its own isolated backend (port 3030), Chroma (port 8030)
 * and a fake OpenAI-compatible embedding and chat service (port 3031), drives the scenarios below through the public and
 * admin API only, samples `GET /v1/admin/runtime`, free memory and `docker stats`, and writes a report to
 * `.local/load/<timestamp>/`. It never touches the user's own stack (3010 / 8000 / data/).
 *
 * Usage: npm run test:load -- [--scenario 1,3] [--quick] [--strict] [--think-ms 3000] [--env-dir DIR] [--model-cache DIR]
 *   --env-dir      working directory of the test backend (default: ../rs-admin-e2e next to the repo; deleted at the end)
 *   --model-cache  built-in model cache to reuse, so nothing is downloaded (default: <repo>/models)
 *   0 baseline (readers + /health, nothing indexing)      3 three reindexes + delete + create at once
 *   1 builtin embedding, big reindex under read load      4 20 clients on one collection, 2 tenants, reindex + file delete
 *   2 same with an external embedding service             5 a 300+ page PDF being indexed
 *     (maxParallelRequests 1, then raised to 2 live)      6 half of the clients abort their requests
 *   7 concurrent queries on a fake chat service (maxParallelRequests 2): generation queue, queue timeout
 * Exit code is 0 (this is a measurement) unless `--strict` is given and a criterion fails.
 */
import { spawn, execFile, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { hashPassword } from "../src/admin/passwordHash.js";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";

// ---------------------------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------------------------

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Working directory of the test backend (registry, uploads, logs); created at setup and deleted at teardown. */
let ENV_DIR = path.resolve(REPO_ROOT, "..", "rs-admin-e2e");
const BACKEND_PORT = 3030;
const CHROMA_PORT = 8030;
const FAKE_PORT = 3031;
const CHROMA_CONTAINER = "rs-admin-e2e-chroma";
const CHROMA_IMAGE = "chromadb/chroma:1.5.9";
const BASE = `http://localhost:${BACKEND_PORT}`;
/** The built-in model cache to reuse (no download when the model is already there). */
let MODEL_CACHE_DIR = path.join(REPO_ROOT, "models");

/** Provisional acceptance criteria (from the plan); the numbers are fixed together with the user after the first run. */
export const THRESHOLDS = {
  /** `/health` p95 while a big job runs, ms: the main thread is not blocked. */
  healthP95Ms: 100,
  /** Retrieve on a collection that is NOT being indexed: p95 and max, ms. */
  otherRetrieveP95Ms: 1500,
  otherRetrieveMaxMs: 3000,
  /** Unexpected error rate (intentional 409/403/aborts are excluded). */
  errorRate: 0,
  /** A small job must finish before the big one ends, and not take more than this many times its solo duration. */
  smallJobMaxSlowdown: 10,
  /** Aborted requests that still reached the (fake) embedding service. */
  abortedReachingModel: 0,
};

const CHARS_PER_CHUNK = 358; // calibrated for chunkSize 500 / overlap 50 on the synthetic corpus
const CHUNK_SIZE = 500;
const CHUNK_OVERLAP = 50;

interface Sizes {
  bigChunks: number;
  readerChunks: number;
  smallChunks: number;
  hotChunks: number;
  bgChunks: number;
  pdfPages: number;
  readerClients: number;
  jobCapMs: number;
  baselineMs: number;
}
const FULL: Sizes = { bigChunks: 1100, readerChunks: 100, smallChunks: 40, hotChunks: 300, bgChunks: 400, pdfPages: 360, readerClients: 10, jobCapMs: 14 * 60_000, baselineMs: 20_000 };
const QUICK: Sizes = { bigChunks: 250, readerChunks: 40, smallChunks: 20, hotChunks: 100, bgChunks: 120, pdfPages: 60, readerClients: 4, jobCapMs: 4 * 60_000, baselineMs: 8_000 };

// ---------------------------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------------------------

interface Cli {
  scenarios: number[];
  quick: boolean;
  strict: boolean;
  thinkMs: number;
  envDir: string;
  modelCache: string;
}

function parseCli(argv: string[]): Cli {
  const cli: Cli = { scenarios: [0, 1, 2, 3, 4, 5, 6, 7], quick: false, strict: false, thinkMs: 3000, envDir: ENV_DIR, modelCache: MODEL_CACHE_DIR };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--quick") cli.quick = true;
    else if (arg === "--strict") cli.strict = true;
    else if (arg === "--scenario") cli.scenarios = (argv[++i] ?? "").split(",").map((v) => Number(v.trim())).filter((v) => Number.isInteger(v) && v >= 0 && v <= 7);
    else if (arg === "--think-ms") cli.thinkMs = Number(argv[++i]);
    else if (arg === "--env-dir") cli.envDir = path.resolve(argv[++i] ?? "");
    else if (arg === "--model-cache") cli.modelCache = path.resolve(argv[++i] ?? "");
    else if (arg === "--help" || arg === "-h") {
      console.log("npm run test:load -- [--scenario 0,1,2,3,4,5,6,7] [--quick] [--strict] [--think-ms 3000] [--env-dir DIR] [--model-cache DIR]");
      process.exit(0);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (cli.scenarios.length === 0) throw new Error("No valid scenario selected (0-7).");
  // The environment directory is deleted at setup and teardown: never the repository, one of its parents or a root.
  const envDir = path.resolve(cli.envDir);
  const repo = path.resolve(REPO_ROOT);
  const inside = (child: string, parent: string) => {
    const relative = path.relative(parent, child);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  };
  if (inside(repo, envDir) || inside(envDir, repo) || path.parse(envDir).root === envDir) {
    throw new Error(`--env-dir ${envDir} must be a separate directory outside the repository (it is deleted afterwards).`);
  }
  return cli;
}

// ---------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------

const RUN_T0 = performance.now();
const nowMs = () => performance.now() - RUN_T0;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const log = (message: string) => console.log(`[${(nowMs() / 1000).toFixed(1).padStart(7)}s] ${message}`);
const round = (value: number, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

interface Dist { n: number; p50: number; p95: number; max: number }
function dist(values: number[]): Dist {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  return { n: sorted.length, p50: round(percentile(sorted, 50)), p95: round(percentile(sorted, 95)), max: round(sorted.length ? sorted[sorted.length - 1] : NaN) };
}
const fmt = (value: number | null | undefined, suffix = "") => (value === null || value === undefined || Number.isNaN(value) ? "-" : `${value}${suffix}`);

function seededRandom(seed: string) {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Synthetic corpus (deterministic) and a minimal PDF writer
// ---------------------------------------------------------------------------------------------------------------

const TOPICS: Array<{ name: string; nouns: string[] }> = [
  { name: "irrigation", nouns: ["canal", "sluice", "reservoir", "pump station", "drip line", "furrow", "water table", "aquifer", "valve", "levee"] },
  { name: "aviation", nouns: ["runway", "turbine", "flap", "transponder", "hangar", "fuselage", "airspeed", "altimeter", "rudder", "cockpit"] },
  { name: "cardiology", nouns: ["ventricle", "stent", "arrhythmia", "pacemaker", "aorta", "plaque", "valve leaflet", "heart rate", "catheter", "troponin"] },
  { name: "logistics", nouns: ["pallet", "container", "depot", "freight corridor", "manifest", "forklift", "dock door", "route plan", "carrier", "bonded warehouse"] },
  { name: "astronomy", nouns: ["nebula", "pulsar", "redshift", "exoplanet", "spectrograph", "supernova", "quasar", "orbit", "light curve", "telescope"] },
  { name: "viticulture", nouns: ["vineyard", "rootstock", "tannin", "harvest", "terroir", "trellis", "must", "fermentation tank", "cluster", "pruning"] },
  { name: "cybersecurity", nouns: ["firewall", "exploit", "credential", "patch cycle", "intrusion alert", "sandbox", "certificate", "audit trail", "botnet", "payload"] },
  { name: "metallurgy", nouns: ["alloy", "furnace", "ingot", "annealing", "tensile test", "slag", "billet", "quench bath", "crucible", "grain boundary"] },
  { name: "linguistics", nouns: ["morpheme", "phoneme", "dialect", "syntax tree", "corpus", "inflection", "loanword", "etymology", "prosody", "lexicon"] },
  { name: "oceanography", nouns: ["current", "trench", "plankton bloom", "salinity probe", "tide gauge", "reef", "thermocline", "sediment core", "buoy", "upwelling"] },
];
const TEMPLATES = [
  (n: string[], x: number, t: string) => `The ${n[0]} described in report ${t}-${x} was inspected after the ${n[1]} showed a deviation of ${x % 97} percent.`,
  (n: string[], x: number, t: string) => `According to section ${x % 40 + 1} of the ${t} handbook, every ${n[0]} must be checked together with the ${n[1]} before the ${n[2]} is released.`,
  (n: string[], x: number, t: string) => `In ${1950 + (x % 70)}, a team working on ${t} replaced the old ${n[0]} with a ${n[1]} and recorded ${x % 300 + 12} observations.`,
  (n: string[], x: number) => `A common mistake is to treat the ${n[0]} and the ${n[1]} as interchangeable; the difference matters for the ${n[2]} in about ${x % 60 + 5} cases out of a hundred.`,
  (n: string[], x: number, t: string) => `Procedure ${t.slice(0, 3).toUpperCase()}-${x} requires a ${n[0]}, a calibrated ${n[1]} and a written note about the ${n[2]}.`,
  (n: string[], x: number) => `When the ${n[0]} is idle for more than ${x % 48 + 2} hours, the operator moves the ${n[1]} to the secondary ${n[2]}.`,
  (n: string[], x: number, t: string) => `Field notes ${x} on ${t}: the ${n[0]} was stable, the ${n[1]} drifted slowly, and the ${n[2]} needed no attention.`,
  (n: string[], x: number) => `The budget line for the ${n[0]} was raised by ${x % 35 + 3} percent because the ${n[1]} had to be rebuilt.`,
];

interface Corpus { files: Array<{ name: string; content: string }>; questions: string[]; chars: number }

function makeCorpus(seedName: string, chunks: number, fileBytes = 20_000): Corpus {
  const rnd = seededRandom(seedName);
  const targetChars = chunks * CHARS_PER_CHUNK;
  const files: Corpus["files"] = [];
  const questions: string[] = [];
  let chars = 0;
  let fileIndex = 0;
  while (chars < targetChars) {
    const primary = TOPICS[Math.floor(rnd() * TOPICS.length)];
    const secondary = TOPICS[Math.floor(rnd() * TOPICS.length)];
    let content = `# ${primary.name} notes ${fileIndex + 1}\n\n`;
    while (content.length < fileBytes && chars + content.length < targetChars) {
      const sentences: string[] = [];
      const count = 4 + Math.floor(rnd() * 4);
      for (let i = 0; i < count; i++) {
        const topic = rnd() < 0.8 ? primary : secondary;
        const nouns = [0, 0, 0].map(() => topic.nouns[Math.floor(rnd() * topic.nouns.length)]);
        const x = Math.floor(rnd() * 9000) + 100;
        const sentence = TEMPLATES[Math.floor(rnd() * TEMPLATES.length)](nouns, x, topic.name);
        sentences.push(sentence);
        if (questions.length < 40 && rnd() < 0.02) questions.push(sentence.split(" ").slice(0, 9).join(" ").replace(/[.,]$/, "") + "?");
      }
      content += sentences.join(" ") + "\n\n";
    }
    files.push({ name: `${seedName.replace(/[^a-z0-9]+/gi, "-")}-${String(++fileIndex).padStart(3, "0")}.md`, content });
    chars += content.length;
  }
  if (questions.length === 0) questions.push("What is said about the inspection procedure?");
  return { files, questions, chars };
}

/** A valid, minimal multi-page PDF (Helvetica, one text block per page). No dependencies. */
function makePdf(pages: string[][]): Buffer {
  const objects: string[] = [];
  const pageIds: number[] = [];
  // 1 catalog, 2 pages tree, 3 font; then (page, content) pairs.
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push("");
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  for (const lines of pages) {
    const pageId = objects.length + 1;
    const contentId = pageId + 1;
    pageIds.push(pageId);
    const escape = (text: string) => text.replace(/[\\()]/g, (c) => `\\${c}`);
    const body = `BT /F1 10 Tf 40 760 Td 12 TL ${lines.map((line) => `(${escape(line)}) Tj T*`).join(" ")} ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`);
    objects.push(`<< /Length ${body.length} >>\nstream\n${body}\nendstream`);
  }
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefAt = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

function makePdfCorpus(pageCount: number): { pdf: Buffer; questions: string[]; chars: number } {
  const text = makeCorpus(`pdf-${pageCount}`, pageCount * 3, 100_000);
  const flat = text.files.map((f) => f.content.replace(/[#]/g, "")).join(" ").replace(/\s+/g, " ").split(" ");
  const pages: string[][] = [];
  let cursor = 0;
  for (let p = 0; p < pageCount; p++) {
    const lines: string[] = [`Page ${p + 1}`];
    let line = "";
    let used = 0;
    while (used < 1200 && cursor < flat.length) {
      const word = flat[cursor++];
      if ((line + " " + word).length > 92) { lines.push(line.trim()); line = ""; }
      line += " " + word;
      used += word.length + 1;
    }
    if (line.trim()) lines.push(line.trim());
    pages.push(lines);
  }
  return { pdf: makePdf(pages), questions: text.questions, chars: pageCount * 1200 };
}

// ---------------------------------------------------------------------------------------------------------------
// Records and statistics
// ---------------------------------------------------------------------------------------------------------------

interface Timings { queueMs?: number; embeddingMs?: number; searchMs?: number; totalMs?: number; [key: string]: number | undefined }

interface Rec {
  scenario: number;
  kind: "retrieve" | "query" | "health" | "runtime" | "admin" | "probe";
  /** What was hit: a collection role such as "readerA", or an endpoint name. */
  label: string;
  startMs: number;
  ms: number;
  status: number;
  code?: string;
  /** The status the test provoked on purpose (409 while a job runs, 403 across tenants); then not an error. */
  expectedStatus?: number;
  /** The client cut this request short on purpose. */
  aborted?: boolean;
  /** The client is one of those that abort some of its requests; excluded from latency statistics. */
  abortMode?: boolean;
  timings?: Timings;
  stages?: string[];
  waitingFor?: string[];
  tenant?: string;
  mode?: "json" | "stream";
}

const records: Rec[] = [];

const isOk = (r: Rec) => (r.status === 200 || (r.status === 422 && r.code === "NO_RELEVANT_CONTEXT")) && !r.aborted;
const isError = (r: Rec) => !r.aborted && (r.expectedStatus !== undefined ? r.status !== r.expectedStatus : !isOk(r));

interface Window { from: number; to: number }
const inWindow = (r: Rec, w: Window) => r.startMs >= w.from && r.startMs <= w.to;

interface LatencyStats { n: number; p50: number; p95: number; max: number; errors: number; errorRate: number; aborted: number; statuses: Record<string, number> }

function latencyStats(recs: Rec[]): LatencyStats {
  const forLatency = recs.filter((r) => isOk(r) && !r.abortMode);
  const statuses: Record<string, number> = {};
  for (const r of recs) { const key = r.aborted ? "aborted" : String(r.status); statuses[key] = (statuses[key] ?? 0) + 1; }
  const errors = recs.filter(isError).length;
  const d = dist(forLatency.map((r) => r.ms));
  return { n: recs.length, p50: d.p50, p95: d.p95, max: d.max, errors, errorRate: recs.length ? round(errors / recs.length, 4) : 0, aborted: recs.filter((r) => r.aborted).length, statuses };
}

// ---------------------------------------------------------------------------------------------------------------
// HTTP client
// ---------------------------------------------------------------------------------------------------------------

interface ApiResult { status: number; ms: number; body: any; headers: Headers; error?: string }

/** The admin user of each tenant (created in the registry before the backend starts) and its session cookie. */
const ADMIN_PASSWORD = "load-test-password-not-real";
const TENANT_USERS: Record<string, string> = { default: "loadtest", "tenant-2": "loadtest-t2" };
const sessionCookies = new Map<string, string>();

/** Signs in as each tenant's admin (sign-in is always on). */
async function signInTenants(): Promise<void> {
  for (const [tenant, username] of Object.entries(TENANT_USERS)) {
    const res = await fetch(`${BASE}/v1/admin/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: ADMIN_PASSWORD }),
    });
    if (!res.ok) throw new Error(`sign-in as ${username} failed: ${res.status} ${await res.text()}`);
    sessionCookies.set(tenant, (res.headers.get("set-cookie") ?? "").split(";")[0]);
  }
}

/**
 * Admin requests carry the tenant's session cookie and, when they change something, a fresh action token (fetched
 * before the timed request). /v1/rag requests name the tenant with x-tenant-id (the key requirement is off here).
 */
async function api(method: string, urlPath: string, opts: { body?: unknown; form?: FormData; tenant?: string; user?: string; signal?: AbortSignal; headers?: Record<string, string> } = {}): Promise<ApiResult> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (urlPath.startsWith("/v1/admin/")) {
    const cookie = sessionCookies.get(opts.tenant ?? "default");
    if (cookie) headers.cookie = cookie;
    if (cookie && method !== "GET" && !urlPath.startsWith("/v1/admin/auth/")) {
      const token = await fetch(`${BASE}/v1/admin/auth/action-token`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ method, path: urlPath.split("?")[0] }),
      }).then((res) => res.json() as Promise<{ actionToken?: string }>).catch(() => ({ actionToken: undefined }));
      if (token.actionToken) headers["x-admin-action-token"] = token.actionToken;
    }
  } else {
    if (opts.tenant) headers["x-tenant-id"] = opts.tenant;
    if (opts.user) headers["x-user-id"] = opts.user;
  }
  let body: string | FormData | undefined;
  if (opts.form) body = opts.form;
  else if (opts.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(opts.body); }
  const started = performance.now();
  try {
    const res = await fetch(`${BASE}${urlPath}`, { method, headers, body, signal: opts.signal });
    const text = await res.text();
    const ms = performance.now() - started;
    let parsed: any = null;
    if (text) { try { parsed = JSON.parse(text); } catch { parsed = text; } }
    return { status: res.status, ms, body: parsed, headers: res.headers };
  } catch (error) {
    return { status: 0, ms: performance.now() - started, body: null, headers: new Headers(), error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

function parseSse(text: string): Array<{ event: string; data: any }> {
  const events: Array<{ event: string; data: any }> = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    let event = "message";
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length) { try { events.push({ event, data: JSON.parse(dataLines.join("\n")) }); } catch { /* partial block */ } }
  }
  return events;
}

// ---------------------------------------------------------------------------------------------------------------
// Fake OpenAI-compatible embedding service (records what reaches it)
// ---------------------------------------------------------------------------------------------------------------

interface FakeCall { atMs: number; endMs?: number; inputs: number; closedEarly: boolean; finished: boolean }

/** Most calls in flight at the same time (calls that never ended count until now). */
function peakConcurrency(calls: Array<{ atMs: number; endMs?: number }>): number {
  const edges: Array<[number, number]> = [];
  // A call that never ended counts until the end (a large finite time, so the sort never compares Infinity - Infinity).
  for (const c of calls) { edges.push([c.atMs, 1]); edges.push([c.endMs ?? Number.MAX_SAFE_INTEGER, -1]); }
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let current = 0;
  let peak = 0;
  for (const [, delta] of edges) { current += delta; peak = Math.max(peak, current); }
  return peak;
}

class FakeEmbeddingService {
  baseDelayMs = 300;
  perInputMs = 5;
  calls: FakeCall[] = [];
  /** Chat completions: the fake LLM answers after this delay. */
  chatDelayMs = 1000;
  chatCalls: FakeCall[] = [];
  private server: http.Server | null = null;

  static readonly DIMS = 96;

  private vector(text: string): number[] {
    const v = new Array<number>(FakeEmbeddingService.DIMS).fill(0);
    for (const word of text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
      let h = 2166136261;
      for (let i = 0; i < word.length; i++) { h ^= word.charCodeAt(i); h = Math.imul(h, 16777619); }
      v[(h >>> 0) % v.length] += ((h >>> 8) & 1) ? 1 : -1;
    }
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
    return v.map((x) => x / norm);
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ object: "list", data: [{ id: "fake-embed", object: "model" }, { id: "fake-chat", object: "model" }] }));
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/embeddings")) {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          let payload: any = {};
          try { payload = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* ignore */ }
          const inputs: string[] = Array.isArray(payload.input) ? payload.input : [String(payload.input ?? "")];
          const call: FakeCall = { atMs: nowMs(), inputs: inputs.length, closedEarly: false, finished: false };
          this.calls.push(call);
          const timer = setTimeout(() => {
            const base64 = payload.encoding_format === "base64";
            const data = inputs.map((text, index) => {
              const vector = this.vector(text);
              return { object: "embedding", index, embedding: base64 ? Buffer.from(new Float32Array(vector).buffer).toString("base64") : vector };
            });
            call.finished = true;
            call.endMs = nowMs();
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ object: "list", data, model: payload.model ?? "fake-embed", usage: { prompt_tokens: 0, total_tokens: 0 } }));
          }, this.baseDelayMs + this.perInputMs * inputs.length);
          res.on("close", () => { if (!call.finished) { call.closedEarly = true; call.endMs = nowMs(); clearTimeout(timer); } });
        });
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        req.resume();
        req.on("end", () => {
          const call: FakeCall = { atMs: nowMs(), inputs: 1, closedEarly: false, finished: false };
          this.chatCalls.push(call);
          const timer = setTimeout(() => {
            call.finished = true;
            call.endMs = nowMs();
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({
              id: `chatcmpl-${this.chatCalls.length}`, object: "chat.completion", created: Math.floor(Date.now() / 1000), model: "fake-chat",
              choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "The documents describe this topic; this answer comes from the fake LLM." } }],
              usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
            }));
          }, this.chatDelayMs);
          res.on("close", () => { if (!call.finished) { call.closedEarly = true; call.endMs = nowMs(); clearTimeout(timer); } });
        });
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((resolve, reject) => { this.server!.once("error", reject); this.server!.listen(FAKE_PORT, "127.0.0.1", resolve); });
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => { if (!this.server) return resolve(); this.server.closeAllConnections?.(); this.server.close(() => resolve()); });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Environment: Chroma container, backend process, teardown
// ---------------------------------------------------------------------------------------------------------------

function run(cmd: string, args: string[], opts: { ignoreError?: boolean } = {}): string {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  } catch (error) {
    if (opts.ignoreError) return "";
    throw error;
  }
}

let backend: ChildProcess | null = null;
const fake = new FakeEmbeddingService();

class BackendExitedError extends Error {}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, what: string, intervalMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      if (error instanceof BackendExitedError) throw error;
      // not up yet: retry
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** True when something already accepts connections on this port (another backend, Chroma or service). */
function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (inUse: boolean) => { socket.destroy(); resolve(inUse); };
    socket.setTimeout(1000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** The test only ever talks to servers it started itself: refuse to run when its ports are taken. */
async function assertPortsFree(): Promise<void> {
  const ports = [BACKEND_PORT, FAKE_PORT, CHROMA_PORT];
  const taken: number[] = [];
  for (const port of ports) if (await portInUse(port)) taken.push(port);
  if (taken.length > 0) {
    throw new Error(`Port(s) ${taken.join(", ")} already in use. The load test starts its own backend (${BACKEND_PORT}), `
      + `fake embedding service (${FAKE_PORT}) and Chroma (${CHROMA_PORT}); stop whatever uses them first.`);
  }
}

/** The environment the test backend starts with: none of this shell's RAG_* settings leak into it. */
function cleanBackendEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("RAG_")));
}

let backendExit: number | null | undefined;

async function setupEnvironment(): Promise<void> {
  log("setup: preparing the isolated environment");
  await assertPortsFree();
  fs.rmSync(ENV_DIR, { recursive: true, force: true });
  fs.mkdirSync(ENV_DIR, { recursive: true });
  // Users and settings live in the registry: an admin per tenant, and the settings an admin would set in the panel.
  const seed = createSqliteCollectionRegistry({ dbPath: path.join(ENV_DIR, "registry.sqlite") });
  const passwordHash = await hashPassword(ADMIN_PASSWORD);
  for (const [tenantId, username] of Object.entries(TENANT_USERS)) {
    await seed.createAdminUser({ username, passwordHash, role: "admin", tenantId, createdBy: "load-test" });
  }
  await seed.saveServerSettings([
    { key: "chunkSize", value: CHUNK_SIZE },
    { key: "chunkOverlap", value: CHUNK_OVERLAP },
    { key: "retiredIndexRetentionMinutes", value: 5 },
    { key: "rateLimitPerMinute", value: 0 },
    // The load test names tenants with x-tenant-id on /v1/rag.
    { key: "requireAccessKey", value: false },
  ], "load-test");
  seed.close?.();

  run("docker", ["rm", "-f", CHROMA_CONTAINER], { ignoreError: true });
  run("docker", ["run", "-d", "--name", CHROMA_CONTAINER, "-p", `${CHROMA_PORT}:8000`, CHROMA_IMAGE]);
  await waitFor(async () => (await fetch(`http://localhost:${CHROMA_PORT}/api/v2/heartbeat`)).ok, 60_000, "Chroma");
  log("setup: Chroma is up");

  await fake.start();

  const logFd = fs.openSync(path.join(ENV_DIR, "server.log"), "a");
  const tsxLoader = import.meta.resolve("tsx");
  backend = spawn(process.execPath, ["--import", tsxLoader, path.join(REPO_ROOT, "src", "server.ts")], {
    cwd: ENV_DIR,
    env: {
      ...cleanBackendEnv(),
      RAG_PORT: String(BACKEND_PORT),
      RAG_REGISTRY_PATH: "./registry.sqlite",
      RAG_CHROMA_URL: `http://localhost:${CHROMA_PORT}`,
      RAG_EMBEDDING_CACHE_DIR: MODEL_CACHE_DIR,
      RAG_SAMPLE_COLLECTION: "false",
    },
    stdio: ["ignore", logFd, logFd],
    windowsHide: true,
  });
  backendExit = undefined;
  backend.on("exit", (code) => {
    backendExit = code;
    if (!tearingDown) log(`!! backend exited unexpectedly (code ${code})`);
  });
  await waitFor(async () => {
    // Our own child must be the one answering: if it died (port taken, crash), stop instead of measuring another server.
    if (backendExit !== undefined) throw new BackendExitedError(`The test backend exited during startup (code ${backendExit}); see ${path.join(ENV_DIR, "server.log")}.`);
    return (await fetch(`${BASE}/health`)).ok;
  }, 90_000, "the backend /health");
  await signInTenants();
  log("setup: backend is up");
}

let tearingDown = false;

async function teardown(reportDir: string | null): Promise<void> {
  tearingDown = true;
  log("teardown");
  try { await fake.stop(); } catch { /* ignore */ }
  if (backend?.pid) {
    try {
      if (process.platform === "win32") run("taskkill", ["/PID", String(backend.pid), "/T", "/F"], { ignoreError: true });
      else backend.kill("SIGKILL");
    } catch { /* ignore */ }
  }
  await sleep(500);
  if (reportDir) {
    try { fs.copyFileSync(path.join(ENV_DIR, "server.log"), path.join(reportDir, "server.log")); } catch { /* ignore */ }
  }
  run("docker", ["rm", "-f", CHROMA_CONTAINER], { ignoreError: true });
  for (let attempt = 0; attempt < 5; attempt++) {
    try { fs.rmSync(ENV_DIR, { recursive: true, force: true }); break; } catch { await sleep(1000); }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Resource sampling
// ---------------------------------------------------------------------------------------------------------------

interface Sample {
  t: number;
  runtimeMs: number | null;
  cpuPercent: number | null;
  rssMb: number | null;
  heapMb: number | null;
  lagP50: number | null;
  lagP99: number | null;
  lagMax: number | null;
  cores: number | null;
  queuedQuery: number;
  queuedDocument: number;
  embeddingInUse: number | null;
  embeddingWaiting: number | null;
  jobsRunning: number | null;
  freeMemMb: number;
  sysCpuPercent: number | null;
}
interface ChromaSample { t: number; cpuPercent: number; memMb: number }

const samples: Sample[] = [];
const chromaSamples: ChromaSample[] = [];

function cpuTimes() {
  let idle = 0, total = 0;
  for (const cpu of os.cpus()) { for (const v of Object.values(cpu.times)) total += v; idle += cpu.times.idle; }
  return { idle, total };
}

function startSampler(): { stop: () => Promise<void> } {
  let stopped = false;
  let last = cpuTimes();
  const loop = (async () => {
    while (!stopped) {
      const t = nowMs();
      const res = await api("GET", "/v1/admin/runtime");
      const now = cpuTimes();
      const sysCpu = now.total > last.total ? (1 - (now.idle - last.idle) / (now.total - last.total)) * 100 : null;
      last = now;
      const rt = res.status === 200 ? res.body : null;
      const queues: any[] = rt?.embeddingQueues ?? [];
      // Searches in flight and waiting, summed over the embedding queues (there is no embedding semaphore).
      const searchInFlight = queues.reduce((s: number, q: any) => s + (q.inFlight?.query ?? (q.busyWith === "query" ? 1 : 0)), 0);
      const searchWaiting = queues.reduce((s: number, q: any) => s + (q.queued?.query ?? 0), 0);
      samples.push({
        t,
        runtimeMs: res.status === 200 ? round(res.ms) : null,
        cpuPercent: rt?.process?.cpuPercent ?? null,
        rssMb: rt?.process?.rssMb ?? null,
        heapMb: rt?.process?.heapUsedMb ?? null,
        lagP50: rt?.process?.eventLoopLagMs?.p50 ?? null,
        lagP99: rt?.process?.eventLoopLagMs?.p99 ?? null,
        lagMax: rt?.process?.eventLoopLagMs?.max ?? null,
        cores: rt?.process?.cores ?? null,
        queuedQuery: queues.reduce((s, q) => s + (q.queued?.query ?? 0), 0),
        queuedDocument: queues.reduce((s, q) => s + (q.queued?.document ?? 0), 0),
        embeddingInUse: rt ? searchInFlight : null,
        embeddingWaiting: rt ? searchWaiting : null,
        jobsRunning: rt?.indexJobs?.running ?? null,
        freeMemMb: round(os.freemem() / 1048576, 0),
        sysCpuPercent: sysCpu === null ? null : round(sysCpu),
      });
      const wait = 1000 - (nowMs() - t);
      if (wait > 0) await sleep(wait);
    }
  })();
  const dockerLoop = (async () => {
    while (!stopped) {
      const t = nowMs();
      await new Promise<void>((resolve) => {
        execFile("docker", ["stats", "--no-stream", "--format", "{{json .}}", CHROMA_CONTAINER], { windowsHide: true, timeout: 15_000 }, (error, stdout) => {
          if (!error) {
            try {
              const row = JSON.parse(stdout.trim().split("\n")[0]);
              const cpu = parseFloat(String(row.CPUPerc).replace("%", ""));
              const mem = String(row.MemUsage).split("/")[0].trim();
              const value = parseFloat(mem);
              const memMb = /GiB/i.test(mem) ? value * 1024 : /KiB|kB/i.test(mem) ? value / 1024 : value;
              if (Number.isFinite(cpu) && Number.isFinite(memMb)) chromaSamples.push({ t, cpuPercent: cpu, memMb: round(memMb) });
            } catch { /* ignore */ }
          }
          resolve();
        });
      });
      await sleep(500);
    }
  })();
  return { stop: async () => { stopped = true; await Promise.all([loop, dockerLoop]); } };
}

// ---------------------------------------------------------------------------------------------------------------
// Scenario context, collections, jobs
// ---------------------------------------------------------------------------------------------------------------

interface Coll { id: string; label: string; tenant: string; questions: string[]; chunks: number; soloIndexMs?: number }
interface JobRec {
  label: string;
  collectionId: string;
  jobId: string;
  startMs: number;
  endMs: number | null;
  durationMs: number | null;
  status: string;
  chunkCount: number | null;
  error?: string;
  progress: Array<{ tMs: number; percent: number | null; message: string | null }>;
}
interface Check { id: string; label: string; pass: boolean | null; detail: string }

interface Ctx {
  id: number;
  name: string;
  sizes: Sizes;
  cli: Cli;
  startMs: number;
  endMs: number;
  window: Window;
  jobs: JobRec[];
  checks: Check[];
  notes: string[];
  extra: Record<string, unknown>;
  disposable: Coll[];
}

const SCENARIO_NAMES: Record<number, string> = {
  0: "Baseline: readers and /health, nothing indexing",
  1: "Built-in embedding: big reindex under read load",
  2: "External embedding service (fake, 300 ms + 5 ms/input): big reindex under read load, maxParallelRequests 1 then 2",
  3: "Three reindexes, one delete and one create at the same time",
  4: "20 clients on one collection, 2 tenants, reindex and file delete on the same collection",
  5: "Large PDF being indexed under read load",
  6: "Half of the clients abort their requests",
  7: "Concurrent queries on a fake chat service (maxParallelRequests 2): generation queue and queue timeout",
};

function newCtx(id: number, sizes: Sizes, cli: Cli): Ctx {
  const t = nowMs();
  return { id, name: SCENARIO_NAMES[id], sizes, cli, startMs: t, endMs: t, window: { from: t, to: t }, jobs: [], checks: [], notes: [], extra: {}, disposable: [] };
}

function record(ctx: Ctx, rec: Omit<Rec, "scenario">) { records.push({ scenario: ctx.id, ...rec }); }

async function mustApi(method: string, urlPath: string, opts: Parameters<typeof api>[2], expected: number[], what: string): Promise<ApiResult> {
  const res = await api(method, urlPath, opts);
  if (!expected.includes(res.status)) throw new Error(`${what} failed: HTTP ${res.status} ${res.error ?? JSON.stringify(res.body)?.slice(0, 400)}`);
  return res;
}

interface CollOpts { name: string; tenant?: string; chunks: number; provider?: "builtin" | "openai-compatible"; serviceId?: string; model?: string }

async function createCollection(ctx: Ctx | null, opts: CollOpts): Promise<Coll> {
  const tenant = opts.tenant ?? "default";
  const body: Record<string, unknown> = { displayName: opts.name, chunkSize: CHUNK_SIZE, chunkOverlap: CHUNK_OVERLAP };
  if (opts.provider) {
    body.embeddingProvider = opts.provider;
    if (opts.serviceId) body.embeddingServiceId = opts.serviceId;
    if (opts.model) body.embeddingModel = opts.model;
  }
  const created = await mustApi("POST", "/v1/admin/collections", { body, tenant }, [201], `create ${opts.name}`);
  const id: string = created.body.collection.id;
  const corpus = makeCorpus(opts.name, opts.chunks);
  for (let i = 0; i < corpus.files.length; i += 10) {
    const form = new FormData();
    for (const file of corpus.files.slice(i, i + 10)) form.append("files", new Blob([file.content], { type: "text/markdown" }), file.name);
    await mustApi("POST", `/v1/admin/collections/${id}/files`, { form, tenant }, [201], `upload to ${opts.name}`);
  }
  const coll: Coll = { id, label: opts.name, tenant, questions: corpus.questions, chunks: opts.chunks };
  ctx?.disposable.push(coll);
  return coll;
}

async function uploadPdf(coll: Coll, name: string, pdf: Buffer): Promise<void> {
  const form = new FormData();
  form.append("files", new Blob([new Uint8Array(pdf)], { type: "application/pdf" }), name);
  await mustApi("POST", `/v1/admin/collections/${coll.id}/files`, { form, tenant: coll.tenant }, [201], `upload PDF to ${coll.label}`);
}

/** Starts a reindex and returns a record plus a promise that resolves when the job reached a final state. */
async function startReindex(ctx: Ctx, coll: Coll, label = coll.label, mode?: "auto" | "full"): Promise<{ job: JobRec; done: Promise<JobRec> }> {
  const res = await mustApi("POST", `/v1/admin/collections/${coll.id}/reindex`, { tenant: coll.tenant, body: mode ? { mode } : undefined }, [202], `reindex ${coll.label}`);
  const job: JobRec = { label, collectionId: coll.id, jobId: res.body.job.id, startMs: nowMs(), endMs: null, durationMs: null, status: "queued", chunkCount: null, progress: [] };
  ctx.jobs.push(job);
  const done = (async () => {
    for (;;) {
      const poll = await api("GET", `/v1/admin/jobs/${job.jobId}`, { tenant: coll.tenant });
      record(ctx, { kind: "admin", label: "job-poll", startMs: nowMs(), ms: poll.ms, status: poll.status });
      const body = poll.body?.job ?? poll.body;
      if (poll.status === 200 && body) {
        job.status = body.status;
        const percent = body.progress?.percent ?? null;
        const message = body.progress?.message ?? null;
        const lastProgress = job.progress[job.progress.length - 1];
        if (!lastProgress || lastProgress.percent !== percent) job.progress.push({ tMs: round(nowMs()), percent, message });
        if (["succeeded", "failed", "cancelled"].includes(body.status)) {
          job.endMs = nowMs();
          job.durationMs = job.endMs - job.startMs;
          job.chunkCount = body.chunkCount ?? null;
          if (body.status !== "succeeded") job.error = String(body.error?.message ?? body.errorMessage ?? body.error ?? "").slice(0, 300);
          return job;
        }
      }
      await sleep(500);
    }
  })();
  return { job, done };
}

/** Waits for a job, cancelling it when it exceeds the cap (recorded as a note). */
async function waitWithCap(ctx: Ctx, started: { job: JobRec; done: Promise<JobRec> }, capMs: number): Promise<JobRec> {
  const timeout = sleep(capMs).then(() => "cap" as const);
  const winner = await Promise.race([started.done, timeout]);
  if (winner === "cap") {
    ctx.notes.push(`Job ${started.job.label} exceeded the ${Math.round(capMs / 1000)} s cap and was cancelled.`);
    await api("POST", `/v1/admin/jobs/${started.job.jobId}/cancel`, { tenant: "default" });
    return started.done;
  }
  return winner;
}

async function deleteCollection(coll: Coll): Promise<void> {
  await api("DELETE", `/v1/admin/collections/${coll.id}`, { tenant: coll.tenant });
}

/** Creates, indexes and waits (outside any measurement); returns the solo index duration. */
async function createIndexed(ctx: Ctx | null, opts: CollOpts): Promise<Coll> {
  const coll = await createCollection(ctx, opts);
  const scratch = ctx ?? newCtx(-1, FULL, { scenarios: [], quick: false, strict: false, thinkMs: 0, envDir: ENV_DIR, modelCache: MODEL_CACHE_DIR });
  const started = await startReindex(scratch, coll);
  const job = await started.done;
  if (job.status !== "succeeded") throw new Error(`setup index of ${opts.name} ended ${job.status}: ${job.error}`);
  coll.soloIndexMs = job.durationMs ?? undefined;
  log(`setup: ${opts.name} indexed (${job.chunkCount} chunks, ${Math.round((job.durationMs ?? 0) / 100) / 10} s)`);
  if (ctx) ctx.jobs.splice(ctx.jobs.indexOf(job), 1);
  return coll;
}

// ---------------------------------------------------------------------------------------------------------------
// Load generators
// ---------------------------------------------------------------------------------------------------------------

interface ReaderSpec {
  coll: Coll;
  /** Label used in the statistics (e.g. "readerA"). */
  label: string;
  count: number;
  /** Tenant header; defaults to the collection's tenant. */
  tenant?: string;
  /** Every n-th client of this group uses the SSE stage stream (0 = never). */
  streamEvery?: number;
  /** Fraction of the clients (0..1) that abort each request after 50-200 ms. */
  abortFraction?: number;
  /** The status expected for this group on purpose (e.g. 403 for cross-tenant probes). */
  expectedStatus?: number;
  userPrefix?: string;
  thinkMs?: number;
  /** "query" sends POST /query (answer generation) instead of /retrieve. */
  op?: "retrieve" | "query";
}

function startReaders(ctx: Ctx, specs: ReaderSpec[]): { stop: () => Promise<void>; abortUsers: Set<string> } {
  let stopped = false;
  const abortUsers = new Set<string>();
  const loops: Promise<void>[] = [];
  // The think time scales with the number of clients, so 20 clients offer about the same load as 10: a built-in
  // model embeds one query at a time (about 4 per second here) and clients that never pause only measure that.
  const loadScale = Math.max(1, specs.reduce((sum, spec) => sum + (spec.expectedStatus || spec.op === "query" ? 0 : spec.count), 0) / 10);
  for (const spec of specs) {
    const abortClients = Math.round((spec.abortFraction ?? 0) * spec.count);
    for (let c = 0; c < spec.count; c++) {
      const rnd = seededRandom(`${spec.label}-${c}`);
      const stream = (spec.streamEvery ?? 0) > 0 && c % (spec.streamEvery as number) === 0;
      const aborts = c < abortClients;
      const user = `${spec.userPrefix ?? "user"}-${spec.label}-${c}`;
      if (aborts) abortUsers.add(user);
      const think = spec.thinkMs ?? ctx.cli.thinkMs * loadScale;
      loops.push((async () => {
        await sleep(rnd() * 400); // spread the clients
        while (!stopped) {
          const question = spec.coll.questions[Math.floor(rnd() * spec.coll.questions.length)];
          const controller = new AbortController();
          let abortTimer: NodeJS.Timeout | null = null;
          if (aborts) abortTimer = setTimeout(() => controller.abort(), 50 + rnd() * 150);
          const startMs = nowMs();
          const res = await api("POST", `/v1/rag/collections/${spec.coll.id}/${spec.op ?? "retrieve"}`, {
            body: { question },
            tenant: spec.tenant ?? spec.coll.tenant,
            user,
            signal: controller.signal,
            headers: stream ? { accept: "text/event-stream" } : undefined,
          });
          if (abortTimer) clearTimeout(abortTimer);
          const rec: Omit<Rec, "scenario"> = {
            kind: spec.expectedStatus ? "probe" : spec.op ?? "retrieve",
            label: spec.label,
            startMs,
            ms: res.ms,
            status: res.status,
            tenant: spec.tenant ?? spec.coll.tenant,
            mode: stream ? "stream" : "json",
            abortMode: aborts,
            expectedStatus: spec.expectedStatus,
          };
          if (res.status === 0 && /Abort/i.test(res.error ?? "")) rec.aborted = true;
          else if (res.status === 0) rec.code = res.error?.slice(0, 80);
          if (stream && typeof res.body === "string") {
            const events = parseSse(res.body);
            rec.stages = events.filter((e) => e.event === "stage").map((e) => e.data.stage);
            rec.waitingFor = events.filter((e) => e.event === "stage" && e.data.waitingFor).map((e) => e.data.waitingFor);
            const last = events[events.length - 1];
            if (last?.event === "result") { rec.status = 200; rec.timings = last.data.timings; }
            else if (last?.event === "error") { rec.status = last.data.status ?? 500; rec.code = last.data.code; }
          } else if (res.body && typeof res.body === "object") {
            rec.timings = res.body.timings;
            rec.code = res.body.code;
          }
          record(ctx, rec);
          await sleep(think * (0.6 + rnd() * 0.8));
        }
      })());
    }
  }
  return { stop: async () => { stopped = true; await Promise.all(loops); }, abortUsers };
}

function startHealthPoller(ctx: Ctx, intervalMs = 200): { stop: () => Promise<void> } {
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      const startMs = nowMs();
      const res = await api("GET", "/health");
      record(ctx, { kind: "health", label: "health", startMs, ms: res.ms, status: res.status });
      const wait = intervalMs - (nowMs() - startMs);
      if (wait > 0) await sleep(wait);
    }
  })();
  return { stop: async () => { stopped = true; await loop; } };
}

// ---------------------------------------------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------------------------------------------

interface Shared { readerA: Coll; readerB: Coll }

function readerSpecs(ctx: Ctx, shared: Shared, opts: { abortFraction?: number; count?: number } = {}): ReaderSpec[] {
  const total = opts.count ?? ctx.sizes.readerClients;
  const half = Math.ceil(total / 2);
  return [
    { coll: shared.readerA, label: "readerA", count: half, streamEvery: 3, abortFraction: opts.abortFraction },
    { coll: shared.readerB, label: "readerB", count: total - half, streamEvery: 3, abortFraction: opts.abortFraction },
  ];
}

async function scenarioBaseline(ctx: Ctx, shared: Shared): Promise<void> {
  const readers = startReaders(ctx, readerSpecs(ctx, shared));
  const health = startHealthPoller(ctx);
  ctx.window.from = nowMs();
  await sleep(ctx.sizes.baselineMs);
  ctx.window.to = nowMs();
  await Promise.all([readers.stop(), health.stop()]);
}

/** Scenarios 1, 2 and 5 share a shape: one big job runs while readers and /health run. */
async function scenarioBigJob(ctx: Ctx, shared: Shared, prepare: () => Promise<{ coll: Coll; extraReaders?: ReaderSpec[] }>): Promise<void> {
  const { coll, extraReaders } = await prepare();
  const readers = startReaders(ctx, [...readerSpecs(ctx, shared), ...(extraReaders ?? [])]);
  const health = startHealthPoller(ctx);
  await sleep(3000);
  const started = await startReindex(ctx, coll, `big:${coll.label}`);
  ctx.window.from = started.job.startMs;
  log(`${ctx.name}: big job ${started.job.jobId} started`);
  const job = await waitWithCap(ctx, started, ctx.sizes.jobCapMs);
  ctx.window.to = job.endMs ?? nowMs();
  log(`${ctx.name}: big job ${job.status} after ${Math.round((job.durationMs ?? 0) / 1000)} s (${job.chunkCount} chunks)`);
  await sleep(3000);
  await Promise.all([readers.stop(), health.stop()]);
  ctx.extra.bigJobSoloEstimate = coll.soloIndexMs ?? null;
}

async function scenario1(ctx: Ctx, shared: Shared) {
  await scenarioBigJob(ctx, shared, async () => ({ coll: await createCollection(ctx, { name: "s1-big", chunks: ctx.sizes.bigChunks }) }));
}

async function registerFakeService(maxParallelRequests = 1): Promise<string> {
  const res = await mustApi("POST", "/v1/admin/embedding-services", { body: { name: `fake-${Date.now()}`, baseUrl: `http://localhost:${FAKE_PORT}/v1`, maxParallelRequests } }, [201], "register fake embedding service");
  return res.body.service.id;
}

/**
 * The big job runs twice on the external service: with `maxParallelRequests` 1, then raised to 2 through the API
 * (applies at once, no restart) and rebuilt in full. The fake service records how many indexing calls overlapped.
 */
async function scenario2(ctx: Ctx, shared: Shared) {
  const serviceId = await registerFakeService(1);
  ctx.extra.fake = { baseDelayMs: fake.baseDelayMs, perInputMs: fake.perInputMs };
  const ext = await createIndexed(ctx, { name: "s2-ext-reader", chunks: ctx.sizes.smallChunks * 2, provider: "openai-compatible", serviceId, model: "fake-embed" });
  const big = await createCollection(ctx, { name: "s2-big-ext", chunks: ctx.sizes.bigChunks * 3, provider: "openai-compatible", serviceId, model: "fake-embed" });
  const readers = startReaders(ctx, [...readerSpecs(ctx, shared), { coll: ext, label: "extReader", count: 2, streamEvery: 2 }]);
  const health = startHealthPoller(ctx);
  await sleep(3000);

  const passes: Array<Record<string, unknown>> = [];
  try {
    for (const limit of [1, 2]) {
      if (limit !== 1) {
        await mustApi("PATCH", `/v1/admin/embedding-services/${serviceId}`, { body: { maxParallelRequests: limit } }, [200], "raise maxParallelRequests");
      }
      const callsBefore = fake.calls.length;
      // The first pass builds the index (nothing to reuse); the second one is forced to rebuild everything.
      const started = await startReindex(ctx, big, `big:limit-${limit}`, limit === 1 ? undefined : "full");
      if (limit === 1) ctx.window.from = started.job.startMs;
      log(`${ctx.name}: big job with maxParallelRequests ${limit} started`);
      const job = await waitWithCap(ctx, started, ctx.sizes.jobCapMs);
      ctx.window.to = job.endMs ?? nowMs();
      const calls = fake.calls.slice(callsBefore);
      const batches = calls.filter((c) => c.inputs > 2);
      passes.push({
        maxParallelRequests: limit,
        status: job.status,
        durationS: round((job.durationMs ?? NaN) / 1000),
        chunks: job.chunkCount,
        documentCalls: batches.length,
        avgBatchInputs: round(batches.reduce((s, c) => s + c.inputs, 0) / Math.max(1, batches.length)),
        peakDocumentCallsInFlight: peakConcurrency(batches),
        searchCalls: calls.length - batches.length,
      });
      log(`${ctx.name}: big job ${job.status} after ${Math.round((job.durationMs ?? 0) / 1000)} s`);
    }
    await sleep(3000);
  } finally {
    // Also when a pass fails: no reader keeps running into the next scenario.
    await Promise.all([readers.stop(), health.stop()]);
  }
  ctx.extra.passes = passes;
  const holds = passes.every((p) => (p.peakDocumentCallsInFlight as number) <= (p.maxParallelRequests as number));
  const raised = passes[1]?.peakDocumentCallsInFlight === 2;
  ctx.checks.push({
    id: "service-limit",
    label: "The external service never gets more indexing calls at once than its maxParallelRequests, and a raised limit applies without a restart",
    pass: holds && raised && passes.every((p) => p.status === "succeeded"),
    detail: passes.map((p) => `limit ${p.maxParallelRequests}: peak ${p.peakDocumentCallsInFlight} calls in flight, ${p.documentCalls} calls, ${p.durationS} s`).join("; "),
  });
}

async function scenario3(ctx: Ctx, shared: Shared) {
  const big = await createCollection(ctx, { name: "s3-big", chunks: ctx.sizes.bigChunks });
  const small1 = await createIndexed(ctx, { name: "s3-small-1", chunks: ctx.sizes.smallChunks });
  const small2 = await createIndexed(ctx, { name: "s3-small-2", chunks: ctx.sizes.smallChunks });
  const junk = await createIndexed(ctx, { name: "s3-junk", chunks: Math.max(10, Math.round(ctx.sizes.smallChunks / 2)) });
  const readers = startReaders(ctx, readerSpecs(ctx, shared));
  const health = startHealthPoller(ctx);
  await sleep(3000);

  const bigStarted = await startReindex(ctx, big, "big");
  ctx.window.from = bigStarted.job.startMs;
  log("scenario 3: big reindex started");
  await sleep(2000);
  // "full": both are indexed and unchanged; an incremental re-index would only copy and measure nothing.
  const s1 = await startReindex(ctx, small1, "small-1", "full");
  const s2 = await startReindex(ctx, small2, "small-2", "full");
  await sleep(1000);
  // delete and create+index while the others run
  const delStart = nowMs();
  const delRes = await api("DELETE", `/v1/admin/collections/${junk.id}`, { tenant: junk.tenant });
  record(ctx, { kind: "admin", label: "delete-collection", startMs: delStart, ms: delRes.ms, status: delRes.status, expectedStatus: 204 });
  ctx.extra.deleteCollectionMs = round(delRes.ms);
  const createStart = nowMs();
  const created = await createCollection(ctx, { name: "s3-new", chunks: ctx.sizes.smallChunks });
  const createdAt = nowMs();
  const newStarted = await startReindex(ctx, created, "new-collection");
  log("scenario 3: 2 small reindexes, 1 delete, 1 create started");

  const smallJobs = [s1, s2, newStarted];
  await Promise.all(smallJobs.map((s) => waitWithCap(ctx, s, ctx.sizes.jobCapMs)));
  const bigJob = await waitWithCap(ctx, bigStarted, ctx.sizes.jobCapMs);
  ctx.window.to = bigJob.endMs ?? nowMs();
  ctx.extra.createCollectionAndUploadMs = round(createdAt - createStart);
  await sleep(2000);
  await Promise.all([readers.stop(), health.stop()]);

  const bigEnd = bigJob.endMs ?? nowMs();
  const solo: Record<string, number | undefined> = { "small-1": small1.soloIndexMs, "small-2": small2.soloIndexMs, "new-collection": undefined };
  const rows = smallJobs.map((s) => {
    const j = s.job;
    return {
      label: j.label,
      startOffsetS: round((j.startMs - bigStarted.job.startMs) / 1000),
      durationS: round((j.durationMs ?? NaN) / 1000),
      finishedBeforeBigEnded: (j.endMs ?? Infinity) < bigEnd,
      finishedSBeforeBigEnd: round((bigEnd - (j.endMs ?? NaN)) / 1000),
      soloS: solo[j.label] === undefined ? null : round((solo[j.label] as number) / 1000),
      slowdown: solo[j.label] ? round((j.durationMs ?? NaN) / (solo[j.label] as number)) : null,
      status: j.status,
    };
  });
  ctx.extra.smallJobs = rows;
  const allBefore = rows.every((r) => r.finishedBeforeBigEnded && r.status === "succeeded");
  const worst = Math.max(0, ...rows.map((r) => r.slowdown ?? 0));
  ctx.checks.push({
    id: "small-jobs",
    label: `Small jobs finish while the big job runs (slowdown <= ${THRESHOLDS.smallJobMaxSlowdown}x of solo)`,
    pass: allBefore && worst <= THRESHOLDS.smallJobMaxSlowdown,
    detail: rows.map((r) => `${r.label}: ${r.durationS} s${r.slowdown ? ` (${r.slowdown}x solo ${r.soloS} s)` : ""}, ${r.finishedBeforeBigEnded ? `${r.finishedSBeforeBigEnd} s before` : "AFTER"} the big job ended`).join("; "),
  });
}

async function scenario4(ctx: Ctx, shared: Shared) {
  void shared;
  const hot = await createIndexed(ctx, { name: "s4-hot", chunks: ctx.sizes.hotChunks });
  const other = await createIndexed(ctx, { name: "s4-tenant2", chunks: ctx.sizes.smallChunks * 2, tenant: "tenant-2" });
  const hotFiles = await api("GET", `/v1/admin/collections/${hot.id}/files`, { tenant: hot.tenant });
  const fileName: string = hotFiles.body.files[0].name;

  const total = ctx.sizes.readerClients * 2; // 20 in a full run
  const hotClients = Math.round(total * 0.7);
  const readers = startReaders(ctx, [
    { coll: hot, label: "hot", count: hotClients, streamEvery: 4, userPrefix: "u" },
    { coll: other, label: "tenant2", count: total - hotClients, streamEvery: 4, userPrefix: "t2" },
    // Tenant isolation probe: tenant-2 asks for the hot collection; 403 is the right answer.
    { coll: hot, label: "cross-tenant", count: 2, tenant: "tenant-2", expectedStatus: 403, thinkMs: 1000 },
  ]);
  const health = startHealthPoller(ctx);
  await sleep(3000);
  // "full": the collection is already indexed and unchanged, so an incremental re-index would end at once.
  const started = await startReindex(ctx, hot, "hot-reindex", "full");
  ctx.window.from = started.job.startMs;
  await sleep(3000);

  const delStart = nowMs();
  const del = await api("DELETE", `/v1/admin/collections/${hot.id}/files/${encodeURIComponent(fileName)}`, { tenant: hot.tenant });
  record(ctx, { kind: "probe", label: "file-delete-during-job", startMs: delStart, ms: del.ms, status: del.status, code: del.body?.code, expectedStatus: 409 });
  const upStart = nowMs();
  const form = new FormData();
  form.append("files", new Blob(["extra"], { type: "text/plain" }), "extra.txt");
  const up = await api("POST", `/v1/admin/collections/${hot.id}/files`, { form, tenant: hot.tenant });
  record(ctx, { kind: "probe", label: "file-upload-during-job", startMs: upStart, ms: up.ms, status: up.status, code: up.body?.code, expectedStatus: 409 });
  ctx.extra.fileDeleteDuringJob = { status: del.status, code: del.body?.code ?? null };
  ctx.extra.fileUploadDuringJob = { status: up.status, code: up.body?.code ?? null };
  ctx.checks.push({ id: "file-409", label: "File delete and upload are refused with 409 while the collection's job runs (expected by design)", pass: del.status === 409 && up.status === 409, detail: `delete ${del.status} ${del.body?.code ?? ""}, upload ${up.status} ${up.body?.code ?? ""}` });

  const job = await waitWithCap(ctx, started, ctx.sizes.jobCapMs);
  ctx.window.to = job.endMs ?? nowMs();
  await sleep(2000);
  await Promise.all([readers.stop(), health.stop()]);
  const cross = records.filter((r) => r.scenario === ctx.id && r.label === "cross-tenant");
  ctx.checks.push({ id: "tenant-isolation", label: "Cross-tenant reads of the hot collection answer 403", pass: cross.length > 0 && cross.every((r) => r.status === 403), detail: `${cross.length} probes, statuses ${JSON.stringify(latencyStats(cross).statuses)}` });
}

async function scenario5(ctx: Ctx, shared: Shared) {
  await scenarioBigJob(ctx, shared, async () => {
    const coll = await createCollection(ctx, { name: "s5-pdf", chunks: 0 });
    // createCollection with 0 chunks uploads nothing; add the PDF.
    const { pdf, chars } = makePdfCorpus(ctx.sizes.pdfPages);
    await uploadPdf(coll, `large-${ctx.sizes.pdfPages}-pages.pdf`, pdf);
    ctx.extra.pdf = { pages: ctx.sizes.pdfPages, bytes: pdf.length, approxChars: chars };
    if (ctx.sizes.pdfPages < 300) ctx.notes.push(`Quick run: the PDF has ${ctx.sizes.pdfPages} pages, not 300+.`);
    return { coll };
  });
}

/** Server-side view of retrieve requests (the audit log API), newest first, until `sinceIso`. One row per request id. */
interface AuditRow { requestId: string; userId: string; succeeded: boolean; errorCode?: string; embeddingMs?: number; latencyMs?: number }
async function fetchRetrieveAudit(coll: Coll, sinceIso: string): Promise<AuditRow[]> {
  const rows = new Map<string, AuditRow>();
  let cursor: string | null = null;
  for (let page = 0; page < 200; page++) {
    const query = `collectionId=${encodeURIComponent(coll.id)}&operation=retrieve&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const res = await api("GET", `/v1/admin/audit-log?${query}`, { tenant: coll.tenant });
    if (res.status !== 200) break;
    const entries: any[] = res.body.auditLog ?? [];
    for (const entry of entries) {
      if (entry.timestamp < sinceIso) return [...rows.values()];
      const previous = rows.get(entry.requestId);
      const succeeded = entry.status === "succeeded";
      const row: AuditRow = previous ?? { requestId: entry.requestId, userId: entry.userId, succeeded: false };
      row.succeeded = row.succeeded || succeeded;
      if (!succeeded && entry.errorCode) row.errorCode = entry.errorCode;
      if (!succeeded && typeof entry.latencyMs === "number") row.latencyMs = Math.max(row.latencyMs ?? 0, entry.latencyMs);
      if (entry.details?.timings?.embeddingMs !== undefined) row.embeddingMs = entry.details.timings.embeddingMs;
      rows.set(entry.requestId, row);
    }
    cursor = res.body.nextCursor ?? null;
    if (!cursor || entries.length === 0) break;
  }
  return [...rows.values()];
}

async function scenario6(ctx: Ctx, shared: Shared) {
  const serviceId = await registerFakeService();
  const ext = await createIndexed(ctx, { name: "s6-ext-reader", chunks: ctx.sizes.smallChunks * 2, provider: "openai-compatible", serviceId, model: "fake-embed" });
  const bg = await createCollection(ctx, { name: "s6-bg", chunks: ctx.sizes.bgChunks });
  const readers = startReaders(ctx, [
    ...readerSpecs(ctx, shared, { abortFraction: 0.5 }),
    { coll: ext, label: "extReader", count: 6, abortFraction: 0.5, streamEvery: 0, thinkMs: 250 },
  ].map((spec) => ({ ...spec, thinkMs: spec.thinkMs ?? 400 })));
  const health = startHealthPoller(ctx);
  await sleep(3000);
  const fromMs = nowMs();
  const fromIso = new Date().toISOString();
  const started = await startReindex(ctx, bg, "background");
  ctx.window.from = started.job.startMs;
  const job = await Promise.race([started.done, sleep(25_000).then(() => null)]);
  ctx.window.to = nowMs();
  await Promise.all([readers.stop(), health.stop()]);
  const stoppedAt = nowMs();

  // Client side: what the aborting clients did. Server side (audit log API): what the server recorded for them.
  const per: Record<string, unknown> = {};
  let abortedTotal = 0;
  let completedBeforeTimer = 0;
  let serverCompletedForAbortUsers = 0;
  let serverFailedForAbortUsers = 0;
  const failureCodes: Record<string, number> = {};
  for (const [label, coll] of [["readerA", shared.readerA], ["readerB", shared.readerB], ["extReader", ext]] as Array<[string, Coll]>) {
    const clientRecs = records.filter((r) => r.scenario === ctx.id && r.label === label && r.abortMode && r.startMs >= fromMs);
    const aborted = clientRecs.filter((r) => r.aborted).length;
    const completed = clientRecs.length - aborted;
    const audit = (await fetchRetrieveAudit(coll, fromIso)).filter((row) => readers.abortUsers.has(row.userId));
    const serverOk = audit.filter((row) => row.succeeded).length;
    const serverFailed = audit.filter((row) => !row.succeeded);
    for (const row of serverFailed) failureCodes[row.errorCode ?? "unknown"] = (failureCodes[row.errorCode ?? "unknown"] ?? 0) + 1;
    per[label] = { clientRequests: clientRecs.length, clientAborted: aborted, clientCompletedBeforeAbort: completed, serverRecordedSucceeded: serverOk, serverRecordedFailed: serverFailed.length, serverNotRecorded: Math.max(0, clientRecs.length - audit.length), serverLatencyOfAbortedMs: dist(serverFailed.map((row) => row.latencyMs ?? NaN)) };
    abortedTotal += aborted;
    completedBeforeTimer += completed;
    serverCompletedForAbortUsers += serverOk;
    serverFailedForAbortUsers += serverFailed.length;
  }
  const finishedAfterClientLeft = Math.max(0, serverCompletedForAbortUsers - completedBeforeTimer);

  // External service: single-input calls it received for the external reader, minus the non-aborting clients' own.
  const extKeep = records.filter((r) => r.scenario === ctx.id && r.label === "extReader" && !r.abortMode && r.startMs >= fromMs).length;
  const queryCalls = fake.calls.filter((c) => c.atMs >= fromMs && c.inputs === 1);
  const reachedService = Math.max(0, queryCalls.length - extKeep);
  const extAborted = records.filter((r) => r.scenario === ctx.id && r.label === "extReader" && r.abortMode && r.aborted && r.startMs >= fromMs).length;
  const closedEarly = queryCalls.filter((c) => c.closedEarly).length;
  ctx.extra.abort = {
    perCollection: per,
    abortedTotal,
    serverCompletedForAbortingClientsAfterTheyLeft: finishedAfterClientLeft,
    serverRecordedFailuresForAbortingClients: serverFailedForAbortUsers,
    serverFailureCodes: failureCodes,
    externalService: {
      singleInputCalls: queryCalls.length,
      callsOfNonAbortingClients: extKeep,
      abortedClientRequests: extAborted,
      callsFromAbortingClients: reachedService,
      callsClosedEarlyByTheServer: closedEarly,
    },
  };

  // Does the server drain and stay healthy?
  const drainStart = nowMs();
  let drained = false;
  let last: any = null;
  while (nowMs() - drainStart < 60_000) {
    const rt = await api("GET", "/v1/admin/runtime");
    last = rt.body;
    const queued = (last?.embeddingQueues ?? []).reduce((s: number, q: any) => s + (q.queued?.query ?? 0), 0);
    const busy = (last?.generation ?? []).reduce((s: number, l: any) => s + (l.inFlight ?? 0) + (l.waiting ?? 0), 0);
    if (rt.status === 200 && queued === 0 && busy === 0) { drained = true; break; }
    await sleep(250);
  }
  ctx.extra.drain = { drained, drainMs: round(nowMs() - stoppedAt), queryQueueAfter: (last?.embeddingQueues ?? []).map((q: any) => q.queued), generationAfter: last?.generation };
  const healthAfter = await api("GET", "/health");
  ctx.extra.healthAfter = healthAfter.status;
  const peakQueued = Math.max(0, ...samples.filter((s) => s.t >= ctx.window.from && s.t <= stoppedAt).map((s) => s.queuedQuery));
  ctx.extra.peakQueuedQueryDuringRun = peakQueued;

  ctx.checks.push({
    id: "abort-not-reaching-model",
    label: "Aborted requests do not reach the model (the server does not finish the work of a client that left)",
    pass: finishedAfterClientLeft <= THRESHOLDS.abortedReachingModel && reachedService <= THRESHOLDS.abortedReachingModel,
    detail: `${abortedTotal} requests were aborted by their clients; the audit log shows ${finishedAfterClientLeft} of them completed on the server anyway (${serverFailedForAbortUsers} recorded as failed). The external embedding service received ${reachedService} calls from aborting clients (${closedEarly} of its calls were closed early by the server, so an abort is ${closedEarly > 0 ? "" : "not "}passed on to it). Peak built-in query queue ${peakQueued}.`,
  });
  ctx.checks.push({ id: "healthy-after-aborts", label: "Server healthy and slots released after the aborts", pass: drained && healthAfter.status === 200, detail: `drained=${drained}, /health ${healthAfter.status}` });
  if (!job) {
    ctx.notes.push("The background job was still running when the measurement ended; it is cancelled.");
    await api("POST", `/v1/admin/jobs/${started.job.jobId}/cancel`, { tenant: "default" });
    await started.done;
  }
}

/** Waits until no answer is generated or waiting on any chat service (GET /v1/admin/runtime). */
async function waitForGenerationIdle(timeoutMs: number): Promise<boolean> {
  const started = nowMs();
  while (nowMs() - started < timeoutMs) {
    const rt = await api("GET", "/v1/admin/runtime");
    const busy = (rt.body?.generation ?? []).reduce((s: number, l: any) => s + (l.inFlight ?? 0) + (l.waiting ?? 0), 0);
    if (rt.status === 200 && busy === 0) return true;
    await sleep(250);
  }
  return false;
}

/**
 * Answer generation on a fake chat service with `maxParallelRequests` 2 (the LLM is outside RAGStation).
 * Phase A: query clients keep the service busy for a while, readers retrieve meanwhile. RAGStation must send at most
 * 2 answers at once, report the wait (`generation_queued`, `generationQueueMs`), and retrieve must not wait for it.
 * Phase B: the fake LLM slows down to 12 s per answer and 8 queries arrive at once: the ones that cannot get a slot
 * within the queue timeout (Settings > Load, 30 s) get 503 MODEL_BACKPRESSURE with Retry-After and never reach the LLM.
 */
async function scenario7(ctx: Ctx, shared: Shared) {
  const limit = 2;
  const settings = await api("GET", "/v1/admin/settings");
  const queueTimeoutMs: number = settings.body?.groups?.flatMap((group: any) => group.settings)
    .find((entry: any) => entry.key === "queueTimeoutMs")?.value ?? 30_000;
  const created = await mustApi("POST", "/v1/admin/chat-services", { body: { name: `fake-chat-${Date.now()}`, baseUrl: `http://localhost:${FAKE_PORT}/v1`, maxParallelRequests: limit } }, [201], "register fake chat service");
  const chatServiceId: string = created.body.service.id;
  await mustApi("PUT", "/v1/admin/chat-settings", { body: { serviceId: chatServiceId, model: "fake-chat" } }, [200, 201, 204], "choose the fake chat service");
  const queryClients = 8;
  fake.chatDelayMs = 1000;
  ctx.extra.fakeChat = { maxParallelRequests: limit, delayMsPhaseA: fake.chatDelayMs, delayMsPhaseB: 12_000, queryClients, queueTimeoutMs };

  try {
    // Phase A: steady query load beside retrieve readers.
    const chatBefore = fake.chatCalls.length;
    const readers = startReaders(ctx, [
      ...readerSpecs(ctx, shared),
      { coll: shared.readerA, label: "query", op: "query", count: queryClients, streamEvery: 2, thinkMs: 200, userPrefix: "q" },
    ]);
    const health = startHealthPoller(ctx);
    try {
      ctx.window.from = nowMs();
      await sleep(ctx.cli.quick ? 20_000 : 45_000);
      ctx.window.to = nowMs();
    } finally {
      await Promise.all([readers.stop(), health.stop()]);
    }
    const phaseACalls = fake.chatCalls.slice(chatBefore);
    const queries = records.filter((r) => r.scenario === ctx.id && r.kind === "query");
    const okQueries = queries.filter((r) => isOk(r) && r.timings);
    const streamed = queries.filter((r) => r.mode === "stream" && r.stages);
    const sawQueued = streamed.filter((r) => r.stages?.includes("generation_queued")).length;
    const phaseAPeak = peakConcurrency(phaseACalls);
    ctx.extra.phaseA = {
      queries: latencyStats(queries),
      timings: Object.fromEntries(["queueMs", "embeddingMs", "searchMs", "keywordSearchMs", "generationQueueMs", "generationMs", "totalMs"].map((f) => [f, dist(okQueries.map((r) => r.timings?.[f] ?? NaN))])),
      streamedQueries: streamed.length,
      streamedWithGenerationQueued: sawQueued,
      llmCalls: phaseACalls.length,
      peakLlmCallsInFlight: phaseAPeak,
    };
    ctx.checks.push({
      id: "generation-limit",
      label: `The LLM gets at most the chat service's maxParallelRequests (${limit}) answers at once; the rest wait visibly in RAGStation's queue`,
      pass: phaseAPeak === limit && sawQueued > 0 && okQueries.length > 0,
      detail: `peak ${phaseAPeak} LLM calls in flight over ${phaseACalls.length} calls; ${okQueries.length} answers; ${sawQueued} of ${streamed.length} streamed queries had a generation_queued stage; generationQueueMs p50 ${dist(okQueries.map((r) => r.timings?.generationQueueMs ?? NaN)).p50} ms`,
    });

    // Phase B: more answers than fit in queueTimeoutMs.
    if (!(await waitForGenerationIdle(60_000))) ctx.notes.push("Answers from phase A were still running when phase B started.");
    fake.chatDelayMs = 12_000;
    const burstBefore = fake.chatCalls.length;
    const burst = await Promise.all(Array.from({ length: 8 }, async (_, i) => {
      const startMs = nowMs();
      const res = await api("POST", `/v1/rag/collections/${shared.readerA.id}/query`, { body: { question: shared.readerA.questions[i % shared.readerA.questions.length] }, tenant: shared.readerA.tenant, user: `burst-${i}` });
      const backpressure = res.status === 503 && res.body?.code === "MODEL_BACKPRESSURE";
      record(ctx, { kind: "probe", label: "timeout-burst", startMs, ms: res.ms, status: res.status, code: res.body?.code, timings: res.body?.timings, expectedStatus: backpressure ? 503 : undefined });
      return { status: res.status, code: res.body?.code as string | undefined, stage: res.body?.details?.stage as string | undefined, retryAfter: res.headers.get("retry-after"), ms: res.ms, generationQueueMs: res.body?.timings?.generationQueueMs as number | undefined };
    }));
    const burstCalls = fake.chatCalls.slice(burstBefore);
    const answered = burst.filter((b) => b.status === 200);
    const timedOut = burst.filter((b) => b.status === 503 && b.code === "MODEL_BACKPRESSURE");
    ctx.extra.phaseB = {
      answered: answered.length,
      timedOut: timedOut.length,
      other: burst.filter((b) => b.status !== 200 && !(b.status === 503 && b.code === "MODEL_BACKPRESSURE")).map((b) => `${b.status} ${b.code ?? ""}`),
      timedOutStages: [...new Set(timedOut.map((b) => b.stage))],
      retryAfter: [...new Set(timedOut.map((b) => b.retryAfter))],
      timedOutAfterMs: dist(timedOut.map((b) => b.ms)),
      answeredGenerationQueueMs: dist(answered.map((b) => b.generationQueueMs ?? NaN)),
      llmCalls: burstCalls.length,
      peakLlmCallsInFlight: peakConcurrency(burstCalls),
    };
    ctx.checks.push({
      id: "generation-queue-timeout",
      label: `Answers that cannot start within the queue timeout (${queueTimeoutMs} ms) get 503 MODEL_BACKPRESSURE (stage generation_queued, Retry-After) and never reach the LLM`,
      pass: timedOut.length > 0
        && answered.length + timedOut.length === burst.length
        && timedOut.every((b) => b.stage === "generation_queued" && b.retryAfter !== null)
        && burstCalls.length === answered.length
        && peakConcurrency(burstCalls) <= limit,
      detail: `8 queries at once: ${answered.length} answered, ${timedOut.length} x 503 after ${dist(timedOut.map((b) => b.ms)).p50} ms (Retry-After ${[...new Set(timedOut.map((b) => b.retryAfter))].join(",")} s); the LLM received ${burstCalls.length} calls, at most ${peakConcurrency(burstCalls)} at once`,
    });
  } finally {
    fake.chatDelayMs = 1000;
    await api("DELETE", "/v1/admin/chat-settings");
    await api("DELETE", `/v1/admin/chat-services/${chatServiceId}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Evaluation and reporting
// ---------------------------------------------------------------------------------------------------------------

interface ScenarioResult {
  id: number;
  name: string;
  durationS: number;
  window: { fromS: number; toS: number; lengthS: number };
  retrieve: Record<string, LatencyStats>;
  health: LatencyStats;
  timings: Record<string, Dist>;
  stages: { streamRequests: number; queuedShare: number; waitingFor: Record<string, number> };
  jobs: Array<Omit<JobRec, "progress"> & { durationS: number | null; startOffsetS: number; progressPoints: number }>;
  resources: ResourceRow;
  checks: Check[];
  notes: string[];
  extra: Record<string, unknown>;
  unexpectedErrors: Array<{ label: string; status: number; code?: string; count: number }>;
}

interface ResourceRow {
  samples: number;
  cpuAvg: number | null; cpuMax: number | null;
  sysCpuAvg: number | null; sysCpuMax: number | null;
  rssMaxMb: number | null;
  lagP99Max: number | null; lagMaxMax: number | null;
  freeMemMinMb: number | null;
  chromaCpuAvg: number | null; chromaCpuMax: number | null; chromaMemMaxMb: number | null;
  queuedQueryMax: number; queuedDocumentMax: number;
  embeddingWaitingMax: number | null;
  runtimeCallP95Ms: number | null;
  cores: number | null;
}

function avg(values: Array<number | null>): number | null {
  const v = values.filter((x): x is number => x !== null && Number.isFinite(x));
  return v.length ? round(v.reduce((a, b) => a + b, 0) / v.length) : null;
}
function max(values: Array<number | null>): number | null {
  const v = values.filter((x): x is number => x !== null && Number.isFinite(x));
  return v.length ? round(Math.max(...v)) : null;
}
function min(values: Array<number | null>): number | null {
  const v = values.filter((x): x is number => x !== null && Number.isFinite(x));
  return v.length ? round(Math.min(...v)) : null;
}

function resourcesFor(w: Window): ResourceRow {
  const s = samples.filter((x) => x.t >= w.from && x.t <= w.to);
  const c = chromaSamples.filter((x) => x.t >= w.from && x.t <= w.to);
  return {
    samples: s.length,
    cpuAvg: avg(s.map((x) => x.cpuPercent)), cpuMax: max(s.map((x) => x.cpuPercent)),
    sysCpuAvg: avg(s.map((x) => x.sysCpuPercent)), sysCpuMax: max(s.map((x) => x.sysCpuPercent)),
    rssMaxMb: max(s.map((x) => x.rssMb)),
    lagP99Max: max(s.map((x) => x.lagP99)), lagMaxMax: max(s.map((x) => x.lagMax)),
    freeMemMinMb: min(s.map((x) => x.freeMemMb)),
    chromaCpuAvg: avg(c.map((x) => x.cpuPercent)), chromaCpuMax: max(c.map((x) => x.cpuPercent)), chromaMemMaxMb: max(c.map((x) => x.memMb)),
    queuedQueryMax: Math.max(0, ...s.map((x) => x.queuedQuery)), queuedDocumentMax: Math.max(0, ...s.map((x) => x.queuedDocument)),
    embeddingWaitingMax: max(s.map((x) => x.embeddingWaiting)),
    runtimeCallP95Ms: dist(s.map((x) => x.runtimeMs ?? NaN)).p95 || null,
    cores: s.find((x) => x.cores !== null)?.cores ?? null,
  };
}

function evaluate(ctx: Ctx): ScenarioResult {
  const all = records.filter((r) => r.scenario === ctx.id);
  const win = all.filter((r) => inWindow(r, ctx.window));
  const readerLabels = [...new Set(win.filter((r) => r.kind === "retrieve").map((r) => r.label))];
  const retrieve: Record<string, LatencyStats> = {};
  for (const label of readerLabels) retrieve[label] = latencyStats(win.filter((r) => r.kind === "retrieve" && r.label === label));
  const health = latencyStats(win.filter((r) => r.kind === "health"));

  const okRetrieves = win.filter((r) => r.kind === "retrieve" && isOk(r) && !r.abortMode && r.timings);
  const timingFields = ["queueMs", "embeddingMs", "searchMs", "keywordSearchMs", "totalMs"];
  const timings: Record<string, Dist> = {};
  for (const f of timingFields) timings[f] = dist(okRetrieves.map((r) => r.timings?.[f] ?? NaN));

  const streamed = win.filter((r) => r.kind === "retrieve" && r.mode === "stream" && r.stages);
  const waitingFor: Record<string, number> = {};
  for (const r of streamed) for (const w of r.waitingFor ?? []) waitingFor[w] = (waitingFor[w] ?? 0) + 1;

  // Unexpected errors over the whole scenario (not only the window).
  const errorMap = new Map<string, { label: string; status: number; code?: string; count: number }>();
  for (const r of all) {
    if (!isError(r)) continue;
    const key = `${r.label}|${r.status}|${r.code ?? ""}`;
    const entry = errorMap.get(key) ?? { label: r.label, status: r.status, code: r.code, count: 0 };
    entry.count++;
    errorMap.set(key, entry);
  }
  const unexpectedErrors = [...errorMap.values()];
  const checkedTotal = all.filter((r) => !r.aborted && r.label !== "job-poll").length;
  const errorCount = unexpectedErrors.reduce((s, e) => s + e.count, 0);
  const errorRate = checkedTotal ? errorCount / checkedTotal : 0;

  const checks: Check[] = [];
  if (health.n > 0) checks.push({ id: "health-p95", label: `/health p95 < ${THRESHOLDS.healthP95Ms} ms`, pass: health.p95 < THRESHOLDS.healthP95Ms, detail: `p50 ${health.p50}, p95 ${health.p95}, max ${health.max} ms (n=${health.n})` });
  // "Other collection" = every collection that is not being indexed in this scenario: the readers (and tenant-2 in 4).
  const otherLabels = readerLabels.filter((l) => !["hot"].includes(l));
  const otherRecs = win.filter((r) => r.kind === "retrieve" && otherLabels.includes(r.label) && !r.abortMode);
  if (otherRecs.length > 0 && ctx.id !== 0) {
    const s = latencyStats(otherRecs);
    checks.push({ id: "other-retrieve", label: `Retrieve on other collections p95 < ${THRESHOLDS.otherRetrieveP95Ms} ms and max < ${THRESHOLDS.otherRetrieveMaxMs} ms`, pass: s.p95 < THRESHOLDS.otherRetrieveP95Ms && s.max < THRESHOLDS.otherRetrieveMaxMs, detail: `p50 ${s.p50}, p95 ${s.p95}, max ${s.max} ms (n=${s.n}, ${otherLabels.join("+")})` });
  }
  checks.push({ id: "error-rate", label: `Unexpected error rate <= ${THRESHOLDS.errorRate} (intentional 409/403 and aborts excluded)`, pass: errorRate <= THRESHOLDS.errorRate, detail: `${errorCount} of ${checkedTotal} requests${errorCount ? `: ${unexpectedErrors.map((e) => `${e.label} ${e.status}${e.code ? " " + e.code : ""} x${e.count}`).join(", ")}` : ""}` });
  checks.push(...ctx.checks);

  const start = ctx.startMs;
  return {
    id: ctx.id,
    name: ctx.name,
    durationS: round((ctx.endMs - ctx.startMs) / 1000),
    window: { fromS: round((ctx.window.from - start) / 1000), toS: round((ctx.window.to - start) / 1000), lengthS: round((ctx.window.to - ctx.window.from) / 1000) },
    retrieve,
    health,
    timings,
    stages: { streamRequests: streamed.length, queuedShare: streamed.length ? round(streamed.filter((r) => r.stages?.includes("queued")).length / streamed.length, 3) : 0, waitingFor },
    jobs: ctx.jobs.map(({ progress, ...rest }) => ({ ...rest, durationS: rest.durationMs === null ? null : round(rest.durationMs / 1000), startOffsetS: round((rest.startMs - start) / 1000), progressPoints: progress.length })),
    resources: resourcesFor(ctx.window),
    checks,
    notes: ctx.notes,
    extra: ctx.extra,
    unexpectedErrors,
  };
}

function renderMarkdown(results: ScenarioResult[], meta: Record<string, unknown>): string {
  const lines: string[] = [];
  lines.push("# RAGStation load test");
  lines.push("");
  lines.push(`Run: ${meta.startedAt} | mode: ${meta.mode} | think time ${meta.thinkMs} ms | readers ${meta.readerClients} | machine: ${meta.cores} cores, ${meta.totalMemMb} MB RAM`);
  lines.push(`Thresholds (provisional): ${JSON.stringify(THRESHOLDS)}`);
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push("| Scenario | window s | readers p50/p95/max ms | other-retrieve err | /health p50/p95/max ms | big job s | criteria |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const r of results) {
    const readers = Object.entries(r.retrieve).filter(([label]) => label !== "hot" && label !== "cross-tenant");
    const merged = readers.length ? readers.map(([l, s]) => `${l} ${s.p50}/${s.p95}/${s.max}`).join("<br>") : "-";
    const errs = Object.values(r.retrieve).reduce((s, v) => s + v.errors, 0);
    const bigJob = r.jobs.find((j) => j.label.startsWith("big") || j.label === "hot-reindex" || j.label === "background");
    const pass = r.checks.filter((c) => c.pass === true).length;
    const fail = r.checks.filter((c) => c.pass === false).length;
    lines.push(`| ${r.id}. ${r.name} | ${r.window.lengthS} | ${merged} | ${errs} | ${r.health.p50}/${r.health.p95}/${r.health.max} | ${bigJob ? fmt(bigJob.durationS) : "-"} | ${pass} pass, ${fail} FAIL |`);
  }
  for (const r of results) {
    lines.push("");
    lines.push(`## Scenario ${r.id}: ${r.name}`);
    lines.push("");
    lines.push(`Total ${r.durationS} s; measurement window ${r.window.lengthS} s (${r.window.fromS} to ${r.window.toS} s into the scenario).`);
    if (r.notes.length) { lines.push(""); for (const n of r.notes) lines.push(`- Note: ${n}`); }
    lines.push("");
    lines.push("Criteria:");
    lines.push("");
    for (const c of r.checks) lines.push(`- ${c.pass === null ? "N/A " : c.pass ? "PASS" : "FAIL"} ${c.label}: ${c.detail}`);
    lines.push("");
    lines.push("| Requests in window | n | p50 ms | p95 ms | max ms | errors | error rate | aborted | statuses |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const [label, s] of Object.entries(r.retrieve)) lines.push(`| retrieve ${label} | ${s.n} | ${s.p50} | ${s.p95} | ${s.max} | ${s.errors} | ${s.errorRate} | ${s.aborted} | ${JSON.stringify(s.statuses)} |`);
    lines.push(`| /health | ${r.health.n} | ${r.health.p50} | ${r.health.p95} | ${r.health.max} | ${r.health.errors} | ${r.health.errorRate} | 0 | ${JSON.stringify(r.health.statuses)} |`);
    lines.push("");
    lines.push("Server-side `timings` of successful retrieves in the window (ms):");
    lines.push("");
    lines.push("| field | n | p50 | p95 | max |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const [field, d] of Object.entries(r.timings)) lines.push(`| ${field} | ${d.n} | ${fmt(d.p50)} | ${fmt(d.p95)} | ${fmt(d.max)} |`);
    if (r.stages.streamRequests) lines.push(`\nStage stream: ${r.stages.streamRequests} streamed requests, ${Math.round(r.stages.queuedShare * 100)}% had a \`queued\` stage; waitingFor ${JSON.stringify(r.stages.waitingFor)}.`);
    if (r.jobs.length) {
      lines.push("");
      lines.push("| Job | start (s into scenario) | duration s | status | chunks |");
      lines.push("| --- | --- | --- | --- | --- |");
      for (const j of r.jobs) lines.push(`| ${j.label} | ${j.startOffsetS} | ${fmt(j.durationS)} | ${j.status}${j.error ? ` (${j.error})` : ""} | ${fmt(j.chunkCount)} |`);
    }
    const res = r.resources;
    lines.push("");
    lines.push("| Resources in window | value |");
    lines.push("| --- | --- |");
    lines.push(`| server process CPU avg / max (% of one core; ${fmt(res.cores)} cores) | ${fmt(res.cpuAvg)} / ${fmt(res.cpuMax)} |`);
    lines.push(`| machine CPU avg / max (%) | ${fmt(res.sysCpuAvg)} / ${fmt(res.sysCpuMax)} |`);
    lines.push(`| server RSS max (MB) | ${fmt(res.rssMaxMb)} |`);
    lines.push(`| event loop lag p99 max / max max (ms) | ${fmt(res.lagP99Max)} / ${fmt(res.lagMaxMax)} |`);
    lines.push(`| free memory min (MB) | ${fmt(res.freeMemMinMb)} |`);
    lines.push(`| Chroma CPU avg / max (%), memory max (MB) | ${fmt(res.chromaCpuAvg)} / ${fmt(res.chromaCpuMax)}, ${fmt(res.chromaMemMaxMb)} |`);
    lines.push(`| built-in model queue max (queries / document batches) | ${res.queuedQueryMax} / ${res.queuedDocumentMax} |`);
    lines.push(`| requests waiting for an embedding slot, max | ${fmt(res.embeddingWaitingMax)} |`);
    lines.push(`| GET /v1/admin/runtime p95 (ms) | ${fmt(res.runtimeCallP95Ms)} |`);
    const extraKeys = Object.keys(r.extra);
    if (extraKeys.length) { lines.push(""); lines.push("Details:"); lines.push(""); lines.push("```json"); lines.push(JSON.stringify(r.extra, null, 2)); lines.push("```"); }
  }
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  const cli = parseCli(process.argv.slice(2));
  ENV_DIR = cli.envDir;
  MODEL_CACHE_DIR = cli.modelCache;
  const sizes = cli.quick ? QUICK : FULL;
  const startedAt = new Date();
  const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
  const reportDir = path.join(REPO_ROOT, ".local", "load", stamp);
  fs.mkdirSync(reportDir, { recursive: true });

  let sampler: { stop: () => Promise<void> } | null = null;
  const results: ScenarioResult[] = [];
  let exitCode = 0;
  const abort = async (signal: string) => { log(`${signal}: tearing down`); await teardown(reportDir); process.exit(130); };
  process.once("SIGINT", () => void abort("SIGINT"));
  process.once("SIGTERM", () => void abort("SIGTERM"));
  // A crash in a background loop (a reader, the sampler) must not leave the backend or the Chroma container behind.
  const crash = async (what: string, error: unknown) => {
    console.error(`${what}:`, error);
    await teardown(reportDir);
    process.exit(2);
  };
  process.once("uncaughtException", (error) => void crash("uncaughtException", error));
  process.once("unhandledRejection", (error) => void crash("unhandledRejection", error));

  try {
    await setupEnvironment();
    sampler = startSampler();

    // Two small reader collections, indexed first (also warms up the built-in model).
    const setupCtx = newCtx(-1, sizes, cli);
    const readerA = await createIndexed(null, { name: "readerA", chunks: sizes.readerChunks });
    const readerB = await createIndexed(null, { name: "readerB", chunks: sizes.readerChunks });
    void setupCtx;
    const shared: Shared = { readerA, readerB };
    await sleep(3000);

    const table: Record<number, (ctx: Ctx, shared: Shared) => Promise<void>> = {
      0: scenarioBaseline, 1: scenario1, 2: scenario2, 3: scenario3, 4: scenario4, 5: scenario5, 6: scenario6, 7: scenario7,
    };
    for (const id of cli.scenarios) {
      const ctx = newCtx(id, sizes, cli);
      log(`=== scenario ${id}: ${ctx.name}`);
      ctx.window = { from: ctx.startMs, to: ctx.startMs };
      try {
        await table[id](ctx, shared);
      } catch (error) {
        ctx.notes.push(`Scenario aborted: ${error instanceof Error ? error.message : String(error)}`);
        ctx.checks.push({ id: "scenario-completed", label: "Scenario ran to the end", pass: false, detail: String(error instanceof Error ? error.stack ?? error.message : error).slice(0, 400) });
        log(`scenario ${id} failed: ${error instanceof Error ? error.message : error}`);
      }
      ctx.endMs = nowMs();
      if (ctx.window.to <= ctx.window.from) ctx.window.to = ctx.endMs;
      results.push(evaluate(ctx));
      // Remove what the scenario created, so the next one starts from the same state.
      for (const coll of ctx.disposable) await deleteCollection(coll);
      await sleep(2000);
    }

    const failed = results.some((r) => r.checks.some((c) => c.pass === false));
    if (failed && cli.strict) exitCode = 1;
  } catch (error) {
    console.error(error);
    exitCode = 2;
  } finally {
    if (sampler) await sampler.stop();
    const meta = { startedAt: startedAt.toISOString(), mode: cli.quick ? "quick" : "full", thinkMs: cli.thinkMs, readerClients: sizes.readerClients, cores: os.cpus().length, totalMemMb: round(os.totalmem() / 1048576, 0), thresholds: THRESHOLDS, sizes, scenarios: cli.scenarios };
    if (results.length) {
      const md = renderMarkdown(results, meta);
      fs.writeFileSync(path.join(reportDir, "report.md"), md);
      fs.writeFileSync(path.join(reportDir, "report.json"), JSON.stringify({ meta, results, samples, chromaSamples, records }, null, 1));
      console.log("\n" + md);
      console.log(`Report written to ${reportDir}`);
    }
    await teardown(reportDir);
  }
  process.exit(exitCode);
}

// Run only when executed directly (npm run test:load), not when the file is imported.
const isDirectExecution = process.argv[1] === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch(async (error) => { console.error(error); process.exit(2); });
}
