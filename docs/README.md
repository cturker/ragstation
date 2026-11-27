# RAGStation Documentation

This documentation set is written for both humans and coding agents that need to build against this backend without reverse-engineering the source code.

## Changed in this version

This version keeps no backward compatibility with earlier ones:

- **Documents are always uploaded:** no collection reads a folder on the server any more. Every collection's documents are in `data/collections/<collection id>`, worked out from the id. (A folder path let an operator of one tenant index any readable server folder, another tenant's included, and read it through search.)
  - `sourcePath` is no longer accepted by `POST`/`PATCH /v1/admin/collections` and the validate routes (`400 INVALID_REQUEST_BODY`); `sourcePath` and `sourceKind` are gone from admin collection responses and from the index snapshots in `indexState`; `collectionDefaults.sourcePath` is gone from `GET /v1/admin/config/defaults`.
  - `GET /v1/admin/collections/:id/files` no longer has `sourceKind` or `writable`: every collection's documents can be uploaded and deleted. The `409 COLLECTION_FILES_READ_ONLY` error code and the `COLLECTION_SOURCE_FIXED` validation code are gone.
  - `GET /ready`: the `dataSource` field and the checks `INDEXING_SOURCE_READABLE/UNREADABLE` and `INDEXABLE_DOCUMENTS_PRESENT/NO_INDEXABLE_DOCUMENTS` are gone; index readiness now depends only on Chroma, the registry and the default embedding (an empty `data/` folder no longer marks the system "not ready to index").
  - Config: `collectionDefaults.sourcePath` is a removed setting (the server stops with a message naming it) and `RAG_SOURCE_PATH` is no longer read. Onboarding no longer asks for or scans a folder.
  - A registry from the previous release loses its `source_path` and `source_kind` columns at startup. Collections that read a server folder now have an empty documents folder and show `reindex_required` (`documentsChanged: true`): their current index keeps answering until the next re-index, which asks for uploaded documents. Upload their files, or delete them.
  - The first-run sample collection copies the bundled sample files into its own folder.
- **Audit log:** creating a collection (`collection_create`), changing its settings (`collection_update`, with the names of the changed settings in `details.changedFields`) and cancelling a job (`job_cancel`) are recorded. Reading a job is no longer recorded: the `job` and `job_events` operations are gone.
- **Collection settings without documents:** `POST /v1/admin/collections/:id/validate` reports `NO_INDEXABLE_DOCUMENTS` as a warning, not a blocker, when the draft changes settings, so index settings can be saved before documents are uploaded. The check before a re-index (empty draft) still blocks.
- **Collection access keys (new):** apps and websites read a collection with a publishable key (`Authorization: Bearer rsk_...`; one collection, read only, allowed websites, its own request limit), managed with `/v1/admin/collections/:id/access-keys` and `/v1/admin/access-keys/:keyId` (new capability `manageAccessKeys`, admins), and get ready-made code from `GET /v1/admin/collections/:id/snippets` (admin panel: **Use in your app**). New settings `ragApi.requireAccessKey` (`RAG_REQUIRE_ACCESS_KEY`) and `server.publicBaseUrl` (`RAG_PUBLIC_BASE_URL`); `GET /v1/admin/server-info` has `publicApi`. New error codes `ACCESS_KEY_INVALID`, `ACCESS_KEY_REQUIRED`, `ACCESS_KEY_ORIGIN_NOT_ALLOWED`, `ACCESS_KEY_NOT_FOUND`.
  - **Changed behaviour:** with an access key, `retrieve` and `query` responses leave out `activeVersion` and the embedding and chat service and model fields (so these fields are no longer `required` in `RetrieveResponse` / `QueryResponse`). Paths are case-sensitive (`/V1/rag/...` or `/v1/rag/COLLECTIONS/...` is `404`), so no spelling of a path gets around the access checks. A `/v1/rag` request from a page of another website (an `Origin` that is not the server's own) without a key is now refused (`403 ACCESS_KEY_REQUIRED`); before, browsers blocked it themselves. Requests without an `Origin` (curl, apps) and the server's own pages work as before.
- **Public RAG API:** `k` (retrieve) and a collection's `retrievalK` (create, update, and `collectionDefaults.retrievalK`) are at most 50; a larger value is `400 INVALID_REQUEST_BODY` (a config file with more stops the server). Every response has an `X-Request-Id` header and no `X-Powered-By` header. `GET /v1/rag/collections/:id` and its `/ready` answer `403 COLLECTION_FORBIDDEN` / `404 COLLECTION_NOT_FOUND` like retrieve and query: the message names the collection and `details.collectionId` is set.
- **Registry:** a registry (`data/registry.sqlite`) from the previous release opens and gets this version's new columns at startup. Registries from much older versions (before per-collection embedding services) are no longer repaired: delete one and re-create the collections. An openai-compatible collection without an embedding service id in such a registry cannot be read.
- **Responses:** `debug.latency` and the `observability.includeDebugTimings` setting are gone. Every retrieve and query response has `timings`.
- **`GET /v1/admin/models`:** `providers["openai-compatible"]` is gone. The `server` service is one of the `embeddingServices`.
- **Embedding service:** an `openai-compatible` collection always names its service with `embeddingServiceId` (`"server"` or a stored service id). A missing id no longer means `"server"`.
- **Error codes:** the `502 DISALLOWED_FALLBACK_ANSWER` error code is gone.
- **Config file:** a config file that still has a removed setting stops the server (and onboarding) at startup with one message naming each removed key and its replacement: `limits.maxConcurrentEmbeddings`, `limits.maxConcurrentGenerations`, `rateLimit.enabled`, `rateLimit.windowMs`, `rateLimit.maxRequestsPerWindow`, `observability.includeDebugTimings`, `collectionDefaults.ozelgeDataPath`, `collectionDefaults.indexSampleSize`. Remove or rename them as the message says.
- **`cleanup.retentionMs`:** at least 5 minutes (300000), so a retired index is never deleted while searches that resolved it before a swap still run.
- **Onboarding:** `npm run onboard -- --skip-index` is gone.
- **Concurrency settings:** `limits.maxConcurrentEmbeddings` and `limits.maxConcurrentGenerations` are gone. Searches are bounded by the embedding queue and `limits.queueTimeoutMs`; each embedding and chat service has its own `maxParallelRequests` (API, admin panel; `RAG_EMBEDDING_MAX_PARALLEL_REQUESTS` / `RAG_CHAT_MAX_PARALLEL_REQUESTS` for the `server` services).
- **Rate limit:** `rateLimit.enabled`, `rateLimit.windowMs` and `rateLimit.maxRequestsPerWindow` are replaced by `rateLimit.maxRequestsPerMinute` (`0` = off; `RAG_RATE_LIMIT_PER_MINUTE`).
- **`GET /v1/admin/server-info` → `limits`:** each server-wide setting is `{ value, source, env }`, plus `generation.note`.
- **`GET /ready`:** `operations.runtime.concurrency` is now `{ queueTimeoutMs, maxConcurrentIndexJobs }` (it was `{ maxConcurrentEmbeddings, maxConcurrentGenerations }`), and `operations.runtime.rateLimit` is `{ maxRequestsPerMinute }` (`0` = off; it was `{ enabled, windowMs, maxRequestsPerWindow }`).
- **`GET /v1/rag/collections/:collectionId/ready`:** `chromaCount` is `null` (it was `-1`) when the collection has no active index or it cannot be read.
- **Read routes of a collection without an active index:** `503 COLLECTION_INDEXING` only while an index job is queued or running; without one (never indexed, or its first job was cancelled or failed) they answer `404 COLLECTION_NOT_READY`. `details.jobStatus` is never `null` any more. A cancelled first job leaves the collection `creating` (not indexed yet), not `failed`.
- **`POST /v1/admin/collections/:id/reindex`:** the body is checked strictly: only `{ "mode": "auto" | "full" }` (or no body); an unknown field is `400 INVALID_REQUEST_BODY`.
- **New env variables:** `RAG_QUEUE_TIMEOUT_MS`, `RAG_MAX_CONCURRENT_INDEX_JOBS`, `RAG_RATE_LIMIT_PER_MINUTE`, `RAG_EMBEDDING_BUILTIN_THREADS`, `RAG_EMBEDDING_MAX_PARALLEL_REQUESTS`, `RAG_CHAT_MAX_PARALLEL_REQUESTS` (see [.env.example](../.env.example)).

New here? Start with the step-by-step guide in the [project README](../README.md). Running and configuring the backend:

- [configuration.md](./configuration.md): every setting with its default, environment variables, onboarding flags.
- [admin_auth.md](./admin_auth.md): admin auth, roles, sessions and action tokens.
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
- Embedding services: `openai-compatible` collections use a connection from `/v1/admin/embedding-services` (or the read-only `server` one from `.env` / config) via `embeddingServiceId`; changes apply without a restart. See [admin_api_endpoints.md](./admin_api_endpoints.md#embedding-services).
- Documents: every collection's documents are uploaded and managed with `GET/POST /v1/admin/collections/:collectionId/files` and `DELETE /v1/admin/collections/:collectionId/files/:fileName`. Uploads need a reindex to become searchable; deletes leave search results at once. See [admin_api_endpoints.md](./admin_api_endpoints.md#documents-of-a-collection).
- `GET /v1/rag/collections/:collectionId/ready` may still return `200` while query is blocked; read `capabilities`, `blockers`, and `warnings`.
- Answer generation is optional. `POST /v1/rag/collections/:collectionId/query` needs a chat LLM (any OpenAI-compatible chat completions API): the tenant's choice (`PUT /v1/admin/chat-settings`), else the server chat LLM from .env / config; without one (the shipped default) the backend is retrieve-only and `/query` returns `503 CHAT_NOT_CONFIGURED`. `GET /ready` reports this as `queryEnabled: false` and `systemReadyFor: "retrieve-and-index"`. Chat provider failures return `503 CHAT_PROVIDER_UNREACHABLE` or `502 CHAT_PROVIDER_ERROR`.
- Send `x-request-id` on all requests. Send `x-tenant-id` and `x-user-id` on public `/v1/rag/**` requests, and derive those values from the active session for `/v1/admin/**` when admin auth is enabled.
- Embeddings come from one of two providers: `builtin` (default; an ONNX model running inside the backend on CPU, downloaded once on first indexing, no external service) or `openai-compatible` (any OpenAI-compatible `/v1/embeddings` API such as Ollama, OpenAI, LM Studio, vLLM). Each collection stores its own provider and model; the configured default only applies to new collections, reads always use the pair the active index was built with, and changing provider or model requires a reindex. Retrieve/query responses report `embeddingProvider` and `embeddingModel`; embedding failures return `EMBEDDING_PROVIDER_NOT_CONFIGURED`, `EMBEDDING_PROVIDER_UNREACHABLE`, `EMBEDDING_PROVIDER_ERROR`, or `409 EMBEDDING_DIMENSION_MISMATCH`.
- Use `GET /v1/admin/config/defaults` to show create-form backend defaults (including the default `embeddingProvider` / `embeddingModel` for new collections, plus the read-only global `chat` LLM status), and `GET /v1/admin/models` to show embedding model suggestions per provider (built-in catalog and the `openai-compatible` service's model list). Collections have no chat model field.
- `POST /v1/rag/collections/:collectionId/query` returns an answer, effective model metadata, and sources. `POST /v1/rag/collections/:collectionId/retrieve` returns effective model metadata and sources.
- `POST /v1/rag/collections/:collectionId/query` may return only the source subset actually used for answer generation. Use `POST /v1/rag/collections/:collectionId/retrieve` for the broader evidence set.
- Raw query/retrieve JSON also includes the effective model names used for that request.
- `POST /v1/admin/collections/:collectionId/reindex` is asynchronous and returns `202 Accepted`.
- Admin auth is cookie-based and opt-in. Use `GET /v1/admin/auth/session` on boot, `POST /v1/admin/auth/login` / `POST /v1/admin/auth/logout` for session lifecycle, and `POST /v1/admin/auth/action-token` for mutating admin requests.
- When admin auth is enabled, the admin UI should derive `x-tenant-id` and `x-user-id` from the active session rather than user-editable form fields.
- `GET /v1/admin/jobs/:jobId/events` is the stage-aware progress timeline for admin job monitoring.
- `GET /v1/admin/collections/:collectionId/physical-collections` shows physical collection lifecycle visibility for rebuild, cleanup, and failed target states.
- `GET /v1/admin/audit-log` is the persisted newest-first operations history; `collectionId` and `operation` can be repeated for multi-select filters.
- Some write endpoints return `204 No Content`; do not call `response.json()` on them.
- Query, retrieve, and reindex operations are rate-limited and return `429 RATE_LIMIT_EXCEEDED` with `Retry-After`.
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
- It also shows `x-tenant-id`, `x-user-id`, `x-request-id`, `requestId`, `Retry-After`, and readiness-driven UI enablement.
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
