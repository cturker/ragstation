# Configuration

Every setting has a default, so the config file is optional. Settings come from three places, later ones winning:

1. Built-in defaults (listed below).
2. The YAML file [config/rag.config.yaml](../config/rag.config.yaml) (or the path in `RAG_CONFIG_PATH`). The shipped file lists every setting with its default value and a comment (a test keeps it equal to the schema defaults). If the file does not exist, the defaults are used and the server logs `No config file at ...`.
3. Environment variables `RAG_*` (in Docker: the `.env` file next to `docker-compose.yml`). They are applied when the server or a CLI loads its config and are never written back to the YAML.

The config is read at startup; restart the server after changing it (`docker compose restart backend`, or restart `npm run dev`). Unknown keys stop the server with an error. A key that an earlier version had and this one removed stops it too, with a message naming the replacement (see [Changed in this version](./README.md#changed-in-this-version)).

## Settings and defaults

```yaml
server:
  port: 3010
  publicBaseUrl: ""                 # the address clients reach the server at (code samples, own pages); "" = each request's
registry:
  path: data/registry.sqlite        # collections, jobs, logs (SQLite)
chroma:
  url: http://localhost:8000        # in Docker overridden to http://chroma:8000
embedding:                          # default for NEW collections; each collection keeps its own
  provider: builtin                 # builtin | openai-compatible
  model: onnx-community/embeddinggemma-2-ONNX
  baseUrl: ""                       # openai-compatible API, e.g. http://localhost:11434/v1
  cacheDir: models                  # where the built-in model is downloaded
  builtinThreads: 0                 # onnxruntime threads of the built-in model; 0 = automatic (half of the available CPUs, 1 to 8; a container's CPU limit, cgroup v1 or v2, counts)
  maxParallelRequests: 1            # index calls the baseUrl ("server") service handles at once
chat:                               # optional server chat LLM; empty = none (see Chat services below)
  baseUrl: ""
  model: ""
  maxParallelRequests: 1            # answers that LLM server generates at once (see "Answer generation and the LLM")
  # temperature, maxTokens: not sent unless set here (provider defaults apply)
  # maxContextTokens: cap on the retrieved context sent to the model
collectionDefaults:                 # defaults for new collections (their documents are uploaded, see below)
  distanceMetric: l2                # l2 | cosine | ip
  chunkSize: 500                    # characters
  chunkOverlap: 200                 # must be smaller than chunkSize
  retrievalK: 5                     # results per search, 1-50
  retrievalDistanceThreshold: 1.2   # chunks farther than this are dropped
  timeoutMs: 180000                 # per step of a retrieve/query (Chroma check, embedding, search, answer)
readiness:
  timeoutMs: 30000
  embeddingProbeText: Hello         # onboarding's test embedding
  chatProbeText: Reply with one short sentence.
cleanup:
  retentionMs: 3600000              # how long retired indexes are kept before deletion (at least 300000 = 5 min)
limits:                             # server-wide: they apply to every tenant
  queueTimeoutMs: 30000             # longest wait in a queue (embedding model, not a first model load; or a chat service): 503 MODEL_BACKPRESSURE + Retry-After
  maxConcurrentIndexJobs: 2         # index jobs running at once; more wait in a queue (status queued)
rateLimit:
  maxRequestsPerMinute: 60          # per tenant, user, collection and operation (query, retrieve, reindex); 0 = off
adminAuth:
  enabled: false                    # see docs/admin_auth.md
observability:
  logRetentionDays: null            # delete operational log entries older than N days (also the audit log!); null = keep all
sampleCollection:
  enabled: true                     # create and index "Sample documents" on the very first start
uploads:
  maxFileSizeMb: 50                 # per file uploaded through the files API (stored in data/collections/<id>)
```

`embedding.builtinThreads` sets how many CPU threads the built-in model uses for one inference call (onnxruntime intra-op threads). `0` (default) means automatic: half of the available CPUs, at least 1 and at most 8 (6 on a 12-thread machine). In a container the CPU limit counts (cgroup v2 `cpu.max` or cgroup v1 `cpu.cfs_quota_us`/`cpu.cfs_period_us`, so `--cpus 2` gives 1 thread); without a limit, or on Windows and macOS, it is the machine's CPU count. Without a limit onnxruntime uses every core, which competes with the HTTP thread, the document parsing worker and Chroma; searches became markedly slower when other programs loaded the CPU (observed, not measured on its own). A number above 0 is used as given; it is read when the model starts, so a change needs a restart. The effective value is shown as `threads` in `GET /v1/admin/runtime`. It has no effect on the `openai-compatible` provider.

## Concurrency settings: who sets what

RAGStation serves many collections, users and jobs from one process. Its concurrency settings are of two kinds:

- **Server-wide** (they apply to every tenant): `limits.queueTimeoutMs`, `limits.maxConcurrentIndexJobs`, `embedding.builtinThreads` and `rateLimit.maxRequestsPerMinute`, plus the `maxParallelRequests` of the two read-only "server" services. Whoever runs the server sets them in `.env` (variables below) or this file, then restarts. `GET /v1/admin/server-info` → `limits` and the admin panel (**Health** → **Settings**) show each value, where it comes from (`default`, `config` or `env`) and its variable; a tenant admin cannot change them there.
- **Per service** (`maxParallelRequests`, 1 to 64, default 1): how many requests an external embedding or chat service really handles at once. The admin who adds the service sets it in the panel (**Embedding services**, **Chat services**) or with `POST` / `PATCH /v1/admin/embedding-services` and `/v1/admin/chat-services`; a change applies to the next request, without a restart. RAGStation cannot check the value: with 1 (the default), extra requests wait in RAGStation's queue, where the wait is visible and bounded by `limits.queueTimeoutMs`; a value higher than the service really handles moves the wait into the service, where RAGStation cannot see it. For an embedding service it is the number of indexing calls at once, also within a single index job (the merged search call always goes beside them, so searches never wait behind indexing on an external service); for a chat service, the number of answers generated at once. The built-in model has no such setting: it runs one call at a time with `embedding.builtinThreads` CPU threads.

Searches that wait for the same embedding model are embedded together, up to 16 in one call; there is no separate limit on searches: the queue, `limits.queueTimeoutMs` and the rate limit bound them.

### Answer generation and the LLM

RAGStation manages retrieval for many collections, users and jobs itself. Answer generation (query) runs on the LLM server you connect; that server decides how many answers are generated at once and how fast. RAGStation sends up to the chat service's `maxParallelRequests` requests at once, keeps the rest in its own queue and reports the wait (`generation_queued`, `generationQueueMs`). Waiting inside the LLM server is not visible to RAGStation and counts as `generationMs`. Set the chat service's `maxParallelRequests` to what that LLM server really handles (for Ollama `OLLAMA_NUM_PARALLEL`; for a cloud API, its concurrency limit). `GET /v1/admin/server-info` returns this statement as `limits.generation.note`, so clients can show it.

## Services

The `embedding.baseUrl` service (`RAG_EMBEDDING_BASE_URL`, key `RAG_EMBEDDING_API_KEY`) is the **server** embedding service. More embedding services can be added at runtime in the admin panel (**Embedding services**) or with `/v1/admin/embedding-services`, without editing files or restarting; they are stored in the registry, per tenant, and the server one is listed there read-only. See the README, Level 5.

The `chat` section (`RAG_CHAT_BASE_URL` + `RAG_CHAT_MODEL`, key `RAG_CHAT_API_KEY`) is the **server** chat LLM. Chat services can be added at runtime in the admin panel (**Chat services**) or with `/v1/admin/chat-services`, and each tenant chooses the service and model that answer `/query` with `PUT /v1/admin/chat-settings`. Which one answers: the tenant's choice, else the server chat LLM, else none (retrieve-only). `temperature`, `maxTokens` and `maxContextTokens` stay here and apply to every chat service. See the README, Level 4.

API keys are never stored in the YAML: the chat key comes from `RAG_CHAT_API_KEY` or `.local/rag_chat_api_key.secret`, the embedding key from `RAG_EMBEDDING_API_KEY` or `.local/rag_embedding_api_key.secret`, and the admin session secret from `RAG_ADMIN_SESSION_SECRET` or `.local/rag_admin_session.secret`. They are redacted from errors and never returned by the API.

## Environment variables

| Variable | Overrides |
| -------- | --------- |
| `RAG_CONFIG_PATH` | Config file location (default `config/rag.config.yaml`) |
| `RAG_PORT` | `server.port` |
| `RAG_PUBLIC_BASE_URL` | `server.publicBaseUrl`: the address apps and websites reach the server at, e.g. `https://rag.example.com` behind a proxy (http or https, no query) |
| `RAG_REQUIRE_ACCESS_KEY` | `ragApi.requireAccessKey` (`true` / `false`): every `/v1/rag` request needs a collection access key or an admin session; needs admin auth enabled (only possible in the config file), otherwise the server does not start |
| `RAG_REGISTRY_PATH` | `registry.path` |
| `RAG_CHROMA_URL` | `chroma.url` (`http://chroma:8000` in Docker) |
| `RAG_EMBEDDING_PROVIDER` | `embedding.provider` (`builtin` or `openai-compatible`) |
| `RAG_EMBEDDING_MODEL` | `embedding.model` |
| `RAG_EMBEDDING_BASE_URL` | `embedding.baseUrl` |
| `RAG_EMBEDDING_CACHE_DIR` | `embedding.cacheDir` |
| `RAG_EMBEDDING_BUILTIN_THREADS` | `embedding.builtinThreads` (integer, `0` = automatic) |
| `RAG_EMBEDDING_MAX_PARALLEL_REQUESTS` | `embedding.maxParallelRequests`: index calls the server embedding service handles at once (1 to 64) |
| `RAG_EMBEDDING_API_KEY` | Embedding API key (instead of `.local/rag_embedding_api_key.secret`) |
| `RAG_CHAT_BASE_URL` | `chat.baseUrl` (empty = retrieve-only) |
| `RAG_CHAT_MODEL` | `chat.model` |
| `RAG_CHAT_MAX_PARALLEL_REQUESTS` | `chat.maxParallelRequests`: answers the server chat LLM generates at once (1 to 64) |
| `RAG_QUEUE_TIMEOUT_MS` | `limits.queueTimeoutMs` |
| `RAG_MAX_CONCURRENT_INDEX_JOBS` | `limits.maxConcurrentIndexJobs` |
| `RAG_RATE_LIMIT_PER_MINUTE` | `rateLimit.maxRequestsPerMinute` (`0` = off) |
| `RAG_CHAT_API_KEY` | Chat API key (instead of `.local/rag_chat_api_key.secret`) |
| `RAG_SAMPLE_COLLECTION` | `sampleCollection.enabled` (`true` / `false`) |
| `RAG_ADMIN_SESSION_SECRET` | Admin session secret (instead of `.local/rag_admin_session.secret`) |

Docker-only variables (read by `docker-compose.yml`): `BACKEND_HOST_PORT` (default `3010`) and `CHROMA_HOST_PORT` (default `8000`).

An empty environment variable does not override the file. Inside a container, `localhost` is the container itself: use `host.docker.internal` for services running on your computer.

## Using collections from apps and websites

- `ragApi.requireAccessKey` (default `false`): with `true`, every request to the public RAG API (`/v1/rag`) needs a **collection access key** (`Authorization: Bearer <key>`) or an admin session; `GET /ready` then shows its tenant details only to admin sessions. It needs `adminAuth.enabled: true` (with an open admin API anyone could create a key), otherwise the server stops at startup with a message. Admin auth can only be turned on in the config file: with Docker, mount `./config/rag.config.yaml` with its users, then set `RAG_REQUIRE_ACCESS_KEY=true`.
- With `false`, requests without a key still use the `x-tenant-id` header, so anyone who can reach the server can read any tenant's collections. Fine on your own computer or a closed network; turn it on before a server is reachable from the internet. Pages of other websites need a key either way.
- `server.publicBaseUrl` (default `""`): the address clients use, written into the generated code (`GET /v1/admin/collections/:id/snippets`) and used to recognise the server's own pages (CORS). Empty: taken from each request's `Host` header, which behind a proxy or a domain may be the wrong one.
- Access keys are created per collection by admins (admin panel: **Use in your app**). See [Access keys](./user_api_endpoints.md#access-keys-websites-and-cors).

## Onboarding (`npm run onboard`)

Onboarding is the interactive way to write the config when you run the backend without Docker. Press Enter to keep the current value.

By default it asks only the main choices:

- the embedding provider for new collections (and, for `openai-compatible`, the base URL, model and API key); an external service is checked and runs one test embedding, a built-in model is only reported (it downloads on the first indexing)
- whether to enable a chat model for answer generation (and its base URL, model, API key and `chat.maxParallelRequests`: how many answers that LLM server generates at once; RAGStation cannot check it); it is checked and answers one test prompt
- whether to enable admin auth (session secret, first admin user and password; only a scrypt hash of the password is saved)

Every other setting is kept. Flags:

- `--advanced` asks every setting (port, registry path, Chroma URL, collection defaults, readiness, cleanup, limits, rate limiting)
- `--yes` skips the questions and only runs the checks against the existing config
- `--dry-run` or `--no-write` asks the questions and runs the checks without writing the config
- `--config <path>` uses a different config file

It writes [config/rag.config.yaml](../config/rag.config.yaml) (keeping the previous version as `config/rag.config.yaml.bak`, which git ignores; the rewritten file has no comments), analyzes the default source folder, and checks Chroma, the embedding and the chat model. If something is missing it prints `Config saved; fix these before indexing:` with a one-line fix for each problem; the config is already saved, so you do not need to rerun it after fixing the problem.

It does not create, edit, index or monitor collections (use the admin panel or the admin API), and it does not create the SQLite registry (the server does that on startup).

## Running on another machine

Paths inside the project are stored relative to the project root (for example `registry.path: data/registry.sqlite`), so you can clone or move the repo anywhere and run it from the project root. Collections store no paths: each one's uploaded documents are in `data/collections/<collection id>`, worked out from the id.
