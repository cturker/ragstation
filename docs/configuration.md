# Configuration

One server serves one organisation: the admin is the server's owner. Settings live in two places, with one rule: **`.env` is the machine; the admin panel is everything else.**

1. **`.env`** (or the process environment): the machine the server runs on (port, Chroma address, folders, CPU threads). Set once at install, read at start; a change needs a restart. Every variable is optional.
2. **The admin panel** (**Settings**, **Users**, **Embedding services**, **Chat services**, **Use in your app**): everything else. It is stored in the registry (`data/registry.sqlite`) and applies at once, without a restart.

There is no config file. Every setting has a default, so a fresh server runs without any setup; the first start only asks you to create the first admin (see [admin_auth.md](./admin_auth.md)).

## The machine: `.env`

| Variable | Default | Meaning |
| -------- | ------- | ------- |
| `RAG_PORT` | `3010` | HTTP port of the backend |
| `RAG_REGISTRY_PATH` | `data/registry.sqlite` | SQLite registry: collections, jobs, users, settings, logs |
| `RAG_CHROMA_URL` | `http://localhost:8000` | Chroma address (`http://chroma:8000` in Docker, set by `docker-compose.yml`) |
| `RAG_EMBEDDING_CACHE_DIR` | `models` | Where the built-in embedding model is downloaded |
| `RAG_EMBEDDING_BUILTIN_THREADS` | `0` | CPU threads of the built-in model; `0` = automatic |
| `RAG_SAMPLE_COLLECTION` | `true` | `false` skips the "Sample documents" collection on the very first start |

Docker-only variables, read by `docker-compose.yml`: `BACKEND_HOST_PORT` (default `3010`) and `CHROMA_HOST_PORT` (default `8000`).

An empty variable counts as unset. A relative path is resolved from the folder the server starts in (the project root for the npm scripts).

Where `.env` is read:

- **Docker**: the `.env` next to `docker-compose.yml`. [.env.example](../.env.example) lists the variables; copy it to `.env`, fill in what you need and run `docker compose up -d` again. Only `RAG_EMBEDDING_BUILTIN_THREADS`, `RAG_SAMPLE_COLLECTION` and the two host ports reach the server this way; `docker-compose.yml` sets `RAG_CHROMA_URL` itself, and `RAG_PORT`, `RAG_REGISTRY_PATH` and `RAG_EMBEDDING_CACHE_DIR` in `.env` are ignored under Docker. Inside a container, `localhost` is the container itself: use `host.docker.internal` for services running on your computer.
- **Without Docker**: `npm run dev`, `npm start`, `npm run index` and `npm run admin:reset-password` read a `.env` in the project folder (`--env-file-if-exists=.env`, Node 22.9 or newer). Without a `.env` file the defaults are used.

`RAG_EMBEDDING_BUILTIN_THREADS` sets how many CPU threads the built-in model uses for one inference call (onnxruntime intra-op threads). `0` means automatic (values up to 256 are accepted, a higher one stops the server): half of the available CPUs, at least 1 and at most 8 (6 on a 12-thread machine). In a container the CPU limit counts (cgroup v2 `cpu.max` or cgroup v1 `cpu.cfs_quota_us`/`cpu.cfs_period_us`, so `--cpus 2` gives 1 thread); without a limit, or on Windows and macOS, it is the machine's CPU count. Without a limit onnxruntime uses every core, which competes with the HTTP thread, the document parsing worker and Chroma. A number above 0 is used as given; it is read when the model starts, so a change needs a restart. The effective value is shown as `threads` in `GET /v1/admin/runtime` and as `builtinThreads` in `GET /v1/admin/server-info`. It has no effect on external (`openai-compatible`) embedding services.

## Everything else: the admin panel

**Settings** shows every setting by group with its description, unit, limits, default and who changed it last. Everyone who is signed in can read them; admins change them. Save only what changed, or reset one setting to its default. The values are checked as a whole (for example the chunk overlap must stay smaller than the chunk size) and apply at once; waiting index jobs start when you raise the limit of jobs at once. Changes are written to the audit log (`settings_update`, naming the changed settings).

API: `GET /v1/admin/settings` and `PUT /v1/admin/settings`, see [admin_api_endpoints.md](./admin_api_endpoints.md#server-settings).

| Group | Setting (key) | Default | Range / meaning |
| ----- | ------------- | ------- | --------------- |
| Apps & websites | Public address (`publicBaseUrl`) | empty | The address apps and websites reach the server at, e.g. `https://rag.example.com` behind a proxy; http or https, no query. Written into the code samples and used to recognise the server's own pages (CORS). Empty: the address of each request |
| Apps & websites | Public API needs an access key (`requireAccessKey`) | **on** | On: every `/v1/rag` request needs a collection access key or an admin session. Off: anyone who can reach the server reads every collection with just an `x-tenant-id` header |
| Load | Longest wait in a queue (`queueTimeoutMs`) | 30000 ms | 1000 to 600000. A search or an answer waits at most this long for its embedding model or chat service, then 503 `MODEL_BACKPRESSURE` with `Retry-After` |
| Load | Index jobs at once (`maxConcurrentIndexJobs`) | 2 | 1 to 32. More jobs wait (`queued`) |
| Load | Requests per minute (`rateLimitPerMinute`) | 60 | 0 to 100000; 0 turns the limit off. Per user, collection and operation; an access key has its own limit |
| Load | Step timeout (`stepTimeoutMs`) | 180000 ms | 1000 to 3600000. Each step of a search or an answer (embedding, search, generation) |
| Uploads | Largest file (`maxUploadFileSizeMb`) | 50 MB | 1 to 1024. Larger uploads: 413 `FILE_TOO_LARGE` |
| New collections | Chunk size (`chunkSize`) | 500 characters | 50 to 20000 |
| New collections | Chunk overlap (`chunkOverlap`) | 200 characters | 0 to 19999, smaller than the chunk size |
| New collections | Passages per search (`retrievalK`) | 5 | 1 to 50 |
| New collections | Distance threshold (`retrievalDistanceThreshold`) | 1.2 | 0 to 10; passages farther than this are left out |
| New collections | Distance metric (`distanceMetric`) | `l2` | `l2`, `cosine` or `ip`; fixed for a collection's index |
| Answers | Temperature (`temperature`) | empty | 0 to 2; empty = the model's default |
| Answers | Longest answer (`maxTokens`) | empty | 1 to 1000000; empty = the model's default |
| Answers | Most passage tokens sent (`maxContextTokens`) | empty | 100 to 10000000; empty = all retrieved passages |
| Housekeeping | Keep replaced indexes (`retiredIndexRetentionMinutes`) | 60 minutes | 5 to 10080. After a re-index the old index is kept this long, then deleted |
| Housekeeping | Keep log entries (`logRetentionDays`) | empty | 1 to 3650; older operational and audit log entries are deleted daily. Empty = keep all |

The "New collections" values are only what a new collection starts with; each collection keeps its own (change it in the collection's settings). The "Answers" values apply to every chat service. A stored value that is no longer valid (for example after an upgrade changed a range) is ignored with a log line and its default is used.

Other things managed in the panel, each with its own API:

- **Users** and the sign-in: [admin_auth.md](./admin_auth.md).
- **Embedding services** and **Chat services**: the connections to an embedding or chat API (Ollama, OpenAI, ...), with their API keys. Added at runtime, stored per tenant, no restart. The built-in model needs no service. Which service and model answer `/query` is chosen under **Chat services**.
- **Use in your app**: access keys and code samples for a collection.

API keys of services are stored in the registry, never returned by the API and redacted from errors.

## Concurrency settings: who sets what

RAGStation serves many collections, users and jobs from one process. Its concurrency settings are of three kinds:

- **Machine**: `RAG_EMBEDDING_BUILTIN_THREADS` (`.env`, restart). `GET /v1/admin/server-info` returns it as `builtinThreads`.
- **Server-wide, in Settings**: Longest wait in a queue, Index jobs at once, Requests per minute and Step timeout. They apply to every tenant and at once. Admins change them under **Settings** > **Load**.
- **Per service** (`maxParallelRequests`, 1 to 64, default 1): how many requests an external embedding or chat service really handles at once. The admin who adds the service sets it in the panel (**Embedding services**, **Chat services**) or with `POST` / `PATCH /v1/admin/embedding-services` and `/v1/admin/chat-services`; a change applies to the next request, without a restart. RAGStation cannot check the value: with 1 (the default), extra requests wait in RAGStation's queue, where the wait is visible and bounded by the queue wait setting; a value higher than the service really handles moves the wait into the service, where RAGStation cannot see it. For an embedding service it is the number of indexing calls at once, also within a single index job (the merged search call always goes beside them, so searches never wait behind indexing on an external service); for a chat service, the number of answers generated at once. The built-in model has no such setting: it runs one call at a time with the configured CPU threads.

Searches that wait for the same embedding model are embedded together, up to 16 in one call; there is no separate limit on searches: the queue, the queue wait and the rate limit bound them.

### Answer generation and the LLM

RAGStation manages retrieval for many collections, users and jobs itself. Answer generation (query) runs on the LLM server you connect; that server decides how many answers are generated at once and how fast. RAGStation sends up to the chat service's `maxParallelRequests` requests at once, keeps the rest in its own queue and reports the wait (`generation_queued`, `generationQueueMs`). Waiting inside the LLM server is not visible to RAGStation and counts as `generationMs`. Set the chat service's `maxParallelRequests` to what that LLM server really handles (for Ollama `OLLAMA_NUM_PARALLEL`; for a cloud API, its concurrency limit). `GET /v1/admin/server-info` returns this statement as `generation.note`, so clients can show it.

## Embedding and chat services

No embedding or chat service comes from `.env` any more. Add them in the admin panel (**Embedding services**, **Chat services**) or with `/v1/admin/embedding-services` and `/v1/admin/chat-services`.

- A new collection that names no embedding uses the built-in model. A new collection with the `openai-compatible` provider that names no service gets the tenant's only embedding service; with several services it is refused (400), with none 422 `EMBEDDING_PROVIDER_NOT_CONFIGURED`.
- `/query` answers only with the tenant's chat choice (`PUT /v1/admin/chat-settings`: a chat service and a model). Without a choice it returns 503 `CHAT_NOT_CONFIGURED`; `/retrieve` always works. `DELETE /v1/admin/chat-settings` turns answers off again. A chosen service that is deleted never falls back to another one.
- The embedding services list also shows a read-only `builtin` entry (models and the number of collections that use them), for visibility only.

See the README, Level 4 and Level 5.

## Using collections from apps and websites

- **Public API needs an access key** (default on): every request to the public RAG API (`/v1/rag`) needs a **collection access key** (`Authorization: Bearer <key>`) or an admin session; `GET /ready` then shows its tenant details only to admin sessions. Turning it off (Settings > Apps & websites) lets requests without a key use the `x-tenant-id` header, so anyone who can reach the server can read any tenant's collections: fine on your own computer or a closed network, not on the internet. Pages of other websites need a key either way. While it is off, the access key list and the code samples warn with `ACCESS_KEY_NOT_REQUIRED`.
- **Public address** (default empty): the address clients use, written into the generated code (`GET /v1/admin/collections/:id/snippets`) and used to recognise the server's own pages (CORS). Empty: taken from each request's `Host` header, which behind a proxy or a domain may be the wrong one. Set it under Settings > Apps & websites > Public address.
- Access keys are created per collection by admins (admin panel: **Use in your app**). See [Access keys](./user_api_endpoints.md#access-keys-websites-and-cors).

## Settings that moved or were removed

If a removed variable is still set (non-empty) or `config/rag.config.yaml` still exists, the server and `npm run index` stop at start with a list naming where each setting went. Remove the variable or the file, set the value in the panel where it applies, and start again. With Docker also remove the `./config` mount from `docker-compose.yml` if you added it. Note that the current `docker-compose.yml` passes only the machine variables into the container, so an old variable left in `.env` is not seen (and not reported) there: take the old values from `.env` and set them in the panel.

| Removed | Now |
| ------- | --- |
| `config/rag.config.yaml`, `RAG_CONFIG_PATH` | Nothing: there is no config file; settings are in the admin panel (Settings) |
| `RAG_PUBLIC_BASE_URL` | Settings > Apps & websites > Public address |
| `RAG_REQUIRE_ACCESS_KEY` | Settings > Apps & websites > Public API needs an access key (on by default) |
| `RAG_QUEUE_TIMEOUT_MS`, `RAG_MAX_CONCURRENT_INDEX_JOBS`, `RAG_RATE_LIMIT_PER_MINUTE` | Settings > Load |
| `RAG_EMBEDDING_PROVIDER`, `RAG_EMBEDDING_MODEL` | Nothing: new collections use the built-in model unless they name an embedding service |
| `RAG_EMBEDDING_BASE_URL`, `RAG_EMBEDDING_API_KEY` | Embedding services |
| `RAG_EMBEDDING_MAX_PARALLEL_REQUESTS` | Embedding services (each service's limit) |
| `RAG_CHAT_BASE_URL`, `RAG_CHAT_API_KEY` | Chat services |
| `RAG_CHAT_MODEL` | Chat services (choose a service and a model) |
| `RAG_CHAT_MAX_PARALLEL_REQUESTS` | Chat services (each service's limit) |
| `RAG_ADMIN_SESSION_SECRET` | Nothing: the session secret is made at every start (a restart signs everyone out) |

The `.local/*.secret` files (chat and embedding API keys, session secret) are not read any more. The settings of the old YAML (`adminAuth`, `readiness`, `chat.*`, `collectionDefaults`, `cleanup`, and so on) are gone; the ones that remain are in the Settings table above. `npm run onboard` and `npm run admin:hash-password` are gone: the first admin is created in the browser, and users are managed in the panel.

## Running on another machine

The registry stores no paths, so you can clone or move the repo anywhere and run it from the project root (relative machine paths from `.env` resolve from the folder the server starts in): each collection's uploaded documents are in `data/collections/<collection id>`, worked out from the id. To move a server, copy `data/` (registry and documents) and `models/`; users, settings, services and access keys travel inside the registry.
