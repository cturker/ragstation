import os from "node:os";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { parse, stringify } from "yaml";
import { z } from "zod";
import {
  BUILTIN_EMBEDDING_MODELS,
  DEFAULT_BUILTIN_EMBEDDING_MODEL,
  EMBEDDING_PROVIDERS,
  detectAvailableCpus,
  resolveBuiltinThreads,
  type EmbeddingProvider,
} from "./embeddings/models.js";
import { defaultChatApiKeyFilePath, defaultEmbeddingApiKeyFilePath, readSecretFile } from "./secrets.js";

function readFileOrNull(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

/** CPUs this process may use: the machine's, capped by a container's cgroup CPU limit when there is one. */
function availableCpus(): number {
  return detectAvailableCpus(os.availableParallelism(), readFileOrNull);
}

export const defaultConfigPath = path.resolve(process.cwd(), process.env.RAG_CONFIG_PATH?.trim() || "config/rag.config.yaml");

/** Smallest cleanup.retentionMs: a retired index outlives the searches that resolved it before a swap. */
export const MIN_CLEANUP_RETENTION_MS = 5 * 60 * 1000;
/** Most results one search returns (a retrieve request's k, a collection's retrievalK and its default). */
export const MAX_RETRIEVAL_K = 50;

export const DISTANCE_METRICS = ["l2", "cosine", "ip"] as const;
const distanceMetricSchema = z.enum(DISTANCE_METRICS);
const adminRoleSchema = z.enum(["viewer", "operator", "admin"]);
const adminAuthUserSchema = z.object({
  username: z.string().trim().min(1),
  passwordHash: z.string().trim().min(1),
  role: adminRoleSchema,
  tenantId: z.string().trim().min(1),
}).strict();

const defaultAdminAuthConfig = {
  enabled: false,
  cookieName: "rag_admin_session",
  sessionTtlMs: 8 * 60 * 60 * 1000,
  actionTokenTtlMs: 5 * 60 * 1000,
  sessionSecretEnvVar: "RAG_ADMIN_SESSION_SECRET",
  users: [],
};

const adminAuthSchema = z.object({
  enabled: z.boolean().default(defaultAdminAuthConfig.enabled),
  cookieName: z.string().trim().min(1).default(defaultAdminAuthConfig.cookieName),
  sessionTtlMs: z.number().int().positive().default(defaultAdminAuthConfig.sessionTtlMs),
  actionTokenTtlMs: z.number().int().positive().default(defaultAdminAuthConfig.actionTokenTtlMs),
  sessionSecretEnvVar: z.string().trim().min(1).default(defaultAdminAuthConfig.sessionSecretEnvVar),
  users: z.array(adminAuthUserSchema).default(defaultAdminAuthConfig.users),
}).strict();

/**
 * Optional chat LLM used only by /query (answer generation), reached through any OpenAI-compatible
 * chat completions endpoint. Empty baseUrl or model means /query is disabled (retrieve-only).
 * Model parameters are not sent unless set here, so the provider/model defaults apply.
 * The API key is never stored here; see resolveChatConfig.
 */
const chatSchema = z.object({
  baseUrl: z.string().trim().default("").refine(isEmptyOrUrl, {
    message: "must be empty (retrieve-only) or a valid URL",
  }),
  model: z.string().trim().default(""),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  maxContextTokens: z.number().int().positive().optional(),
  /**
   * How many answers the server chat LLM generates at once (RAG_CHAT_MAX_PARALLEL_REQUESTS). Set it to what that LLM
   * server really handles; RAGStation cannot check it. More requests wait in RAGStation's queue.
   */
  maxParallelRequests: z.number().int().min(1).max(64).default(1),
}).strict();

function isEmptyOrUrl(value: string): boolean {
  return value === "" || z.string().url().safeParse(value).success;
}

/** Empty, or an http(s) URL without a query or fragment (the address clients use to reach this server). */
function isEmptyOrHttpBaseUrl(value: string): boolean {
  if (value === "") return true;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.search && !url.hash && !url.username;
  } catch {
    return false;
  }
}

/**
 * Embedding provider and model used as the default for NEW collections. Each collection stores its own
 * provider and model; changing this never touches existing collections.
 * - builtin: in-process model, downloaded on first use into cacheDir.
 * - openai-compatible: any OpenAI-compatible /v1/embeddings API at baseUrl (API key from env or .local).
 */
const embeddingSchema = z.object({
  provider: z.enum(EMBEDDING_PROVIDERS).default("builtin"),
  model: z.string().trim().min(1).default(DEFAULT_BUILTIN_EMBEDDING_MODEL),
  baseUrl: z.string().trim().default("").refine(isEmptyOrUrl, {
    message: "must be empty or a valid URL (an OpenAI-compatible API such as http://localhost:11434/v1)",
  }),
  cacheDir: z.string().trim().min(1).default("models"),
  /** onnxruntime threads of the built-in model; 0 = automatic (half of the available CPUs, container CPU limit included, 1 to 8). */
  builtinThreads: z.number().int().min(0).max(256).default(0),
  /** Index calls the server embedding service (baseUrl) handles at once (RAG_EMBEDDING_MAX_PARALLEL_REQUESTS). */
  maxParallelRequests: z.number().int().min(1).max(64).default(1),
}).strict().superRefine((value, ctx) => {
  if (value.provider === "openai-compatible" && value.baseUrl === "") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["baseUrl"],
      message: "is required when provider is openai-compatible",
    });
  }
  if (value.provider === "builtin" && !BUILTIN_EMBEDDING_MODELS[value.model]) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["model"],
      message: `is not a built-in model; supported: ${Object.keys(BUILTIN_EMBEDDING_MODELS).join(", ")}`,
    });
  }
});

/**
 * Every setting has a default, so the config file is optional: a missing file (for example the prebuilt
 * Docker image without a mounted config) runs with these values. The shipped YAML repeats them.
 */
export const configSchema = z.object({
  server: z.object({
    port: z.number().int().positive().default(3010),
    /**
     * The address clients reach this server at (e.g. https://rag.example.com behind a proxy), used in the generated
     * code samples and to recognise the server's own pages. Empty: taken from each request's Host header.
     */
    publicBaseUrl: z.string().trim().default("").refine(isEmptyOrHttpBaseUrl, {
      message: "must be empty or an http(s) URL like https://rag.example.com (no query or fragment)",
    }),
  }).strict().default({}),
  registry: z.object({
    path: z.string().trim().min(1).default("data/registry.sqlite"),
  }).strict().default({}),
  chroma: z.object({
    url: z.string().url().default("http://localhost:8000"),
  }).strict().default({}),
  embedding: embeddingSchema.default({}),
  chat: chatSchema.optional(),
  collectionDefaults: z.object({
    distanceMetric: distanceMetricSchema.default("l2"),
    chunkSize: z.number().int().positive().default(500),
    chunkOverlap: z.number().int().nonnegative().default(200),
    retrievalK: z.number().int().positive().max(MAX_RETRIEVAL_K).default(5),
    retrievalDistanceThreshold: z.number().nonnegative().default(1.2),
    timeoutMs: z.number().int().positive().default(180000),
  }).strict().default({}),
  readiness: z.object({
    timeoutMs: z.number().int().positive().default(30000),
    embeddingProbeText: z.string().trim().min(1).default("Hello"),
    chatProbeText: z.string().trim().min(1).default("Reply with one short sentence."),
  }).strict().default({}),
  cleanup: z.object({
    // At least 5 minutes: a search that resolved the old index (before a swap) must finish before it is deleted.
    retentionMs: z.number().int().min(MIN_CLEANUP_RETENTION_MS).default(3600000),
  }).strict().optional(),
  limits: z.object({
    /** How long a request may wait in a queue (embedding model or chat service) before 503 MODEL_BACKPRESSURE. */
    queueTimeoutMs: z.number().int().positive().default(30000),
    /** Index jobs that run at once; more wait in a queue (queued, with a queuePosition). */
    maxConcurrentIndexJobs: z.number().int().positive().default(2),
  }).strict().optional(),
  rateLimit: z.object({
    /** Requests per minute per tenant, user, collection and operation (query, retrieve, reindex); 0 turns it off. */
    maxRequestsPerMinute: z.number().int().nonnegative().default(60),
  }).strict().optional(),
  adminAuth: adminAuthSchema.default(defaultAdminAuthConfig),
  observability: z.object({
    /** Delete operational log entries (which also feed the audit log) older than this many days; unset = keep all. */
    logRetentionDays: z.number().int().positive().nullable().default(null),
  }).strict().optional(),
  /** The public RAG API (/v1/rag). */
  ragApi: z.object({
    /**
     * Every /v1/rag request needs a collection access key (or an admin session). Needs adminAuth.enabled: with an
     * open admin API anyone could create a key. Off: requests without a key use the x-tenant-id header.
     */
    requireAccessKey: z.boolean().default(false),
  }).strict().default({}),
  /** On the very first start (no collection ever created), create and index a sample collection. */
  sampleCollection: z.object({
    enabled: z.boolean().default(true),
  }).strict().default({}),
  /** Documents uploaded through the files API (stored in data/collections/<collection id>). */
  uploads: z.object({
    maxFileSizeMb: z.number().positive().max(1024).default(50),
  }).strict().default({}),
}).strict().superRefine((value, ctx) => {
  if (value.collectionDefaults.chunkOverlap >= value.collectionDefaults.chunkSize) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["collectionDefaults", "chunkOverlap"],
      message: "chunkOverlap must be smaller than chunkSize",
    });
  }
});

export type RawConfig = z.infer<typeof configSchema>;
export type DistanceMetric = z.infer<typeof distanceMetricSchema>;

/** Reads the YAML config. A missing file means "use the defaults" ({}); other read errors still throw. */
export function readConfigFile(configPath = defaultConfigPath): unknown {
  if (!existsSync(configPath)) return {};
  try {
    return parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read config file at ${configPath}: ${message}`);
  }
}

/**
 * Settings removed in this version, with what replaces them. A config file that still has one fails with one message
 * that names them all (instead of zod's bare "Unrecognized key"); they are not translated.
 */
const REMOVED_CONFIG_KEYS: ReadonlyArray<{ path: [string, string]; replacement: string }> = [
  { path: ["limits", "maxConcurrentEmbeddings"], replacement: "nothing: searches are queued and merged per embedding model; bound the wait with limits.queueTimeoutMs" },
  { path: ["limits", "maxConcurrentGenerations"], replacement: "the chat service's maxParallelRequests (RAG_CHAT_MAX_PARALLEL_REQUESTS / chat.maxParallelRequests for the server one)" },
  { path: ["limits", "maxConcurrentDocumentBatches"], replacement: "the embedding service's maxParallelRequests (RAG_EMBEDDING_MAX_PARALLEL_REQUESTS / embedding.maxParallelRequests for the server one)" },
  { path: ["rateLimit", "enabled"], replacement: "rateLimit.maxRequestsPerMinute (0 = off)" },
  { path: ["rateLimit", "windowMs"], replacement: "rateLimit.maxRequestsPerMinute (the window is always one minute)" },
  { path: ["rateLimit", "maxRequestsPerWindow"], replacement: "rateLimit.maxRequestsPerMinute" },
  { path: ["observability", "includeDebugTimings"], replacement: "nothing: every retrieve and query response has timings" },
  { path: ["collectionDefaults", "ozelgeDataPath"], replacement: "nothing (removed)" },
  { path: ["collectionDefaults", "indexSampleSize"], replacement: "nothing (removed)" },
  { path: ["collectionDefaults", "sourcePath"], replacement: "nothing: every collection's documents are uploaded (data/collections/<collection id>)" },
];

function removedConfigKeysIn(rawConfig: unknown): string[] {
  if (!rawConfig || typeof rawConfig !== "object") return [];
  const found: string[] = [];
  for (const { path: [section, key], replacement } of REMOVED_CONFIG_KEYS) {
    const sectionValue = (rawConfig as Record<string, unknown>)[section];
    if (sectionValue && typeof sectionValue === "object" && Object.hasOwn(sectionValue, key)) {
      found.push(`- ${section}.${key}: removed; use ${replacement}`);
    }
  }
  return found;
}

export function parseConfig(rawConfig: unknown, configPath = defaultConfigPath): RawConfig {
  const removed = removedConfigKeysIn(rawConfig);
  if (removed.length > 0) {
    throw new Error(
      `Invalid config file at ${configPath}: it has settings that this version removed:\n${removed.join("\n")}\n`
      + "Delete them (see docs/README.md, \"Changed in this version\").",
    );
  }
  const parsedConfig = configSchema.safeParse(rawConfig);

  if (!parsedConfig.success) {
    throw new Error(
      `Invalid config file at ${configPath}:\n${parsedConfig.error.issues
        .map((issue) => `- ${issue.path.join(".") || "root"}: ${issue.message}`)
        .join("\n")}`,
    );
  }

  return parsedConfig.data;
}

export type ApiKeySource = "env" | "file" | "none";

export interface ResolveConfigOptions {
  env?: NodeJS.ProcessEnv;
  /** Where onboarding stores the chat API key; relative to cwd. */
  chatApiKeyFilePath?: string;
  /** Where onboarding stores the embedding API key; relative to cwd. */
  embeddingApiKeyFilePath?: string;
  /**
   * Onboarding only: the API key the user just entered (string) or removed (null), used before the
   * secret file is written. Overrides the env var and the file.
   */
  chatApiKeyOverride?: string | null;
  embeddingApiKeyOverride?: string | null;
  /** The config file as read (before env overrides), to tell "config" from "default" in settingSources. */
  fileConfig?: unknown;
}

/**
 * Resolves an API key: an onboarding override first, then the env var, then the local secret file.
 * Keys are never read from or written to the YAML config.
 */
function resolveApiKey(input: {
  override: string | null | undefined;
  env: NodeJS.ProcessEnv;
  envVar: string;
  filePath: string;
  label: string;
  cwd: string;
}): { apiKey: string | undefined; apiKeySource: ApiKeySource } {
  if (input.override !== undefined) {
    const apiKey = input.override?.trim() || undefined;
    return { apiKey, apiKeySource: apiKey ? "file" : "none" };
  }

  const envKey = input.env[input.envVar]?.trim() ?? "";
  const fileKey = envKey ? "" : readSecretFile(input.filePath, input.label, input.cwd);
  return {
    apiKey: envKey || fileKey || undefined,
    apiKeySource: envKey ? "env" : fileKey ? "file" : "none",
  };
}

/**
 * Resolves the optional chat LLM. The API key comes from RAG_CHAT_API_KEY, else from the local secret
 * file written by onboarding; it is never read from or written to the YAML config.
 */
function resolveChatConfig(rawChat: RawConfig["chat"], cwd: string, options: ResolveConfigOptions) {
  const baseUrl = (rawChat?.baseUrl ?? "").replace(/\/+$/, "");
  const model = rawChat?.model ?? "";
  const { apiKey, apiKeySource } = resolveApiKey({
    override: options.chatApiKeyOverride,
    env: options.env ?? process.env,
    envVar: "RAG_CHAT_API_KEY",
    filePath: options.chatApiKeyFilePath ?? defaultChatApiKeyFilePath,
    label: "chat API key",
    cwd,
  });

  return {
    enabled: baseUrl !== "" && model !== "",
    baseUrl,
    model,
    apiKey,
    apiKeySource,
    /** Answers the server chat LLM generates at once; more wait in RAGStation's queue. */
    maxParallelRequests: rawChat?.maxParallelRequests ?? 1,
    temperature: rawChat?.temperature,
    maxTokens: rawChat?.maxTokens,
    maxContextTokens: rawChat?.maxContextTokens,
  };
}

export type ChatConfig = ReturnType<typeof resolveChatConfig>;

/** Resolves the embedding defaults for new collections and the openai-compatible connection. */
function resolveEmbeddingConfig(rawEmbedding: RawConfig["embedding"], cwd: string, options: ResolveConfigOptions) {
  const baseUrl = rawEmbedding.baseUrl.replace(/\/+$/, "");
  const { apiKey, apiKeySource } = resolveApiKey({
    override: options.embeddingApiKeyOverride,
    env: options.env ?? process.env,
    envVar: "RAG_EMBEDDING_API_KEY",
    filePath: options.embeddingApiKeyFilePath ?? defaultEmbeddingApiKeyFilePath,
    label: "embedding API key",
    cwd,
  });

  return {
    /** Default provider for NEW collections. */
    provider: rawEmbedding.provider as EmbeddingProvider,
    /** Default model for NEW collections. */
    model: rawEmbedding.model,
    /** The openai-compatible API, shared by every collection that uses that provider. Empty = not configured. */
    baseUrl,
    apiKey,
    apiKeySource,
    /** Where built-in models are downloaded and cached. */
    cacheDir: path.resolve(cwd, rawEmbedding.cacheDir),
    /** onnxruntime intra-op threads of the built-in model, resolved (embedding.builtinThreads 0 = automatic). */
    builtinThreads: resolveBuiltinThreads(rawEmbedding.builtinThreads, availableCpus()),
    /** Index calls in flight at once on the server embedding service. */
    maxParallelRequests: rawEmbedding.maxParallelRequests,
  };
}

export type EmbeddingConfig = ReturnType<typeof resolveEmbeddingConfig>;

export function resolveConfig(
  rawConfig: RawConfig,
  configPath = defaultConfigPath,
  cwd = process.cwd(),
  options: ResolveConfigOptions = {},
) {
  const collectionDefaults = {
    distanceMetric: rawConfig.collectionDefaults.distanceMetric,
    chunkSize: rawConfig.collectionDefaults.chunkSize,
    chunkOverlap: rawConfig.collectionDefaults.chunkOverlap,
    retrievalK: rawConfig.collectionDefaults.retrievalK,
    retrievalDistanceThreshold: rawConfig.collectionDefaults.retrievalDistanceThreshold,
    timeoutMs: rawConfig.collectionDefaults.timeoutMs,
  };

  return {
    configPath,
    /** Folder that relative paths resolve against and that stored paths are made relative to. */
    projectRoot: cwd,
    port: rawConfig.server.port,
    /** "" or the server's public address without a trailing slash. */
    publicBaseUrl: rawConfig.server.publicBaseUrl.replace(/\/+$/, ""),
    requireAccessKey: rawConfig.ragApi.requireAccessKey,
    /** Where the public API settings come from (GET /v1/admin/server-info). */
    publicApiSources: resolvePublicApiSources(options.fileConfig, options.env ?? process.env),
    registryPath: path.resolve(cwd, rawConfig.registry.path),
    chromaUrl: rawConfig.chroma.url,
    embedding: resolveEmbeddingConfig(rawConfig.embedding, cwd, options),
    chat: resolveChatConfig(rawConfig.chat, cwd, options),
    collectionDefaults,
    chunkSize: collectionDefaults.chunkSize,
    chunkOverlap: collectionDefaults.chunkOverlap,
    retrievalK: collectionDefaults.retrievalK,
    retrievalDistanceThreshold: collectionDefaults.retrievalDistanceThreshold,
    chromaDistanceMetric: collectionDefaults.distanceMetric,
    readyTimeoutMs: rawConfig.readiness.timeoutMs,
    readyEmbedProbeText: rawConfig.readiness.embeddingProbeText,
    readyChatProbeText: rawConfig.readiness.chatProbeText,
    ragTimeoutMs: collectionDefaults.timeoutMs,
    cleanupRetentionMs: rawConfig.cleanup?.retentionMs ?? 3600000,
    /**
     * Longest wait of a retrieve/query in a queue: the embedding model's (not a first model load) or a chat service's;
     * ragTimeoutMs bounds the work itself.
     */
    queueTimeoutMs: rawConfig.limits?.queueTimeoutMs ?? 30000,
    maxConcurrentIndexJobs: rawConfig.limits?.maxConcurrentIndexJobs ?? 2,
    /** rateLimit.maxRequestsPerMinute: 0 turns the limiter off; the window is always one minute. */
    rateLimitEnabled: (rawConfig.rateLimit?.maxRequestsPerMinute ?? 60) > 0,
    rateLimitWindowMs: 60000,
    rateLimitMaxRequestsPerWindow: rawConfig.rateLimit?.maxRequestsPerMinute ?? 60,
    /** Where each server-wide setting comes from (GET /v1/admin/server-info). */
    settingSources: resolveSettingSources(options.fileConfig, options.env ?? process.env),
    adminAuth: rawConfig.adminAuth ?? defaultAdminAuthConfig,
    /** null: operational logs (and the audit log) are kept forever. */
    logRetentionDays: rawConfig.observability?.logRetentionDays ?? null,
    sampleCollectionEnabled: rawConfig.sampleCollection.enabled,
    /** Every collection's uploaded documents live in `<uploadsDir>/<collection id>`. */
    uploadsDir: path.resolve(cwd, UPLOADS_DIR),
    uploadMaxFileSizeBytes: Math.round(rawConfig.uploads.maxFileSizeMb * 1024 * 1024),
  };
}

export type ResolvedConfig = ReturnType<typeof resolveConfig>;

/** Root folder for uploaded documents, relative to the project root (inside the Docker data mount). */
export const UPLOADS_DIR = "data/collections";

/**
 * Environment variables that override config file values at runtime (Docker, CI, other machines).
 * They are applied only when the server/CLI loads its config, never written back by onboarding.
 */
export const CONFIG_ENV_OVERRIDES = [
  { env: "RAG_PORT", path: ["server", "port"], type: "integer" },
  { env: "RAG_PUBLIC_BASE_URL", path: ["server", "publicBaseUrl"], type: "string" },
  { env: "RAG_REQUIRE_ACCESS_KEY", path: ["ragApi", "requireAccessKey"], type: "boolean" },
  { env: "RAG_REGISTRY_PATH", path: ["registry", "path"], type: "string" },
  { env: "RAG_CHROMA_URL", path: ["chroma", "url"], type: "string" },
  { env: "RAG_EMBEDDING_PROVIDER", path: ["embedding", "provider"], type: "string" },
  { env: "RAG_EMBEDDING_MODEL", path: ["embedding", "model"], type: "string" },
  { env: "RAG_EMBEDDING_BASE_URL", path: ["embedding", "baseUrl"], type: "string" },
  { env: "RAG_EMBEDDING_CACHE_DIR", path: ["embedding", "cacheDir"], type: "string" },
  { env: "RAG_EMBEDDING_BUILTIN_THREADS", path: ["embedding", "builtinThreads"], type: "integer" },
  { env: "RAG_EMBEDDING_MAX_PARALLEL_REQUESTS", path: ["embedding", "maxParallelRequests"], type: "integer" },
  { env: "RAG_CHAT_BASE_URL", path: ["chat", "baseUrl"], type: "string" },
  { env: "RAG_CHAT_MODEL", path: ["chat", "model"], type: "string" },
  { env: "RAG_CHAT_MAX_PARALLEL_REQUESTS", path: ["chat", "maxParallelRequests"], type: "integer" },
  { env: "RAG_QUEUE_TIMEOUT_MS", path: ["limits", "queueTimeoutMs"], type: "integer" },
  { env: "RAG_MAX_CONCURRENT_INDEX_JOBS", path: ["limits", "maxConcurrentIndexJobs"], type: "integer" },
  { env: "RAG_RATE_LIMIT_PER_MINUTE", path: ["rateLimit", "maxRequestsPerMinute"], type: "integer" },
  { env: "RAG_SAMPLE_COLLECTION", path: ["sampleCollection", "enabled"], type: "boolean" },
] as const;

export function applyConfigEnvOverrides(rawConfig: unknown, env: NodeJS.ProcessEnv = process.env): unknown {
  if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) return rawConfig;
  const result = structuredClone(rawConfig) as Record<string, unknown>;

  for (const override of CONFIG_ENV_OVERRIDES) {
    const rawValue = env[override.env]?.trim();
    if (!rawValue) continue;

    let value: unknown = rawValue;
    if (override.type === "integer") {
      value = Number(rawValue);
      if (!Number.isInteger(value)) {
        throw new Error(`Invalid ${override.env}: expected an integer, got "${rawValue}".`);
      }
    } else if (override.type === "boolean") {
      const normalized = rawValue.toLowerCase();
      if (normalized !== "true" && normalized !== "false") {
        throw new Error(`Invalid ${override.env}: expected true or false, got "${rawValue}".`);
      }
      value = normalized === "true";
    }

    const [section, key] = override.path;
    const current = result[section];
    const sectionValue = current && typeof current === "object" && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
    sectionValue[key] = value;
    result[section] = sectionValue;
  }

  return result;
}

export function loadConfig(configPath = defaultConfigPath, env: NodeJS.ProcessEnv = process.env): ResolvedConfig {
  const rawConfig = readConfigFile(configPath);
  return resolveConfig(
    parseConfig(applyConfigEnvOverrides(rawConfig, env), configPath),
    path.resolve(configPath),
    process.cwd(),
    { env, fileConfig: rawConfig },
  );
}

/**
 * Settings that shape concurrency for every tenant. They are set by whoever runs the server (.env or the config
 * file) and shown read-only in the API and the admin panel; a tenant admin cannot change them. The two
 * maxParallelRequests are those of the read-only "server" embedding and chat services.
 */
export const SERVER_WIDE_SETTINGS = [
  { key: "queueTimeoutMs", path: ["limits", "queueTimeoutMs"], env: "RAG_QUEUE_TIMEOUT_MS" },
  { key: "maxConcurrentIndexJobs", path: ["limits", "maxConcurrentIndexJobs"], env: "RAG_MAX_CONCURRENT_INDEX_JOBS" },
  { key: "builtinThreads", path: ["embedding", "builtinThreads"], env: "RAG_EMBEDDING_BUILTIN_THREADS" },
  { key: "rateLimitPerMinute", path: ["rateLimit", "maxRequestsPerMinute"], env: "RAG_RATE_LIMIT_PER_MINUTE" },
  { key: "serverEmbeddingMaxParallelRequests", path: ["embedding", "maxParallelRequests"], env: "RAG_EMBEDDING_MAX_PARALLEL_REQUESTS" },
  { key: "serverChatMaxParallelRequests", path: ["chat", "maxParallelRequests"], env: "RAG_CHAT_MAX_PARALLEL_REQUESTS" },
] as const;

export type ServerWideSettingKey = (typeof SERVER_WIDE_SETTINGS)[number]["key"];
export type SettingSource = "default" | "config" | "env";

/** env when the variable is set (non-empty), else config when the file has the key, else default. */
function settingSource(fileConfig: unknown, env: NodeJS.ProcessEnv, settingPath: readonly [string, string], envName: string): SettingSource {
  const [section, key] = settingPath;
  const sectionValue = fileConfig && typeof fileConfig === "object" ? (fileConfig as Record<string, unknown>)[section] : undefined;
  const inFile = Boolean(sectionValue && typeof sectionValue === "object" && key in (sectionValue as Record<string, unknown>));
  return env[envName]?.trim() ? "env" : inFile ? "config" : "default";
}

export function resolveSettingSources(fileConfig: unknown, env: NodeJS.ProcessEnv): Record<ServerWideSettingKey, SettingSource> {
  const sources = {} as Record<ServerWideSettingKey, SettingSource>;
  for (const setting of SERVER_WIDE_SETTINGS) {
    sources[setting.key] = settingSource(fileConfig, env, setting.path, setting.env);
  }
  return sources;
}

/** The public RAG API settings, shown read-only in GET /v1/admin/server-info (publicApi). */
export const PUBLIC_API_SETTINGS = [
  { key: "requireAccessKey", path: ["ragApi", "requireAccessKey"], env: "RAG_REQUIRE_ACCESS_KEY" },
  { key: "publicBaseUrl", path: ["server", "publicBaseUrl"], env: "RAG_PUBLIC_BASE_URL" },
] as const;

export type PublicApiSettingKey = (typeof PUBLIC_API_SETTINGS)[number]["key"];

function resolvePublicApiSources(fileConfig: unknown, env: NodeJS.ProcessEnv): Record<PublicApiSettingKey, SettingSource> {
  const sources = {} as Record<PublicApiSettingKey, SettingSource>;
  for (const setting of PUBLIC_API_SETTINGS) {
    sources[setting.key] = settingSource(fileConfig, env, setting.path, setting.env);
  }
  return sources;
}

export async function writeConfigFile(
  rawConfig: RawConfig,
  configPath = defaultConfigPath,
): Promise<void> {
  await writeFile(configPath, stringify(rawConfig), "utf8");
}

export const config = loadConfig();
