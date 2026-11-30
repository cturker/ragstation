# RAGStation Documentation

This documentation set is written for both humans and coding agents that need to build against this backend without reverse-engineering the source code.

## Changed in this version

- **A PowerShell sample for Windows:** the code samples add `powershell` ("PowerShell (Windows)"): a script to paste into a PowerShell window (Windows PowerShell 5.1 and PowerShell 7), because the curl sample's bash quoting does not work in Windows' own shells. It sends the question as UTF-8, shows the API's error as `CODE: message` and, for written answers, falls back to the matching passages on `CHAT_NOT_CONFIGURED`.

- **Chat widget instead of the HTML chatbot:** the code sample `html-chatbot` (a whole page, `chatbot.html`) is now `chat-widget` (`chat-widget.html`): a chat box to paste into any page (Blogger's HTML/JavaScript gadget, a WordPress Custom HTML block, a site's HTML), with no `<html>`/`<body>`, the box drawn in its own shadow root (the page's theme cannot change it, its styles cannot change the page) and the script kept to it; it still works saved as a file. It shows the collection's description under its name, keeps a fixed height, and shows answers with safe Markdown (bold, italic, code, lists; built as DOM nodes, so nothing in an answer can run). The JavaScript sample is described as the developers' building block. API clients that asked for the `html-chatbot` id use `chat-widget`.
- **Why a search or an answer stopped:** a client that closed the connection is `499 CLIENT_CLOSED_REQUEST` in the log (nothing reaches it); RAGStation's step timeout and a cut by the model's service stay `503 MODEL_BACKPRESSURE` with their own message; `details.cause` (`client_closed`, `step_timeout`, `provider_timeout`) is in the error and the log entry.

This version keeps no backward compatibility with earlier ones. One organisation per server: the admin is the server's owner. Settings live in two places, with one rule: **`.env` is the machine; the admin panel is everything else.**

- **No config file:** `config/rag.config.yaml`, `RAG_CONFIG_PATH`, the `yaml` dependency, the Dockerfile copy and the `./config` compose mount are gone. If the file exists, or a removed environment variable is set (non-empty), the server and `npm run index` stop with a list that says where each setting went. `npm run onboard` is gone too; first-run setup happens in the admin panel.
- **`.env` keeps only the machine:** `RAG_PORT`, `RAG_REGISTRY_PATH`, `RAG_CHROMA_URL`, `RAG_EMBEDDING_CACHE_DIR`, `RAG_EMBEDDING_BUILTIN_THREADS`, `RAG_SAMPLE_COLLECTION`, plus the Docker-only `BACKEND_HOST_PORT` / `CHROMA_HOST_PORT`. `npm run dev`, `npm start`, `npm run index` and `npm run admin:reset-password` read a `.env` in the project folder (Node 22.9 or newer); Docker reads the one next to `docker-compose.yml`.
- **Removed environment variables** (an error when set): `RAG_CONFIG_PATH`, `RAG_PUBLIC_BASE_URL`, `RAG_REQUIRE_ACCESS_KEY`, `RAG_QUEUE_TIMEOUT_MS`, `RAG_MAX_CONCURRENT_INDEX_JOBS`, `RAG_RATE_LIMIT_PER_MINUTE`, `RAG_EMBEDDING_PROVIDER`, `RAG_EMBEDDING_MODEL`, `RAG_EMBEDDING_BASE_URL`, `RAG_EMBEDDING_API_KEY`, `RAG_EMBEDDING_MAX_PARALLEL_REQUESTS`, `RAG_CHAT_BASE_URL`, `RAG_CHAT_MODEL`, `RAG_CHAT_API_KEY`, `RAG_CHAT_MAX_PARALLEL_REQUESTS`, `RAG_ADMIN_SESSION_SECRET`. The `.local/*.secret` files (API keys, session secret) are not read any more. See [configuration.md](./configuration.md#settings-that-moved-or-were-removed).
- **Settings in the admin panel:** `GET /v1/admin/settings` (everyone signed in) and `PUT /v1/admin/settings` (`{ values: { key: value | null } }`, capability `manageSettings` for admins, action token; `null` = back to the default). Stored in the registry (`server_settings`), validated as a whole (the chunk overlap stays smaller than the chunk size), applied at once without a restart, audited as `settings_update` with `details.changedSettings`. Groups: Apps & websites (`publicBaseUrl`, `requireAccessKey`), Load (`queueTimeoutMs`, `maxConcurrentIndexJobs`, `rateLimitPerMinute`, `stepTimeoutMs`), Uploads (`maxUploadFileSizeMb`), New collections (`chunkSize`, `chunkOverlap`, `retrievalK`, `retrievalDistanceThreshold`, `distanceMetric`), Answers (`temperature`, `maxTokens`, `maxContextTokens`), Housekeeping (`retiredIndexRetentionMinutes`, `logRetentionDays`). **The public API now needs an access key by default** (`requireAccessKey` is on); an admin can turn it off. A stored value that is no longer valid falls back to its default with a log line.
- **`GET /v1/admin/server-info`:** `limits` and `publicApi` are gone. It has `generation: { note }` and `builtinThreads` (the machine value); `uploads.maxFileSizeBytes` follows the setting live.
- **No "server" services from the environment:** embedding and chat services are only added in the admin panel (**Embedding services**, **Chat services**). A new collection that names no embedding uses the built-in model; an `openai-compatible` one gets the tenant's only embedding service (several: `400`, none: `422 EMBEDDING_PROVIDER_NOT_CONFIGURED`). `/query` answers only with the tenant's chat choice (`PUT /v1/admin/chat-settings`), else `503 CHAT_NOT_CONFIGURED`; `DELETE /v1/admin/chat-settings` turns answers off. `GET /v1/admin/config/defaults` has no `chat` block and `modelDefaults` has no `embeddingServerConfigured`. `GET /ready` has no default-embedding check and no `embeddingProvider` / `embeddingModel` fields; `chatSource` is `tenant` or `none`. The embedding services list shows the read-only `builtin` entry plus the stored services. `embeddingServiceId: "server"` and `chatServiceId: "server"` no longer exist.
- **Admin sign-in is always on:** there is no auth-off mode (the `ADMIN_AUTH_OFF` warning and the `adminAuth` config section are gone). Users live in the registry. The first start prints a one-time setup code (`docker compose logs backend`); `GET/POST /v1/admin/setup` creates the first admin. Users are managed with `/v1/admin/users` (`manageUsers`, admins); everyone changes their own password with `PUT /v1/admin/account/password`. Sessions are checked against the user on every request; 10 failed sign-ins per client and username block that pair for 15 minutes (`429 RATE_LIMIT_EXCEEDED`); the session secret is random per process (a restart signs everyone out). `GET /v1/admin/auth/session` returns `{ authenticated, session, capabilities }` (no `enabled`). A lost password: `npm run admin:reset-password -- <username>`. Removed: `npm run admin:hash-password`. See [admin_auth.md](./admin_auth.md).
- **New capabilities and error codes:** `manageUsers`, `manageSettings` (admin role); `SETUP_DONE`, `SETUP_CODE_INVALID`, `USER_EXISTS`, `USER_NOT_FOUND`, `LAST_ADMIN`, `PASSWORD_INVALID`. New audit operations: `admin_setup`, `user_create`, `user_update`, `user_delete`, `password_change`, `settings_update`.
- **Warnings:** the access key and code sample warnings say where to change a setting: "Change it in the admin panel: Settings > Apps & websites > Public address". `ACCESS_KEY_NOT_REQUIRED` appears only when an admin turned the requirement off.

Earlier changes of this version:

- **Documents are always uploaded:** no collection reads a folder on the server any more. Every collection's documents are in `data/collections/<collection id>`, worked out from the id. (A folder path let an operator of one tenant index any readable server folder, another tenant's included, and read it through search.)
  - `sourcePath` is no longer accepted by `POST`/`PATCH /v1/admin/collections` and the validate routes (`400 INVALID_REQUEST_BODY`); `sourcePath` and `sourceKind` are gone from admin collection responses and from the index snapshots in `indexState`; `collectionDefaults.sourcePath` is gone from `GET /v1/admin/config/defaults`.
  - `GET /v1/admin/collections/:id/files` no longer has `sourceKind` or `writable`: every collection's documents can be uploaded and deleted. The `409 COLLECTION_FILES_READ_ONLY` error code and the `COLLECTION_SOURCE_FIXED` validation code are gone.
  - `GET /ready`: the `dataSource` field and the checks `INDEXING_SOURCE_READABLE/UNREADABLE` and `INDEXABLE_DOCUMENTS_PRESENT/NO_INDEXABLE_DOCUMENTS` are gone (an empty `data/` folder no longer marks the system "not ready to index").
  - A registry from the previous release loses its `source_path` and `source_kind` columns at startup. Collections that read a server folder now have an empty documents folder and show `reindex_required` (`documentsChanged: true`): their current index keeps answering until the next re-index, which asks for uploaded documents. Upload their files, or delete them.
  - The first-run sample collection copies the bundled sample files into its own folder.
- **Audit log:** creating a collection (`collection_create`), changing its settings (`collection_update`, with the names of the changed settings in `details.changedFields`) and cancelling a job (`job_cancel`) are recorded. Reading a job is no longer recorded: the `job` and `job_events` operations are gone.
- **Collection settings without documents:** `POST /v1/admin/collections/:id/validate` reports `NO_INDEXABLE_DOCUMENTS` as a warning, not a blocker, when the draft changes settings, so index settings can be saved before documents are uploaded. The check before a re-index (empty draft) still blocks.
- **Collection access keys (new):** apps and websites read a collection with a publishable key (`Authorization: Bearer rsk_...`; one collection, read only, allowed websites, its own request limit), managed with `/v1/admin/collections/:id/access-keys` and `/v1/admin/access-keys/:keyId` (capability `manageAccessKeys`, admins), and get ready-made code from `GET /v1/admin/collections/:id/snippets` (admin panel: **Use in your app**). New error codes `ACCESS_KEY_INVALID`, `ACCESS_KEY_REQUIRED`, `ACCESS_KEY_ORIGIN_NOT_ALLOWED`, `ACCESS_KEY_NOT_FOUND`.
  - **Changed behaviour:** with an access key, `retrieve` and `query` responses leave out `activeVersion` and the embedding and chat service and model fields (so these fields are no longer `required` in `RetrieveResponse` / `QueryResponse`). Paths are case-sensitive (`/V1/rag/...` or `/v1/rag/COLLECTIONS/...` is `404`), so no spelling of a path gets around the access checks. A `/v1/rag` request from a page of another website (an `Origin` that is not the server's own) without a key is refused (`403 ACCESS_KEY_REQUIRED`). Requests without an `Origin` (curl, apps) and the server's own pages work as before.
- **Public RAG API:** `k` (retrieve) and a collection's `retrievalK` are at most 50; a larger value is `400 INVALID_REQUEST_BODY`. Every response has an `X-Request-Id` header and no `X-Powered-By` header. `GET /v1/rag/collections/:id` and its `/ready` answer `403 COLLECTION_FORBIDDEN` / `404 COLLECTION_NOT_FOUND` like retrieve and query: the message names the collection and `details.collectionId` is set.
- **Registry:** a registry (`data/registry.sqlite`) from the previous release opens and gets this version's new columns at startup. Registries from much older versions (before per-collection embedding services) are no longer repaired: delete one and re-create the collections.
- **Responses:** `debug.latency` and the debug timings setting are gone. Every retrieve and query response has `timings`.
- **`GET /v1/admin/models`:** `providers["openai-compatible"]` is gone; the embedding services are in `embeddingServices`.
- **Embedding service:** an `openai-compatible` collection always names its service with `embeddingServiceId`, or gets the tenant's only service when it names none.
- **Error codes:** the `502 DISALLOWED_FALLBACK_ANSWER` error code is gone.
- **Retired indexes:** kept at least 5 minutes (`retiredIndexRetentionMinutes`, default 60), so a retired index is never deleted while searches that resolved it before a swap still run.
- **Concurrency:** searches are bounded by the embedding queue and the queue wait setting; each embedding and chat service has its own `maxParallelRequests` (API, admin panel). The rate limit is one number, *Requests per minute* (`0` = off).
- **`GET /ready`:** `operations.runtime.concurrency` is `{ queueTimeoutMs, maxConcurrentIndexJobs }`, and `operations.runtime.rateLimit` is `{ maxRequestsPerMinute }` (`0` = off).
- **`GET /v1/rag/collections/:collectionId/ready`:** `chromaCount` is `null` (it was `-1`) when the collection has no active index or it cannot be read.
- **Read routes of a collection without an active index:** `503 COLLECTION_INDEXING` only while an index job is queued or running; without one (never indexed, or its first job was cancelled or failed) they answer `404 COLLECTION_NOT_READY`. `details.jobStatus` is never `null` any more. A cancelled first job leaves the collection `creating` (not indexed yet), not `failed`.
- **`POST /v1/admin/collections/:id/reindex`:** the body is checked strictly: only `{ "mode": "auto" | "full" }` (or no body); an unknown field is `400 INVALID_REQUEST_BODY`.

New here? Start with the step-by-step guide in the [project README](../README.md). Running and configuring the backend:

- [configuration.md](./configuration.md): the two places for settings (`.env` for the machine, the admin panel for the rest), every setting with its default, and where removed settings went.
- [admin_auth.md](./admin_auth.md): sign-in (always on), the setup code, users, roles, sessions and action tokens.
- [concurrency.md](./concurrency.md): many collections, users and jobs on one server. What is guaranteed, what you can observe through the API, measured numbers and limits.
- [operations.md](./operations.md): readiness, rate limits, timings, concurrency model, index lifecycle and cleanup, scripts.

The rest of this folder is the API contract.

## Reading Order

1. [frontend_agent_handoff.md](./frontend_agent_handoff.md)
2. [user_api_endpoints.md](./user_api_endpoints.md)
3. [admin_api_endpoints.md](./admin_api_endpoints.md)
4. [http_workflows.md](./http_workflows.md)
5. [coding_agent_prompt_template.md](./coding_agent_prompt_template.md)
6. [frontend_acceptance_checklist.md](./frontend_acceptance_checklist.md)
7. [openapi.yaml](./openapi.yaml)

## Fast Integration Summary

- Use only versioned routes under `/v1/rag` and `/v1/admin`.
- Legacy `/rag/query` and `/rag/retrieve` routes intentionally return `404`.
- Treat `GET /v1/rag/collections/:collectionId/ready` as the capability gate for collection-specific UI state.
- Embedding services: `openai-compatible` collections use a connection from `/v1/admin/embedding-services` (added in the admin panel; there is no service from `.env`) via `embeddingServiceId`; changes apply without a restart. See [admin_api_endpoints.md](./admin_api_endpoints.md#embedding-services).
- Documents: every collection's documents are uploaded and managed with `GET/POST /v1/admin/collections/:collectionId/files` and `DELETE /v1/admin/collections/:collectionId/files/:fileName`. Uploads need a reindex to become searchable; deletes leave search results at once. See [admin_api_endpoints.md](./admin_api_endpoints.md#documents-of-a-collection).
- `GET /v1/rag/collections/:collectionId/ready` may still return `200` while query is blocked; read `capabilities`, `blockers`, and `warnings`.
- Answer generation is optional. `POST /v1/rag/collections/:collectionId/query` needs a chat LLM (any OpenAI-compatible chat completions API): the tenant's choice (`PUT /v1/admin/chat-settings`, with a chat service added in the admin panel); without one (the default) the backend is retrieve-only and `/query` returns `503 CHAT_NOT_CONFIGURED`. `GET /ready` reports this as `queryEnabled: false` and `systemReadyFor: "retrieve-and-index"`. Chat provider failures return `503 CHAT_PROVIDER_UNREACHABLE` or `502 CHAT_PROVIDER_ERROR`.
- Send `x-request-id` on all requests. Public `/v1/rag/**` requests need a collection access key (`Authorization: Bearer rsk_...`) or an admin session by default (Settings > Apps & websites > *Public API needs an access key*, on by default): `x-tenant-id` and `x-user-id` alone are not enough, and they are used only while that setting is off (a key decides the tenant itself and its requests run as the user `access-key`). For `/v1/admin/**` (sign-in is always on), derive those values from the active session instead of sending them.
- Embeddings come from one of two providers: `builtin` (default; an ONNX model running inside the backend on CPU, downloaded once on first indexing, no external service) or `openai-compatible` (any OpenAI-compatible `/v1/embeddings` API such as Ollama, OpenAI, LM Studio, vLLM). Each collection stores its own provider and model; a new collection starts on the built-in model unless it names an embedding service, reads always use the pair the active index was built with, and changing provider or model requires a reindex. Retrieve/query responses report `embeddingProvider` and `embeddingModel`; embedding failures return `EMBEDDING_PROVIDER_NOT_CONFIGURED`, `EMBEDDING_PROVIDER_UNREACHABLE`, `EMBEDDING_PROVIDER_ERROR`, or `409 EMBEDDING_DIMENSION_MISMATCH`.
- Use `GET /v1/admin/config/defaults` to show create-form backend defaults (the *New collections* settings and the built-in default `embeddingProvider` / `embeddingModel`), and `GET /v1/admin/models` to show embedding model suggestions per provider (built-in catalog and the `openai-compatible` service's model list). Collections have no chat model field.
- `POST /v1/rag/collections/:collectionId/query` returns an answer, effective model metadata, and sources. `POST /v1/rag/collections/:collectionId/retrieve` returns effective model metadata and sources.
- `POST /v1/rag/collections/:collectionId/query` may return only the source subset actually used for answer generation. Use `POST /v1/rag/collections/:collectionId/retrieve` for the broader evidence set.
- Raw query/retrieve JSON also includes the effective model names used for that request.
- `POST /v1/admin/collections/:collectionId/reindex` is asynchronous and returns `202 Accepted`.
- Admin auth is cookie-based and always on. Use `GET /v1/admin/setup` and `GET /v1/admin/auth/session` on boot, `POST /v1/admin/auth/login` / `POST /v1/admin/auth/logout` for session lifecycle, and `POST /v1/admin/auth/action-token` for mutating admin requests.
- The admin UI should derive `x-tenant-id` and `x-user-id` from the active session rather than user-editable form fields.
- `GET /v1/admin/jobs/:jobId/events` is the stage-aware progress timeline for admin job monitoring.
- `GET /v1/admin/collections/:collectionId/physical-collections` shows physical collection lifecycle visibility for rebuild, cleanup, and failed target states.
- `GET /v1/admin/audit-log` is the persisted newest-first operations history; `collectionId` and `operation` can be repeated for multi-select filters.
- Some write endpoints return `204 No Content`; do not call `response.json()` on them.
- Query, retrieve, and reindex operations are rate-limited and return `429 RATE_LIMIT_EXCEEDED` with `Retry-After`. With an access key every `/v1/rag` request (reads included) is limited, in one bucket per key shared by everyone who uses it.
- JSON request bodies are limited to `1mb`.

## Which File To Give A Coding Agent

If someone wants an end-user RAG frontend, the minimum useful set is:

1. `docs/frontend_agent_handoff.md`
2. `docs/user_api_endpoints.md`
3. `docs/http_workflows.md`
4. `docs/coding_agent_prompt_template.md`
5. `docs/openapi.yaml`

If they also want collection-management or operations UI, include:

6. `docs/admin_api_endpoints.md`
7. `docs/http_workflows.md`

If they want to review whether the generated frontend actually respects the backend contract, also include:

8. `docs/frontend_acceptance_checklist.md`

## Example Frontend In This Repo

- A working public-RAG browser example lives at [`../test_frontend/index.html`](../test_frontend/index.html).
- Its usage and customization guide lives at [`../test_frontend/README.md`](../test_frontend/README.md).
- It demonstrates the current list, detail, readiness, retrieve, and query flows against `/v1/rag`.
- It also shows `x-tenant-id`, `x-user-id`, `x-request-id`, `requestId`, `Retry-After`, and readiness-driven UI enablement. It has an access-key field (paste a collection access key; it is sent as `Authorization: Bearer ...`), which the public API needs by default (the tenant headers alone work only while *Public API needs an access key* is off).
- It works against a retrieve-only backend too: without a chat LLM, **Generate Answer** stays disabled with an explanation (`CHAT_NOT_CONFIGURED` warning), and its invalid-body demo posts to `/retrieve`.
- It is intentionally a public API example, not an admin collection-management UI.

## Suggested Prompt For End Users

Paste this together with the docs above:

```text
Read docs/frontend_agent_handoff.md first, then docs/user_api_endpoints.md, then docs/http_workflows.md, and then docs/openapi.yaml. If the UI also needs collection management, job monitoring, physical collection visibility, or audit history, read docs/admin_api_endpoints.md too.

Build the frontend against only the versioned /v1 endpoints. Do not invent endpoints. Use GET /v1/rag/collections/:collectionId/ready as the source of truth for whether query and retrieve actions should be enabled (query is optional and may be disabled for the whole deployment). Preserve x-tenant-id, x-user-id, and x-request-id headers in the client. Handle 202, 204, 409, 413, 422, 429, 502, and 503 responses correctly.
```

## Source Of Truth

These docs were derived from the current implementation and acceptance tests in this repository. If a future code change conflicts with these docs, update both the docs and `docs/openapi.yaml`.
