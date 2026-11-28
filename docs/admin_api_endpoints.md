# Admin API Reference

This file documents the collection-management, job-management, and audit-log endpoints under `/v1/admin`.

If the frontend only needs end-user question answering, this file is optional. For admin consoles, provisioning tools, and operational dashboards, it is required.

## Admin Authentication

Admin auth is opt-in. When `adminAuth.enabled=true`, the admin shell and every `/v1/admin/**` route use a cookie-backed session instead of trusting user-editable request headers.

Session flow:

1. `POST /v1/admin/auth/login` with `{ username, password }`.
2. The backend verifies the stored `passwordHash` with `node:crypto` scrypt checks.
3. The backend returns a session summary and sets an `HttpOnly` `SameSite=Lax` cookie.
4. The frontend calls `GET /v1/admin/auth/session` on boot to hydrate the dashboard.
5. Mutating admin requests fetch a short-lived token from `POST /v1/admin/auth/action-token` and send it as `x-admin-action-token`.
6. `POST /v1/admin/auth/logout` clears the cookie and invalidates the in-memory session.

Role matrix:

| Role | Allowed admin surface |
| --- | --- |
| `viewer` | Read-only `GET /v1/admin/**` plus auth session endpoints |
| `operator` | Viewer access plus create, validate, update, reindex, job cancel, and document upload/delete (`manageDocuments`) |
| `admin` | Operator access plus collection delete, job delete, bulk delete, embedding services (`manageEmbeddingServices`), chat services and the chat choice (`manageChatServices`), and collection access keys (`manageAccessKeys`) |

Operational notes:

- Session cookies are in-memory and die on server restart.
- When admin auth is enabled, `/v1/admin/**` ignores incoming `x-tenant-id` and `x-user-id`; tenant and user are derived from the active session.
- Mutating admin routes reject missing, expired, replayed, wrong-route, wrong-method, or wrong-tenant action tokens.
- Use `npm run admin:hash-password` to generate `passwordHash` values safely.
- Onboarding stores the session secret in `.local/rag_admin_session.secret` when admin auth is enabled, and the runtime falls back to that file when `RAG_ADMIN_SESSION_SECRET` is not present in the environment.

Admin auth config surface:

- `adminAuth.enabled`: turns cookie auth and RBAC on for `/admin` and `/v1/admin`.
- `adminAuth.cookieName`: session cookie name. The shipped default is `rag_admin_session`.
- `adminAuth.sessionTtlMs`: session lifetime in milliseconds.
- `adminAuth.actionTokenTtlMs`: single-use action-token lifetime in milliseconds.
- `adminAuth.sessionSecretEnvVar`: env var that can override the HMAC signing secret. The shipped default is `RAG_ADMIN_SESSION_SECRET`, and onboarding also supports a local secret file for portable setup.
- `adminAuth.users[]`: configured admin principals with `{ username, passwordHash, role, tenantId }`.

Password hash format:

- Passwords are never stored in plaintext.
- `passwordHash` must use the built-in scrypt format:
  `scrypt$<cost>$<blockSize>$<parallelization>$<keyLength>$<saltBase64url>$<derivedKeyBase64url>`
- Generate hashes with `npm run admin:hash-password`.

## Request Headers

| Header | Required | Default if omitted | Purpose |
| --- | --- | --- | --- |
| `x-tenant-id` | No | `default` | Tenant scoping |
| `x-user-id` | No | `local-dev` | Per-user tracking and rate limiting |
| `x-request-id` | No | Generated UUID | Traceability in logs and errors |
| `x-admin-action-token` | No, but required on protected mutating admin routes | n/a | Short-lived signed token bound to session, tenant, route, and method |

Notes:

- When admin auth is disabled, the legacy header/default behavior above is still used.
- When admin auth is enabled, `/v1/admin/**` derives tenant and user from the authenticated session and ignores incoming `x-tenant-id` and `x-user-id`.
- Validation endpoints stay exempt from action-token checks because they do not mutate persistent state.

## Collection Configuration Fields

### `GET /v1/admin/config/defaults`

Returns the runtime defaults that the admin create form should show when fields are left empty.

Example response:

```json
{
  "collectionDefaults": {
    "distanceMetric": "l2",
    "chunkSize": 500,
    "chunkOverlap": 200,
    "retrievalK": 5,
    "retrievalDistanceThreshold": 1.2
  },
  "modelDefaults": {
    "embeddingProvider": "builtin",
    "embeddingModel": "onnx-community/embeddinggemma-2-ONNX"
  },
  "chat": {
    "enabled": false,
    "baseUrl": null,
    "model": null,
    "apiKeyConfigured": false
  }
}
```

Notes:

- `modelDefaults.embeddingServerConfigured` tells whether the `server` embedding service (`RAG_EMBEDDING_BASE_URL` / `embedding.baseUrl`) is set; more services come from the embedding services endpoints.
- `modelDefaults` is the configured default embedding (`embedding.provider` / `embedding.model`). It applies to **new** collections only; every existing collection keeps its own stored provider and model, so changing this default never changes an existing collection.
- `chat` describes the **server** chat LLM from `.env` / config (`RAG_CHAT_BASE_URL` / `RAG_CHAT_MODEL`, `npm run onboard`). It is not a collection setting. `enabled: false` means no server chat LLM is configured. The API key itself is never returned; `apiKeyConfigured` only tells whether one is set (`RAG_CHAT_API_KEY` or `.local/rag_chat_api_key.secret`). The chat LLM that actually answers `/query` for a tenant is that tenant's choice when it has one, else this one: read it with [`GET /v1/admin/chat-settings`](#chat-services-and-the-chat-choice).
- This endpoint is intended for create-form visibility only; it does not expose the full config file.
- Use this together with `GET /v1/admin/models` so the create form can show both backend defaults and runtime model suggestions.

### `GET /v1/admin/server-info`

Server facts a client needs to build its UI, so it never keeps its own copy of them. Capability: `read`.

```json
{
  "version": "0.1.0",
  "uploads": {
    "extensions": [".txt", ".md", ".pdf", ".doc", ".docx"],
    "maxFileSizeBytes": 52428800,
    "maxFilesPerRequest": 20
  },
  "jobStatuses": ["queued", "running", "succeeded", "failed", "cancelled"],
  "embeddingProviders": ["builtin", "openai-compatible"],
  "distanceMetrics": ["l2", "cosine", "ip"],
  "servicePresets": [
    { "id": "ollama", "label": "Ollama on this computer", "name": "Ollama", "baseUrl": "http://host.docker.internal:11434/v1", "apiKeyRequired": false, "kinds": ["embedding", "chat"] }
  ],
  "limits": {
    "queueTimeoutMs": { "value": 30000, "source": "default", "env": "RAG_QUEUE_TIMEOUT_MS" },
    "maxConcurrentIndexJobs": { "value": 2, "source": "env", "env": "RAG_MAX_CONCURRENT_INDEX_JOBS" },
    "builtinThreads": { "value": 6, "source": "default", "env": "RAG_EMBEDDING_BUILTIN_THREADS" },
    "rateLimitPerMinute": { "value": 60, "source": "config", "env": "RAG_RATE_LIMIT_PER_MINUTE" },
    "serverEmbeddingMaxParallelRequests": { "value": 1, "source": "default", "env": "RAG_EMBEDDING_MAX_PARALLEL_REQUESTS" },
    "serverChatMaxParallelRequests": { "value": 1, "source": "default", "env": "RAG_CHAT_MAX_PARALLEL_REQUESTS" },
    "generation": { "note": "RAGStation manages retrieval for many collections, users and jobs itself. Answer generation (query) runs on the LLM server you connect; that server decides how many answers are generated at once and how fast. RAGStation sends up to the chat service's maxParallelRequests requests at once, keeps the rest in its own queue and reports the wait (generation_queued, generationQueueMs). Waiting inside the LLM server is not visible to RAGStation and counts as generationMs." }
  },
  "publicApi": {
    "requireAccessKey": { "value": false, "source": "default", "env": "RAG_REQUIRE_ACCESS_KEY" },
    "publicBaseUrl": { "value": "", "source": "default", "env": "RAG_PUBLIC_BASE_URL" }
  }
}
```

- `uploads.maxFileSizeBytes` comes from `uploads.maxFileSizeMb`.
- `limits` are the **server-wide** settings that shape concurrency for every tenant, each with its `value`, where it comes from (`source`: `default`, `config` or `env`; env wins over the config file) and the `env` variable that changes it. They are read-only here: whoever runs the server changes them in `.env` and restarts (see [configuration](./configuration.md#concurrency-settings-who-sets-what)). `queueTimeoutMs`: longest wait of a retrieve/query in the embedding model's queue or for its chat service before `503 MODEL_BACKPRESSURE`; `maxConcurrentIndexJobs`: index jobs at once, more wait in a queue; `builtinThreads`: the built-in model's CPU threads (effective number); `rateLimitPerMinute`: requests per minute per tenant, user, collection and operation (`0` = off); `serverEmbeddingMaxParallelRequests` / `serverChatMaxParallelRequests`: `maxParallelRequests` of the read-only `server` services. Every other service has its own `maxParallelRequests` ([embedding services](#embedding-services), [chat services](#chat-services-and-the-chat-choice)).
- `limits.generation.note` states the limit of answer generation, for clients to show: the LLM runs outside RAGStation.
- `publicApi` are the public RAG API settings, read-only like `limits`: `requireAccessKey` (every `/v1/rag` request needs an access key or an admin session) and `publicBaseUrl` (the address clients use; `""` = taken from each request). See [Using a collection from apps and websites](#using-a-collection-from-apps-and-websites).
- `servicePresets` are starting points for `POST /v1/admin/embedding-services` and `POST /v1/admin/chat-services` (`kinds` says which fit). Their URLs assume the backend runs in Docker and the service on the same computer; outside Docker use `localhost`.

### `GET /v1/admin/runtime`

What the server is busy with right now, read from its live queues, generation slots and job runner. Capability: `read` (every role).

```json
{
  "embeddingQueues": [
    {
      "target": { "provider": "builtin", "model": "onnx-community/embeddinggemma-2-ONNX", "serviceId": null },
      "threads": 6,
      "state": "ready",
      "busyWith": "document",
      "queued": { "query": 1, "document": 3 },
      "waitingJobs": 2
    }
  ],
  "indexJobs": { "running": 2, "queued": 1, "maxConcurrent": 2 },
  "generation": [
    { "target": { "serviceId": "server" }, "maxParallelRequests": 2, "inFlight": 2, "waiting": 1 }
  ],
  "process": {
    "cpuPercent": 142.3,
    "rssMb": 912.4,
    "heapUsedMb": 96.8,
    "eventLoopLagMs": { "p50": 0.4, "p99": 3.1, "max": 7.9 },
    "cores": 8
  },
  "uptimeSec": 5321
}
```

- `embeddingQueues`: one scheduler per embedding target this process has used: every built-in model (`state` `loading`, `ready` or `stopped`) and every external service + model (`state` always `ready`). `busyWith` is what it embeds now (`query` = searches, `document` = an index job's batch, `null` = idle), `queued` what waits and `waitingJobs` how many index jobs have batches waiting. Searches go first and searches that wait together are embedded in one call; document batches take turns by job. A built-in model runs one call at a time, so a search waits for at most the batch that is running (4 texts). Built-in entries also have `threads`: the onnxruntime threads the model runs with (`embedding.builtinThreads`, resolved; see [configuration](./configuration.md)). External services have no `threads`; they have `maxParallelRequests` (the service's setting: index calls at once; the merged search call goes beside them) and `inFlight` (`{ query, document }` calls sent and not answered yet).
- `indexJobs`: index jobs this server process runs and the ones waiting for a slot (`limits.maxConcurrentIndexJobs`). The CLI indexer runs in its own process and is not counted.
- `generation`: one entry per chat service used since the server started: `inFlight` answers being generated, `waiting` answers in RAGStation's queue, and the service's `maxParallelRequests`. Waiting inside the LLM server itself is not visible to RAGStation (it counts in `generationMs`).
- `process`: measured inside the server process. `cpuPercent` is the share of one core used (user + system, all threads, so the built-in model's and the parsing worker's threads count and the value can exceed 100); `eventLoopLagMs` is how late the main thread's timers fired (a high `p99` or `max` means the HTTP thread was blocked; document parsing and the built-in model run in worker threads, so they do not show up here). CPU and lag cover the last ~10 seconds, sampled once a second; the first read after the server started has no window yet and shows 0. `rssMb` and `heapUsedMb` are current.
- Built-in models and the `"server"` services are shared by every tenant, so they appear as counts; another tenant's services are not listed at all, and the response never names another tenant's collections or jobs.

### `GET /v1/admin/models`

Returns embedding model suggestions per embedding provider, for the collection `embeddingProvider` / `embeddingModel` fields, and the models of every chat service (`chatServices`), for choosing the chat model with `PUT /v1/admin/chat-settings`.

There are two embedding providers:

- `builtin` (default): an ONNX model that runs inside the backend process on CPU (transformers.js), in a worker thread so indexing does not block the API. Models come from a fixed built-in catalog (currently `onnx-community/embeddinggemma-2-ONNX`, q8, about 346 MB) and are downloaded once on first use into `embedding.cacheDir` (default `models/`). No external service is needed.
- `openai-compatible`: any OpenAI-compatible `/v1/embeddings` API (Ollama `http://localhost:11434/v1`, OpenAI, LM Studio, vLLM, ...), reached through an **embedding service**: one managed with the [embedding services endpoints](#embedding-services), or the read-only `server` service from `.env` / config (`embedding.baseUrl`; its API key comes from `RAG_EMBEDDING_API_KEY` or `.local/rag_embedding_api_key.secret`). Keys are never returned.

Example response:

```json
{
  "default": {
    "provider": "builtin",
    "model": "onnx-community/embeddinggemma-2-ONNX"
  },
  "providers": {
    "builtin": {
      "models": ["onnx-community/embeddinggemma-2-ONNX"],
      "cacheDir": "models"
    }
  },
  "embeddingServices": [
    { "id": "server", "name": "Server (.env / config)", "reachable": true, "authOk": true, "models": ["embeddinggemma-2:270m", "bge-m3"] },
    { "id": "openai-4f2a9c1b7e", "name": "OpenAI", "reachable": true, "authOk": true, "models": ["text-embedding-3-small"] }
  ],
  "defaultEmbeddingServiceId": "server",
  "chatServices": [
    { "id": "server", "name": "Server (.env / config)", "reachable": true, "authOk": true, "models": ["gemma3:4b", "bge-m3"] },
    { "id": "openrouter-8c1d2e3f4a", "name": "OpenRouter", "reachable": true, "authOk": true, "models": ["openai/gpt-4o-mini"] }
  ]
}
```

`chatServices` lists every chat service of the tenant with its models (`server` first, when configured).

`embeddingServices` lists every embedding service the tenant can use with its models (`server` first, when configured); a collection picks one with `embeddingServiceId`. `defaultEmbeddingServiceId` is the service a new `openai-compatible` collection gets when the request sends no `embeddingServiceId`: `server` when configured, else the tenant's only service; `null` when there is none, or when there are several and the client must choose (create then returns `400`). Clients that offer a "default" choice should show this value instead of re-implementing the rule.

The `server` entry is listed only when `embedding.baseUrl` is configured. If a service is unreachable or rejects the API key, the endpoint still returns `200` with `reachable: false`, `models: []`, and an `error` string for that service.

Notes:

- `default` is the configured default embedding for new collections (same as `GET /v1/admin/config/defaults` `modelDefaults`).
- The bundled admin panel (`/admin`) uses this for the Embedding Provider select and the model suggestions in the collection form; its collection health view shows the active embedding (`modelAvailability.embeddingProvider` / `embeddingModel`) from the collection readiness endpoint.
- `providers.builtin.models` is the full built-in catalog; any other built-in model name is rejected with `422 UNAVAILABLE_MODEL`.
- Each service's `models` come from a free, cached `GET {baseUrl}/models`. It lists every model the service offers (it cannot tell embedding models from chat models), so it can change without a code deploy.
- Use this together with `GET /v1/admin/config/defaults` so the create form can show both autocomplete suggestions and backend defaults.

### `GET /v1/admin/auth/session`

Always returns `{ enabled, authenticated, session, capabilities }`:

- Auth disabled: `200` with `{ "enabled": false, "authenticated": false, "session": null, "capabilities": [every capability] }`.
- Auth enabled with a valid cookie: `200` with `{ "enabled": true, "authenticated": true, "session": { "username", "role", "tenantId", "expiresAt" }, "capabilities": [...] }`.
- Auth enabled with no/invalid cookie: `401 UNAUTHORIZED`.

`capabilities` lists what the session may do, so a client can hide or disable actions without its own role table:

| Role | Capabilities |
|---|---|
| `viewer` | `read` |
| `operator` | `viewer` + `createCollection`, `validateCollection`, `updateCollection`, `reindexCollection`, `cancelJob`, `manageDocuments` |
| `admin` | `operator` + `deleteCollection`, `deleteJob`, `bulkDeleteJobs`, `manageEmbeddingServices`, `manageChatServices` |

The server still checks every request; the list is for display only.

### `POST /v1/admin/auth/login`

Authenticates a configured admin user and sets the session cookie. Returns `{ session, capabilities }` (same fields as `GET /v1/admin/auth/session`).

Request body:

```json
{
  "username": "admin",
  "password": "secret"
}
```

### `POST /v1/admin/auth/action-token`

Mints a short-lived signed token for a specific mutating admin route. The frontend should call this just in time before `POST`, `PATCH`, or `DELETE` admin mutations.

Request body:

```json
{
  "method": "POST",
  "path": "/v1/admin/collections/demo/reindex"
}
```

Response:

```json
{
  "actionToken": "...",
  "expiresAt": "2026-01-01T00:05:00.000Z"
}
```

Send the returned `actionToken` as the `x-admin-action-token` header on the matching mutation. Returns `403 FORBIDDEN` when the session's role lacks the capability for the requested route.

### `POST /v1/admin/auth/logout`

Clears the session cookie and invalidates the in-memory session.

### Create request

`POST /v1/admin/collections`

Required:

- `displayName`

Optional:

- `description`
- `distanceMetric`: `l2`, `cosine`, or `ip`
- `chunkSize`
- `chunkOverlap`
- `retrievalK`
- `retrievalDistanceThreshold`
- `embeddingProvider`: `builtin` or `openai-compatible`
- `embeddingServiceId`: `openai-compatible` only; an embedding service id, or `server`
- `embeddingModel`

Behavior:

- Returns `201 Created` on success.
- Documents: every collection gets its own folder, `data/collections/<collection id>`. The folder is worked out from the collection id; a request never gives it, and `sourcePath` is not accepted (`400 INVALID_REQUEST_BODY`). Add the documents with the [files endpoints](#documents-of-a-collection).
- Embedding service (`openai-compatible` only): `embeddingServiceId` must be one of the tenant's services or `server` (`404 EMBEDDING_SERVICE_NOT_FOUND` otherwise; `400` with the `builtin` provider). Left out, the server picks `server` when it is configured, otherwise the tenant's only service; with several services and no `server`, it asks for `embeddingServiceId` (`400`). The response's `collection.embeddingServiceId` shows the choice. Changing it later (PATCH) is a re-index field, like the model; a PATCH that switches a collection to `openai-compatible` without `embeddingServiceId` picks the service the same way.
- Embedding: omitted `embeddingProvider` / `embeddingModel` come from the configured default (`modelDefaults`). If you pick a provider other than the default without a model, `builtin` gets its default built-in model, while `openai-compatible` needs an explicit `embeddingModel` (otherwise `422 UNAVAILABLE_MODEL`). The stored provider and model belong to the collection; later changes of the configured default never affect it.
- Collections have no chat model. Sending `chatModel` (or any other unknown field) returns `400 INVALID_REQUEST_BODY`. The chat LLM used by `/query` is global and optional (see `GET /v1/admin/config/defaults`).
- Omitted create fields are filled from runtime configuration defaults and model defaults.
- A newly created collection starts as a logical record; it is not queryable until indexing produces an active version.
- Use `GET /v1/admin/config/defaults` to show backend defaults in the create form before save.
- Use `GET /v1/admin/models` to populate model autocomplete or datalist suggestions while still allowing free text.

### Update request

`PATCH /v1/admin/collections/:collectionId`

All fields above are optional on update.

Special cases:

- `description: null` clears the description.
- Some changes take effect immediately.
- Some changes are stored but only become active after reindex.

## Immediate vs Reindex-Bound Fields

Validation classifies changed fields into two groups:

Immediate fields:

- `displayName`
- `description`
- `retrievalK`
- `retrievalDistanceThreshold`

Reindex-bound fields:

- `distanceMetric`
- `chunkSize`
- `chunkOverlap`
- `embeddingProvider`
- `embeddingModel`

If any reindex-bound field changes, the backend persists the configuration but expects a reindex before the indexed snapshot fully matches the desired settings.

This classification applies to `PATCH` (update). On **create**, only `displayName` and `description` are treated as immediate; every other field (including `retrievalK`, `retrievalDistanceThreshold`, and `distanceMetric`) is reported under `impact.reindexFields`, because a new collection must be indexed before any indexed setting takes effect.

## Live Read Model vs Desired Model

- A collection stores the desired `embeddingProvider` / `embeddingModel` and the `activeEmbeddingProvider` / `activeEmbeddingModel` its active index was built with.
- Updating `embeddingProvider` or `embeddingModel` does not immediately change the embedding used by public RAG reads.
- Until the next successful reindex completes, `query` and `retrieve` keep using the collection's snapshotted `activeEmbeddingProvider` / `activeEmbeddingModel`. Reads never fall back to the configured default embedding.
- This means an admin save can succeed while the public query path still runs on the previous embedding.
- The public readiness payload reflects this with `modelAvailability.embeddingProvider` / `embeddingModel` for the live read embedding and `modelAvailability.desiredEmbeddingProvider` / `desiredEmbeddingModel` for the future post-reindex embedding when they differ.

## Collection Endpoints

### `POST /v1/admin/collections`

Creates a new collection.

Example request:

```json
{
  "displayName": "API Test Collection",
  "description": "Test description",
  "distanceMetric": "cosine"
}
```

Example response:

```json
{
  "collection": {
    "id": "col_123",
    "displayName": "API Test Collection",
    "status": "creating"
  }
}
```

Notes:

- Before saving, the backend runs a cheap embedding preflight on the resolved `embeddingProvider` / `embeddingModel`. It never downloads a model or runs an embedding. The optional chat LLM is not checked: collections can be created and indexed without it.
  - `builtin`: the model must be in the built-in catalog. A model that is not downloaded yet is fine; it is downloaded at the start of the first indexing.
  - `openai-compatible`: `embedding.baseUrl` must be configured, and a free `GET {embedding.baseUrl}/models` must succeed and (when the service lists models) include the model.
- On failure nothing is created:
  - `422 UNAVAILABLE_MODEL`: no model for `openai-compatible`, a built-in model outside the catalog (`details.availableModels` is the catalog), or a model the embedding service does not offer (`details.availableModels` from its `GET /models`).
  - `422 EMBEDDING_PROVIDER_NOT_CONFIGURED`: `openai-compatible` was chosen but `embedding.baseUrl` is not set.
  - `503 EMBEDDING_PROVIDER_UNREACHABLE`: the embedding service cannot be reached or rejects the API key (`details.embeddingBaseUrl`, optional `details.httpStatus`).

Example `422` response:

```json
{
  "error": "Request failed",
  "code": "UNAVAILABLE_MODEL",
  "message": "Collection cannot be created. Embedding model 'bge-m3' is not offered by the embedding service.",
  "status": 422,
  "requestId": "req_123",
  "details": {
    "embeddingProvider": "openai-compatible",
    "embeddingModel": "bge-m3",
    "availableModels": ["embeddinggemma-2:270m", "gemma3:4b"],
    "recommendedActions": ["Pick one of the available models, or pull it there (for Ollama: ollama pull bge-m3)."]
  }
}
```

### `GET /v1/admin/collections/:collectionId`

Returns the full editable collection DTO.

Example response:

```json
{
  "collection": {
    "id": "col_123",
    "tenantId": "default",
    "displayName": "API Patched Collection",
    "status": "ready",
    "activePhysicalCollection": "api-test-active-physical",
    "activeVersion": "v-active-1",
    "embeddingProvider": "openai-compatible",
    "embeddingModel": "embed-patched-http",
    "activeEmbeddingProvider": "builtin",
    "activeEmbeddingModel": "onnx-community/embeddinggemma-2-ONNX",
    "distanceMetric": "ip",
    "chromaCollectionConfiguration": {
      "hnsw": {
        "space": "ip"
      }
    },
    "chunkSize": 321,
    "chunkOverlap": 12,
    "retrievalK": 11,
    "retrievalDistanceThreshold": 0.33,
    "createdBy": "local-dev",
    "createdAt": "2026-06-27T20:00:00.000Z",
    "updatedAt": "2026-06-27T20:10:00.000Z",
    "documentsChanged": false,
    "indexState": {
      "status": "reindex_required",
      "reindexRequired": true,
      "activeSnapshot": {
        "distanceMetric": "cosine",
        "chunkSize": 1000,
        "chunkOverlap": 200,
        "embeddingProvider": "builtin",
        "embeddingModel": "onnx-community/embeddinggemma-2-ONNX"
      },
      "desiredSnapshot": {
        "distanceMetric": "ip",
        "chunkSize": 321,
        "chunkOverlap": 12,
        "embeddingProvider": "openai-compatible",
        "embeddingModel": "embed-patched-http"
      },
      "changedFields": [
        "distanceMetric",
        "chunkSize",
        "chunkOverlap",
        "embeddingProvider",
        "embeddingModel"
      ],
      "documentsChanged": false,
      "note": "Some saved settings differ from the ones the current index was built with. Re-index to apply them; until then searches use the current index."
    }
  }
}
```

Notes:

- This DTO is richer than the public RAG collection DTO.
- `embeddingProvider` / `embeddingModel` are the saved (desired) embedding used by the next reindex; `activeEmbeddingProvider` / `activeEmbeddingModel` are what the active index was built with and what reads use. The active pair is absent until the first successful reindex.
- Collection detail is tenant-scoped; another tenant receives `403 COLLECTION_FORBIDDEN`.

### `GET /v1/admin/collections/:collectionId/physical-collections`

Returns the physical collection lifecycle records behind one logical collection.

Example response:

```json
{
  "collectionId": "col_123",
  "physicalCollections": [
    {
      "name": "rag_default_col-123_20260701t112000_000z",
      "tenantId": "default",
      "collectionId": "col_123",
      "version": "20260701t112000_000z",
      "status": "failed_build",
      "chromaConfiguration": {
        "hnsw": {
          "space": "cosine"
        }
      },
      "createdAt": "2026-07-01T11:20:00.000Z",
      "cleanupError": "Injected failed build"
    },
    {
      "name": "rag_default_col-123_20260701t111000_000z",
      "tenantId": "default",
      "collectionId": "col_123",
      "version": "20260701t111000_000z",
      "status": "active",
      "chromaConfiguration": {
        "hnsw": {
          "space": "cosine"
        }
      },
      "indexedFileCount": 3,
      "documentCount": 12,
      "chunkCount": 48,
      "createdAt": "2026-07-01T11:10:00.000Z",
      "activatedAt": "2026-07-01T11:12:00.000Z"
    },
    {
      "name": "rag_default_col-123_20260701t110000_000z",
      "tenantId": "default",
      "collectionId": "col_123",
      "version": "20260701t110000_000z",
      "status": "delete_pending",
      "chromaConfiguration": {
        "hnsw": {
          "space": "cosine"
        }
      },
      "createdAt": "2026-07-01T11:00:00.000Z",
      "activatedAt": "2026-07-01T11:03:00.000Z",
      "retiredAt": "2026-07-01T11:12:00.000Z",
      "deleteAfter": "2026-07-01T11:12:00.000Z"
    }
  ]
}
```

Notes:

- Records are returned newest-first by creation time.
- This endpoint is intended for operator visibility into zero-downtime rebuilds and retention cleanup, not for public clients.
- The response can include `building`, `active`, `retired`, `failed_build`, `delete_pending`, `cleanup_failed`, and `deleted` records.
- `retired` is a previously active physical collection that has been superseded by a newer active version and is awaiting the retention window before it moves to `delete_pending`.
- `delete_pending` and `cleanup_failed` indicate retention/cleanup work that is still pending or needs retry.
- `failed_build` indicates a target physical collection that never became active.
- Response includes `Cache-Control: no-store`.

### `GET /v1/admin/audit-log`

Returns the persisted operational audit log in newest-first order.

Supported query params:

- `collectionId`
- `operation`
- `limit`
- `cursor`

`collectionId` ve `operation` tekrar eden query param olarak gönderilebilir; backend bunları çoklu seçim filtreleri olarak işler.

Example response:

```json
{
  "auditLog": [
    {
      "timestamp": "2026-07-01T11:20:00.000Z",
      "collectionId": "col_123",
      "operation": "query",
      "status": "succeeded",
      "requestId": "audit-query-ok",
      "userId": "local-dev",
      "physicalCollection": "rag_default_col-123_20260701t112000_000z",
      "message": "Query completed.",
      "details": {
        "method": "POST",
        "path": "/v1/rag/collections/col_123/query",
        "statusCode": 200
      }
    }
  ],
  "nextCursor": "opaque-cursor"
}
```

Notes:

- `collectionId` and `operation` are optional filters; both can be supplied multiple times for an OR filter over exact matches.
- Recorded operations include `collection_create`, `collection_update` (with `details.changedFields`: the names of the settings that changed, never their values), `delete` (collection), `document_upload`, `document_delete`, `reindex`, `job_cancel`, `job_delete`, `job_delete_batch`, `access_key_create`, `access_key_update`, `access_key_delete`, `query` and `retrieve`, plus index job events (`index_job`). Reading a job (`GET /v1/admin/jobs/:jobId` and `/events`) is not recorded. `GET /v1/admin/audit-log/operations` lists the ones in the tenant's log.
- When `collectionId` is provided, the route applies the same tenant visibility checks as other collection-scoped admin endpoints, one collection at a time.
- Another tenant's collection returns `403 COLLECTION_FORBIDDEN`; an unknown collection returns `404 COLLECTION_NOT_FOUND`.
- `limit` is capped by the backend, and `nextCursor` is opaque.
- The endpoint is tenant-scoped and returns `Cache-Control: no-store`.
- `details` is safe JSON metadata for operator troubleshooting; render it with escaped text, not raw HTML.

### `GET /v1/admin/audit-log/operations`

The distinct operation names in the tenant's audit log, sorted, for an operation filter: `{ "operations": ["document_upload", "query", "reindex"] }`. Capability: `read`. Returns `Cache-Control: no-store`.

### `POST /v1/admin/collections/validate`

Validates a create draft without mutating state.

Example request:

```json
{
  "displayName": "Validation Draft",
  "chunkSize": 64,
  "chunkOverlap": 64,
  "embeddingProvider": "builtin",
  "embeddingModel": "onnx-community/embeddinggemma-2-ONNX"
}
```

Example response:

```json
{
  "blockers": [
    {
      "code": "COLLECTION_CHUNK_OVERLAP_INVALID",
      "message": "chunkOverlap (64) must be smaller than chunkSize (64).",
      "recommendedAction": "Reduce chunkOverlap so it stays smaller than chunkSize before saving or re-indexing."
    }
  ],
  "warnings": [
    {
      "code": "EMBEDDING_MODEL_NOT_DOWNLOADED",
      "message": "Built-in embedding model onnx-community/embeddinggemma-2-ONNX is not downloaded yet; it is downloaded on the first indexing (~346 MB).",
      "recommendedAction": "No action needed: the built-in embedding model is downloaded automatically on the first indexing (one time)."
    }
  ],
  "recommendedActions": [
    "Reduce chunkOverlap so it stays smaller than chunkSize before saving or re-indexing.",
    "No action needed: the built-in embedding model is downloaded automatically on the first indexing (one time)."
  ],
  "impact": {
    "reindexRequired": true,
    "immediateFields": [
      "displayName"
    ],
    "reindexFields": [
      "chunkSize",
      "chunkOverlap",
      "embeddingProvider",
      "embeddingModel"
    ],
    "note": "New collections must be re-indexed before indexed settings become active."
  }
}
```

### `POST /v1/admin/collections/:collectionId/validate`

Validates an update draft by overlaying the patch on the persisted collection.

Key behaviors:

- Accepts an empty object.
- Respects tenant scope.
- Does not mutate collection or job state.
- Returns `impact.immediateFields` and `impact.reindexFields`.
- Checks the collection's documents: `NO_INDEXABLE_DOCUMENTS` ("This collection has no documents.") when its folder is missing or has no supported documents, with the action to upload documents and re-index. With an empty draft (the check before a re-index) it is a blocker. When the draft changes an index setting, it is only a warning: settings can be saved before documents are uploaded. `INDEXING_SOURCE_UNREADABLE` appears only for a real read error ("The documents of this collection cannot be read. ..."): check that the server can read its data folder (with Docker: the `./data` volume and its permissions). A create draft never checks documents, because a new collection has none.
- `sourcePath` is not accepted in a draft (`400 INVALID_REQUEST_BODY`), and `impact.reindexFields` never contains it.

### `PATCH /v1/admin/collections/:collectionId`

Persists a collection patch and returns the updated collection DTO.

Example request:

```json
{
  "displayName": "API Patched Collection",
  "description": null,
  "embeddingProvider": "openai-compatible",
  "embeddingModel": "embed-patched-http",
  "distanceMetric": "ip",
  "chunkSize": 321,
  "chunkOverlap": 12,
  "retrievalK": 11,
  "retrievalDistanceThreshold": 0.33
}
```

Notes:

- Unknown body keys are rejected with `400 INVALID_REQUEST_BODY`. This includes `chatModel`: collections no longer have a chat model (the optional chat LLM is global).
- Patching reindex-bound fields usually changes `collection.indexState` to `reindex_required`.
- After patching `embeddingProvider` or `embeddingModel`, public RAG reads keep using the snapshotted active embedding (`activeEmbeddingProvider` / `activeEmbeddingModel`) until reindex succeeds.
- `PATCH` itself does not run the embedding preflight; use the validate endpoint to check a new embedding first (embedding readiness codes such as `EMBEDDING_MODEL_UNSUPPORTED`, `EMBEDDING_PROVIDER_NOT_CONFIGURED`, `EMBEDDING_PROVIDER_UNREACHABLE`, `EMBEDDING_MODEL_MISSING` appear as blockers, `EMBEDDING_MODEL_NOT_DOWNLOADED` / `EMBEDDING_MODEL_UNVERIFIED` as warnings). The reindex preflight checks it again before a job starts.

### `DELETE /v1/admin/collections/:collectionId`

Soft-deletes the collection and returns `204 No Content`.

Behavior:

- The collection disappears from subsequent public and admin lookups.
- Any running jobs associated with the collection are aborted.
- The collection's documents folder (`data/collections/<collection id>`) and its documents are deleted.

### `POST /v1/admin/collections/:collectionId/reindex`

Starts an asynchronous indexing job.

Optional body (no body, or `{}`, means `"auto"`):

```json
{ "mode": "full" }
```

- `"auto"` (default): **incremental re-index** when possible. Files whose bytes did not change since the active index (same path and SHA-256) are not parsed, chunked or embedded again: their chunks are copied with their stored vectors from the active index into the new index version. Changed and new files are read and embedded as usual; deleted files are left out. Blue/green is unchanged: the new version only becomes active when the job succeeds.
- Copying is only safe when nothing that turns a file into chunks and vectors changed, so the job rebuilds everything instead, and says why in `fullReason`, when: there is no active index (`no_active_index`), its settings are unknown (`snapshot_missing`), it was built with another loader/chunker version or other versions of the packages that read and split files (`format_version_changed`, see `formatFingerprint` in the index snapshot; indexes built before incremental re-index are rebuilt fully once), the embedding provider, model or service changed, or the service now points at another URL (`embedding_changed`), `chunkSize` or `chunkOverlap` changed (`chunk_settings_changed`), `distanceMetric` changed (`distance_metric_changed`), the active index could not be read (`active_index_unreadable`), or it listed fewer chunks than it holds (`active_index_incomplete`). A file is also re-read (not copied) when its stored chunks have a gap in their order. The listing of the active index reads ids and metadata only; texts and vectors are read per write slice by id. When a slice cannot be read (or a stored chunk has no vector), those chunks are embedded instead (event `CHUNK_COPY_FALLBACK`), with the text taken from the stored chunk or, if that is missing too, from the unchanged file read again.
- `"full"`: always read and embed every file (`fullReason: "requested"`).
- The result is the same as a full re-index: the same chunk ids, texts, metadata (`chunkIndex`, `collectionVersion` and `physicalCollection` are set for the new version) and vectors, and the same file, document and chunk counts.
- An unknown `mode` or any other field returns `400 INVALID_REQUEST_BODY`.

Example response:

```json
{
  "job": {
    "id": "job_001",
    "collectionId": "col_123",
    "status": "queued",
    "targetPhysicalCollection": "col_123_v2",
    "requestedMode": "auto"
  }
}
```

Notes:

- Returns `202 Accepted`.
- If a reindex is already active, the backend returns `409 COLLECTION_INDEX_ALREADY_RUNNING` (`details.jobId`, `details.status`). This is checked before the model preflight.
- Before queueing, the backend runs the same cheap embedding preflight as create on the collection's saved `embeddingProvider` / `embeddingModel` (the job builds with that pair). It never downloads or embeds: a built-in model only has to be in the catalog (if it is not downloaded yet, the job downloads it once before embedding), and an `openai-compatible` model is checked with a free `GET {embedding.baseUrl}/models`. On failure no job starts: `422 UNAVAILABLE_MODEL`, `422 EMBEDDING_PROVIDER_NOT_CONFIGURED`, or `503 EMBEDDING_PROVIDER_UNREACHABLE`. The chat LLM is never involved in indexing, so a retrieve-only deployment can still index.
- When the job succeeds, the collection's `activeEmbeddingProvider` / `activeEmbeddingModel` become the job's `targetEmbeddingProvider` / `targetEmbeddingModel`.
- Reindex is one of the rate-limited operations.
- A job of a collection without documents fails with "This collection has no indexable documents. Upload documents (.txt, .md, .pdf, .doc, .docx), then re-index."

## Embedding services

Connections to OpenAI-compatible embedding APIs, per tenant. A collection with the `openai-compatible` provider uses one (`embeddingServiceId`). Changes take effect immediately: clients and checks are cached per service and are rebuilt when its URL or key changes, so no restart is needed. The admin panel's **Embedding services** view uses exactly these endpoints.

- The `builtin` entry is the built-in model that runs inside the backend. It is listed first, read-only, with its `models` and `collectionCount`, so the list shows every embedding the tenant's collections can use. It is not a connection: a collection picks it with `"embeddingProvider": "builtin"` (`embeddingServiceId: "builtin"` returns `400`); `PATCH`/`DELETE` return `409 EMBEDDING_SERVICE_READ_ONLY` and `/test` returns `400`. It is not part of `GET /v1/admin/models` `embeddingServices`.
- The `server` service is the one from `.env` / config (`RAG_EMBEDDING_BASE_URL`, `RAG_EMBEDDING_API_KEY`, `embedding.baseUrl`). It is listed read-only (`PATCH`/`DELETE` return `409 EMBEDDING_SERVICE_READ_ONLY`). Collections created before embedding services existed use it.
- API keys are stored in plain text in the registry (`data/registry.sqlite`) and never returned: responses only say `apiKeyConfigured`. They are redacted from error messages and job errors.
- Managing services needs the `manageEmbeddingServices` capability (admin role) when admin auth is on. While admin auth is off, anyone who can reach the server can manage them; responses then carry a `warnings` entry saying so.
- Whoever manages a service decides where document text is sent for embedding, and the server makes requests to the URL given (`http`/`https` only; redirects are never followed, neither in checks nor in embedding requests). Do not expose the server without admin auth.

### `GET /v1/admin/embedding-services`

```json
{
  "services": [
    { "id": "builtin", "name": "Built-in (inside the backend)", "baseUrl": null, "apiKeyConfigured": false, "source": "builtin", "readOnly": true, "configured": true, "collectionCount": 3, "models": ["onnx-community/embeddinggemma-2-ONNX"] },
    { "id": "server", "name": "Server (.env / config)", "baseUrl": "http://host.docker.internal:11434/v1", "apiKeyConfigured": false, "maxParallelRequests": 1, "maxParallelRequestsEnv": "RAG_EMBEDDING_MAX_PARALLEL_REQUESTS", "source": "server", "readOnly": true, "configured": true, "collectionCount": 2 },
    { "id": "openai-4f2a9c1b7e", "name": "OpenAI", "baseUrl": "https://api.openai.com/v1", "apiKeyConfigured": true, "maxParallelRequests": 4, "source": "panel", "readOnly": false, "configured": true, "collectionCount": 1, "createdAt": "2026-11-19T10:00:00.000Z", "updatedAt": "2026-11-19T10:05:00.000Z" }
  ],
  "warnings": ["Admin auth is off: anyone who can reach this server can change where documents are sent for embedding. Turn on admin auth before other people can reach it."]
}
```

`collectionCount` counts the collections whose saved or active embedding uses the service. `maxParallelRequests` is how many indexing calls the service gets at once (the merged search call always goes beside them); the `server` entry's comes from `RAG_EMBEDDING_MAX_PARALLEL_REQUESTS` (`maxParallelRequestsEnv`), the built-in model has none (one call at a time). When `RAG_EMBEDDING_BASE_URL` is not set, the `server` entry has `configured: false` and `baseUrl: null`.

### `POST /v1/admin/embedding-services`

`{ "name": "OpenAI", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-...", "maxParallelRequests": 4 }` → `201 { "service": {...}, "warnings": [...] }`. `apiKey` is optional; `maxParallelRequests` (1 to 64, default 1) is how many requests the service really handles at once: RAGStation cannot check it, sends at most that many and queues the rest; `baseUrl` must be `http(s)` (a trailing `/` is removed); names are unique per tenant (`400` otherwise). When another service (or `server`) already uses the same URL, the request still succeeds and `warnings` says which one; that is fine with a different API key. `PATCH` with a new `baseUrl` warns the same way.

### `PATCH /v1/admin/embedding-services/:serviceId`

Any of `name`, `baseUrl`, `apiKey` (`null` removes the stored key; leaving it out keeps it), `maxParallelRequests`. Collections that use the service pick up the change on their next request, without a restart; no re-index is needed (the model is unchanged).

### `DELETE /v1/admin/embedding-services/:serviceId`

`204`, or `409 EMBEDDING_SERVICE_IN_USE` with `details.collections` (`[{ id, displayName }]`) while any collection still uses it; switch those collections to another service and re-index, or delete them, first.

### `POST /v1/admin/embedding-services/test`

`{ "serviceId": "openai-4f2a9c1b7e" }` (a saved service, or `server`) or `{ "baseUrl": "...", "apiKey": "..." }` (before saving). A free `GET {baseUrl}/models`; nothing is embedded and nothing is stored. Response: `{ "id", "name", "reachable", "authOk", "models": [...], "error"?, "ok" }`. Needs `manageEmbeddingServices` but no action token (like validate).

## Chat services and the chat choice

The optional chat LLM that answers `/query` (`POST /v1/rag/collections/:id/query`). Two parts:

- **Chat services**: connections to OpenAI-compatible chat completions APIs (Ollama `/v1`, OpenAI, OpenRouter, LM Studio, vLLM, ...), per tenant. Same endpoints and rules as the [embedding services](#embedding-services), under `/v1/admin/chat-services`.
- **The chat choice** (`/v1/admin/chat-settings`): which chat service and model answer `/query` for the tenant. One choice per tenant, used by all its collections.

Which chat LLM answers `/query`:

1. the tenant's choice, when it has one (`source: "tenant"`);
2. otherwise the `server` chat LLM from `.env` / config (`RAG_CHAT_BASE_URL` + `RAG_CHAT_MODEL`, `source: "server"`);
3. otherwise none: the tenant is retrieve-only and `/query` returns `503 CHAT_NOT_CONFIGURED` (`source: "none"`).

If the chosen service stops existing (for example `server` was chosen and `RAG_CHAT_BASE_URL` was removed later), `/query` returns `503 CHAT_NOT_CONFIGURED` with the reason; it never falls back to another service. Every change takes effect on the next request; no restart is needed. `temperature`, `maxTokens` and `maxContextTokens` stay global config settings (`chat.*` in the YAML) and apply to every chat service.

The choice decides where questions and retrieved document text are sent, so changing services or the choice needs the `manageChatServices` capability (admin role) when admin auth is on. While admin auth is off, anyone who can reach the server can do it; responses then carry a `warnings` entry saying so. API keys are stored in plain text in the registry, never returned (`apiKeyConfigured` only), and redacted from errors. Only `http`/`https` URLs are accepted, and redirects are never followed.

### `GET /v1/admin/chat-services`

```json
{
  "services": [
    { "id": "server", "name": "Server (.env / config)", "baseUrl": "http://host.docker.internal:11434/v1", "apiKeyConfigured": false, "maxParallelRequests": 1, "maxParallelRequestsEnv": "RAG_CHAT_MAX_PARALLEL_REQUESTS", "source": "server", "readOnly": true, "configured": true, "inUse": false, "defaultModel": "gemma3:4b" },
    { "id": "openrouter-8c1d2e3f4a", "name": "OpenRouter", "baseUrl": "https://openrouter.ai/api/v1", "apiKeyConfigured": true, "maxParallelRequests": 4, "source": "panel", "readOnly": false, "configured": true, "inUse": true, "createdAt": "2026-11-20T10:00:00.000Z", "updatedAt": "2026-11-20T10:00:00.000Z" }
  ],
  "warnings": ["Admin auth is off: anyone who can reach this server can change where questions and document text are sent for answer generation. Turn on admin auth before other people can reach it."]
}
```

`inUse` marks the service that answers `/query` for the tenant now (its choice, or `server` while there is none). `server` is always listed; without `RAG_CHAT_BASE_URL` it has `configured: false` and `baseUrl: null`. `defaultModel` is the model from `.env` / config. `maxParallelRequests` is how many answers the service generates at once, as its admin set it (the `server` entry: `RAG_CHAT_MAX_PARALLEL_REQUESTS`).

**The LLM is outside RAGStation.** RAGStation manages retrieval for many collections, users and jobs itself. Answer generation (query) runs on the LLM server you connect; that server decides how many answers are generated at once and how fast. RAGStation sends up to the chat service's maxParallelRequests requests at once, keeps the rest in its own queue and reports the wait (generation_queued, generationQueueMs). Waiting inside the LLM server is not visible to RAGStation and counts as generationMs. Set `maxParallelRequests` to what the LLM server really handles (Ollama: `OLLAMA_NUM_PARALLEL`; a cloud API: its concurrency limit). A higher value does not make answers faster: it moves the wait into the LLM server, where RAGStation cannot see it.

### `POST /v1/admin/chat-services`, `PATCH /v1/admin/chat-services/:serviceId`, `POST /v1/admin/chat-services/test`

The same bodies and responses as the embedding services endpoints: `{ "name", "baseUrl", "apiKey"?, "maxParallelRequests"? }` → `201 { "service", "warnings" }`; `PATCH` takes any of `name`, `baseUrl`, `apiKey` (`null` removes the key), `maxParallelRequests` (1 to 64) and the next `/query` uses the change, without a restart; `/test` takes `{ "serviceId" }` or `{ "baseUrl", "apiKey"? }` and makes a free `GET {baseUrl}/models` (no generation, nothing stored). Names are unique per tenant; a URL that another chat service already uses only adds a warning. `server` is read-only (`409 CHAT_SERVICE_READ_ONLY`).

### `DELETE /v1/admin/chat-services/:serviceId`

`204`, or `409 CHAT_SERVICE_IN_USE` (with `details.chatSettings`) while it is the tenant's choice: choose another one or reset the choice first.

### `GET /v1/admin/chat-settings`

The tenant's effective chat LLM, with a free, cached availability check (never a generation):

```json
{
  "source": "tenant",
  "serviceId": "openrouter-8c1d2e3f4a",
  "serviceName": "OpenRouter",
  "model": "openai/gpt-4o-mini",
  "queryEnabled": true,
  "status": {
    "ok": true,
    "code": "CHAT_MODEL_AVAILABLE",
    "message": "Chat model openai/gpt-4o-mini is available at https://openrouter.ai/api/v1.",
    "reachable": true,
    "authOk": true,
    "modelListed": true,
    "availableModels": ["openai/gpt-4o-mini"]
  },
  "updatedAt": "2026-11-20T10:01:00.000Z",
  "updatedBy": "admin"
}
```

- `source`: `tenant` (a choice was saved), `server` (no choice; `.env` / config is used) or `none` (retrieve-only; `serviceId` and `model` are `null`).
- `status.code` is one of the readiness codes: `CHAT_MODEL_AVAILABLE`, `CHAT_MODEL_UNVERIFIED` (the service does not list models), `CHAT_MODEL_MISSING`, `CHAT_PROVIDER_UNREACHABLE`, `CHAT_PROVIDER_AUTH_FAILED`, `CHAT_SERVICE_NOT_FOUND` (the chosen service is gone) or `CHAT_NOT_CONFIGURED`.
- `updatedAt` / `updatedBy` are `null` when there is no saved choice.

### `PUT /v1/admin/chat-settings`

`{ "serviceId": "openrouter-8c1d2e3f4a", "model": "openai/gpt-4o-mini" }` → `200 { "settings": {...as GET}, "warnings": [...] }`. `serviceId` is a chat service id or `server` (to use the server's connection with another model).

- Unknown service, another tenant's service, or `server` while `RAG_CHAT_BASE_URL` is not set: `404 CHAT_SERVICE_NOT_FOUND`.
- The service lists its models and `model` is not among them: `422 CHAT_MODEL_MISSING` with `details.availableModels`; nothing is saved.
- The service is unreachable or rejects the key: the choice **is saved** (chat is optional and can be set up before the service runs) and `warnings` says why it cannot be used yet. `status` and `/query` report the problem until it is fixed.

### `DELETE /v1/admin/chat-settings`

Removes the tenant's choice → `200 { "settings": {...} }`: the tenant goes back to the server's chat LLM, or to retrieve-only when there is none.

## Documents of a collection

Upload, list, replace and delete the documents of a collection. Every collection's documents live in its own folder, `data/collections/<collection id>`. The admin panel's Documents tab uses exactly these endpoints.

- After an upload (new or replaced document), the collection's `indexState` becomes `reindex_required` with `documentsChanged: true` until the next successful reindex (`POST /v1/admin/collections/:collectionId/reindex`). Until then, searches use the previous content.
- A delete takes effect in search right away: the document's chunks are removed from the active index, so no reindex is needed (and the last document of a collection can be removed too).

Rules for every upload and delete:

- While a reindex job of the collection is queued or running, uploads and deletes return `409 COLLECTION_INDEX_ALREADY_RUNNING` (`details.jobId`, `details.status`).
- Supported types: `.txt`, `.md`, `.pdf`, `.doc`, `.docx`. File names are plain names (no paths), may not start with a dot, and may not contain `< > : " | ? *` or control characters. UTF-8 names (for example Turkish characters) are kept.
- Each file may be at most `uploads.maxFileSizeMb` (default 50 MB; larger files return `413 FILE_TOO_LARGE`), at most 20 files per request (`400 TOO_MANY_FILES`).
- With admin auth on, uploads and deletes need the `manageDocuments` capability (operator, admin) and an action token for the exact path, like other mutations.
- Files are written next to a temporary name and then renamed, so an interrupted upload never replaces an existing document.

### `GET /v1/admin/collections/:collectionId/files`

Lists the documents of any collection (read capability).

Example response:

```json
{
  "collectionId": "my-docs-1a2b3c4d5e",
  "files": [
    { "name": "handbook.pdf", "sizeBytes": 248331, "modifiedAt": "2026-11-18T10:12:03.000Z", "supported": true }
  ],
  "fileCount": 1,
  "totalBytes": 248331,
  "indexState": { "status": "reindex_required", "reindexRequired": true, "documentsChanged": true, "note": "Documents changed since the last index. Re-index to search the current documents." }
}
```

`indexState` is abbreviated here; it has the same shape as in `GET /v1/admin/collections/:collectionId`. `name` is the file name; `supported: false` marks files the indexer skips.

### `POST /v1/admin/collections/:collectionId/files`

Uploads one or more documents as `multipart/form-data`, each in a part named `files`. A file with the name of an existing document replaces it.

```bash
curl -F "files=@handbook.pdf" -F "files=@notes.md" \
  http://localhost:3010/v1/admin/collections/my-docs-1a2b3c4d5e/files
```

Example response (`201 Created`):

```json
{
  "collectionId": "my-docs-1a2b3c4d5e",
  "uploaded": [
    { "name": "handbook.pdf", "sizeBytes": 248331, "replaced": false },
    { "name": "notes.md", "sizeBytes": 1520, "replaced": true }
  ],
  "rejected": [
    { "name": "budget.xlsx", "code": "UNSUPPORTED_FILE", "reason": "Unsupported file type. Supported: .txt, .md, .pdf, .doc, .docx." }
  ],
  "indexState": { "status": "reindex_required", "reindexRequired": true, "documentsChanged": true }
}
```

Files that cannot be accepted are listed in `rejected` (`UNSUPPORTED_FILE` or `INVALID_FILE_NAME`) while the others are stored. If no file can be accepted, the response is `400 UNSUPPORTED_FILE` with the list in `details.rejected`. A request without files returns `400 INVALID_REQUEST_BODY`.

### `DELETE /v1/admin/collections/:collectionId/files/:fileName`

Deletes one document and returns `204 No Content`. URL-encode the name (for example `my%20notes.md`). An unknown name returns `404 DOCUMENT_NOT_FOUND`.

If the collection has an active index, the document's chunks are removed from it first, and the collection's `chunkCount` and `documentCount` are lowered accordingly and `indexedFileCount` by one; the document no longer appears in search results. If Chroma cannot be reached, the response is `503 COLLECTION_STORAGE_INCONSISTENT` and nothing is deleted, so the request can be retried.

## Using a collection from apps and websites

An app or a website reads a collection through the public RAG API with a **collection access key** (`Authorization: Bearer <key>`; rules, CORS and errors in [Access keys](./user_api_endpoints.md#access-keys-websites-and-cors)). Keys and the code that uses them are managed here; the admin panel's **Use in your app** tab is a client of these routes.

A key is **publishable**: a web page that uses it shows it to its visitors, so it is stored in plain text and returned to admins. What protects the collection is its scope: one collection, read only (list, detail, `ready`, `retrieve`, `query`), the websites in `allowedOrigins`, its own `maxRequestsPerMinute` (shared by everyone who uses it), and deleting it stops it at once. Deleting the collection deletes its keys. Every key route needs `manageAccessKeys` (admins); responses that contain a key have `Cache-Control: no-store`. Creating, changing and deleting a key are recorded in the collection's activity log (`access_key_create`, `access_key_update`, `access_key_delete`, with `details.accessKeyId` and `details.accessKeyName`).

Access key object:

```json
{
  "id": "ak_3f9c2a1b7d4e5f60",
  "collectionId": "docs-1a2b3c4d5e",
  "name": "Company website",
  "key": "rsk_Xy3...",
  "allowedOrigins": ["https://www.example.com"],
  "maxRequestsPerMinute": 60,
  "createdBy": "admin",
  "createdAt": "2026-11-27T10:00:00.000Z",
  "updatedAt": "2026-11-27T10:00:00.000Z",
  "lastUsedAt": null,
  "notes": [
    "It reads only the collection \"Docs\": its list entry, readiness, search (retrieve) and answers (query).",
    "Web pages on https://www.example.com may use it; pages on other websites are refused.",
    "Apps outside a browser (curl, Python, a server) can use it from anywhere: the website list only binds web pages.",
    "60 requests per minute in total, shared by everyone who uses it.",
    "Deleting it stops it at once."
  ],
  "warnings": []
}
```

The server writes the texts (clients show them as they are, so every client says the same):

- `notes`: what the key can do, written from its websites, its limit and the server's settings.
- `warnings` (`code`, `message`): what to watch out for with this key: `ACCESS_KEY_ANY_WEBSITE` (`allowedOrigins` has `*`).
- The `warnings` beside the keys (list, create, update) are about the server, once for all keys: `ADMIN_AUTH_OFF` (anyone can manage keys), `ACCESS_KEY_NOT_REQUIRED` (without a key, anyone who can reach the server can read every collection with an `x-tenant-id` header), and in the list `NO_ACCESS_KEYS` (the collection has none yet). The server-wide warnings say where the setting is changed: where the server runs (`.env` next to `docker-compose.yml`, or `config/rag.config.yaml`, then a restart), not in the admin panel, which shows the current values under **System health > Settings** (`server-info` → `publicApi`).

- `allowedOrigins`: websites whose pages may use the key, as `https://host[:port]` (no path; normalized to lower case, duplicates dropped), or `*` for every website (also pages opened from a file). Empty: no web page of another website, only server-side apps (curl, Python) and this server's own pages. At most 20.
- `maxRequestsPerMinute`: 0-10000; default: the server's `rateLimit.maxRequestsPerMinute`. `0` (no limit of its own, and no `X-RateLimit-*` headers) is only accepted while the server's limit is off; once that is turned on, such a key gets the server's limit.
- `lastUsedAt`: written at most once a minute.

### `GET /v1/admin/collections/:collectionId/access-keys`

`{ "accessKeys": [AccessKey, ...], "warnings": [{ "code", "message" }] }`, oldest first, with the server's warnings (see above).

### `POST /v1/admin/collections/:collectionId/access-keys`

Body: `{ "name": "Company website", "allowedOrigins": ["https://www.example.com"], "maxRequestsPerMinute": 60 }` (`name` 1-80 characters; the others optional). Returns `201 { "accessKey": AccessKey, "warnings": [{ "code", "message" }] }`. An invalid website or limit is `400 INVALID_REQUEST_BODY`.

### `PATCH /v1/admin/access-keys/:keyId`

Body: any of `name`, `allowedOrigins`, `maxRequestsPerMinute`. The key itself never changes (create a new key and delete the old one to replace it). Returns `{ "accessKey": AccessKey, "warnings": [{ "code", "message" }] }`, with the key's `notes` written from its new settings. An unknown key (or another tenant's) is `404 ACCESS_KEY_NOT_FOUND`.

### `DELETE /v1/admin/access-keys/:keyId`

Deletes (revokes) the key: `204 No Content`; requests with it get `401 ACCESS_KEY_INVALID` at once.

### `GET /v1/admin/collections/:collectionId/snippets`

Ready-to-use code that asks the collection through `/v1/rag`, generated by the server so every client shows the same. Capability: `read`. Query: `mode` (optional, `query` or `retrieve`; anything else is `400 INVALID_REQUEST_BODY`), `accessKeyId` (optional; needs `manageAccessKeys`, else `403 FORBIDDEN`; a key of another collection is `404 ACCESS_KEY_NOT_FOUND`) puts that key into the code; without it the code has a `YOUR_ACCESS_KEY` placeholder. `Cache-Control: no-store`.

```json
{
  "baseUrl": "https://rag.example.com",
  "baseUrlSource": "setting",
  "collection": { "id": "docs-1a2b3c4d5e", "displayName": "Docs" },
  "mode": "query",
  "defaultMode": "query",
  "queryAvailable": true,
  "accessKey": { "id": "ak_3f9c2a1b7d4e5f60", "name": "Company website", "allowedOrigins": ["https://www.example.com"] },
  "requireAccessKey": true,
  "warnings": [{ "code": "COLLECTION_NOT_INDEXED", "message": "..." }],
  "snippets": [
    { "id": "html-chatbot", "title": "HTML chatbot", "language": "html", "fileName": "chatbot.html", "description": "A complete chat page in one file: ... It works on https://www.example.com.", "warnings": [], "code": "<!DOCTYPE html>..." },
    { "id": "javascript", "title": "JavaScript", "language": "javascript", "description": "...", "warnings": [], "code": "..." },
    { "id": "curl", "title": "curl", "language": "bash", "description": "...", "warnings": [], "code": "..." },
    { "id": "python", "title": "Python", "language": "python", "fileName": "ask_collection.py", "description": "...", "warnings": [], "code": "..." }
  ]
}
```

- `baseUrl`: `server.publicBaseUrl` (`RAG_PUBLIC_BASE_URL`; `baseUrlSource: "setting"`), else the address this request was sent to (`"request"`; behind a proxy or a domain set the setting).
- `mode`: what the code asks for: `query` (a written answer with sources) or `retrieve` (the matching passages only, for apps that pass them to their own LLM). Without the `mode` parameter it is `defaultMode`: `query` when the tenant's chat LLM is ready (`queryAvailable`, exactly as `/query` decides), else `retrieve`. A chat LLM is optional: `query` can be chosen without one (with a `CHAT_NOT_CONFIGURED` warning); the HTML chatbot and the JavaScript then fall back to `/retrieve` whenever `/query` answers `503 CHAT_NOT_CONFIGURED` (none chosen yet, or it was removed later), and curl and Python say how to switch to `/retrieve`.
- The texts are written by the server for the chosen `mode` and key (clients show them as they are):
  - each sample's `description` says what it does and where it works (the key's websites, any website, or "replace YOUR_ACCESS_KEY");
  - each sample's `warnings` say what stops that sample: `ACCESS_KEY_NO_ORIGINS` for the HTML chatbot and the JavaScript when the key allows no website (curl and Python are not bound by websites);
  - `warnings` (`code`, `message`) say what stops every sample: `COLLECTION_NOT_INDEXED`, `CHAT_NOT_CONFIGURED` (worded for the chosen mode), `ACCESS_KEY_NOT_SELECTED` (worded for the caller: admins choose a key, others ask an admin for one), `BASE_URL_LOCALHOST` (the address is `localhost`, so the code works only on the server's computer) or else `BASE_URL_FROM_REQUEST`; both say where `RAG_PUBLIC_BASE_URL` / `server.publicBaseUrl` is set.
  - The server-wide key warnings (`ADMIN_AUTH_OFF`, `ACCESS_KEY_NOT_REQUIRED`) are with the access keys, not repeated here.
- The code: a single-file HTML chatbot (no libraries), a JavaScript `askCollection(question)` (browsers and Node.js 18+), a curl command and a Python `ask_collection(question)` (standard library only). Every value in the code is escaped for its language, so a collection name cannot break out of a string, a comment or the page. Each question is answered on its own: the API keeps no conversation history.

## Job Endpoints

Job statuses:

- `queued`
- `running`
- `succeeded`
- `failed`
- `cancelled`

### `GET /v1/admin/jobs`

Lists tenant-visible jobs.

Supported query params:

- `collectionId`
- `status`
- `limit`
- `cursor`

Notes:

- `status` may be repeated or comma-separated.
- Valid status filter values are `queued`, `running`, `succeeded`, `failed`, `cancelled`.
- Response includes `Cache-Control: no-store`.
- `nextCursor` is opaque and may be `null`.
- `collection` can be `null` for a job row if the collection snapshot is no longer available.
- Queued and running jobs carry `progress` (see `GET /v1/admin/jobs/:jobId`); finished jobs do not.
- Every job carries `collectionExists` and `isLatestForCollection` (see `GET /v1/admin/jobs/:jobId`).

Example response:

```json
{
  "jobs": [
    {
      "job": {
        "id": "job_001",
        "collectionId": "col_123",
        "tenantId": "default",
        "status": "running",
        "targetPhysicalCollection": "col_123_v2",
        "targetVersion": "v2",
        "targetEmbeddingProvider": "builtin",
        "targetEmbeddingModel": "onnx-community/embeddinggemma-2-ONNX",
        "targetChromaConfiguration": {
          "hnsw": {
            "space": "cosine"
          }
        },
        "collectionExists": true,
        "isLatestForCollection": true,
        "queuePosition": null,
        "progress": {
          "step": 5,
          "stepCount": 6,
          "percent": 78,
          "message": "Embedding chunks (264 of 340).",
          "indexedFileCount": 12,
          "chunkCount": 340,
          "stage": "embedding",
          "itemsCompleted": 264,
          "itemsTotal": 340,
          "unit": "chunks",
          "updatedAt": "2026-06-27T20:01:58.000Z"
        },
        "createdAt": "2026-06-27T20:00:00.000Z",
        "updatedAt": "2026-06-27T20:02:00.000Z"
      },
      "collection": {
        "id": "col_123",
        "displayName": "Tax Rulings 2026",
        "status": "indexing"
      }
    }
  ],
  "nextCursor": "opaque-cursor"
}
```

### `GET /v1/admin/jobs/:jobId`

Returns one job.

Notes:

- Job lookup is tenant-scoped.
- A different tenant receives `404 ROUTE_NOT_FOUND`, not `403`.
- Response includes the `targetPhysicalCollection`, which is useful for operational troubleshooting.
- A queued or running job has `progress`, summarized by the server from its events: `step` and `stepCount` (build step, or `null` before the first one), `percent` (0-100 or `null`), `message` (the last step reported), `indexedFileCount` (files with indexable content, once the source is read) and `chunkCount` (once chunking is done). Clients show it as is; finished jobs have no `progress`. It also has `stage` (inside step 5: `"copying"`, `"embedding"` or `"writing"`, otherwise `null`), `itemsCompleted`, `itemsTotal` and `unit` (taken from the latest event that reports progress) and `updatedAt` (when that event was recorded; shows that a slow job is still alive). All of these are always present and `null` when not known.
- Every job (here and in the list) carries how it builds (see `POST /v1/admin/collections/:collectionId/reindex`): `requestedMode` (`auto` or `full`, what was asked), `mode` (`incremental` or `full`; `null` until the build decides, right after it starts), `fullReason` (why a `full` job rebuilds everything; `null` for incremental jobs), and `reusedFileCount` / `reusedChunkCount` (files and chunks copied from the active index; `0` for full jobs, `null` until the source was read). They are set while the job runs, so a client can show "Reused N files / M chunks" before it ends. Events: `INDEX_MODE_SELECTED` (`details.mode`, `details.fullReason`) before the source is read; for incremental jobs `CHUNKING_COMPLETED` adds `details.reusedFileCount` and `details.reusedChunkCount`, step 5 reports copying with `CHUNKS_REUSED`, and `CHUNK_COPY_FALLBACK` says when copied chunks had to be embedded instead (they then do not count in `reusedChunkCount`).
- Every job (here and in the list) has two server-computed booleans: `collectionExists` (the job's collection still exists for the tenant; `false` once it was deleted) and `isLatestForCollection` (no newer job, by `createdAt` and then `id`, exists for the same collection, whatever its status). A client offers "re-index" on a `failed` job only when both are `true`: re-indexing starts a new job from the collection's current settings (`POST /v1/admin/collections/:collectionId/reindex`); it does not repeat the old job.
- `queuePosition` (server-computed): for a `queued` job that waits for a free slot (`limits.maxConcurrentIndexJobs`), its place in the queue (`1` = next to start); `null` for every other job. While it waits, its `progress.message` says how many jobs are ahead of it, for example `"Waiting for 2 other index jobs (2 run at a time)."`, and its events include `JOB_WAITING_FOR_SLOT` (a static record, message `"Waiting for a free index slot."`; the live count is only in `progress.message` and `queuePosition`). Jobs start in queue order; cancelling a queued job takes it out of the queue. Queued jobs survive a server restart and are resumed in their order.
- A succeeded job has `indexedFileCount` (files indexed), `documentCount` (loaded document parts: a PDF gives one per page, so this is not the number of files) and `chunkCount`.

### `GET /v1/admin/jobs/:jobId/events`

Returns the persisted event timeline for one job.

Example response:

```json
{
  "jobId": "job_001",
  "events": [
    {
      "id": "job_001:evt:1",
      "jobId": "job_001",
      "tenantId": "default",
      "collectionId": "col_123",
      "sequence": 1,
      "status": "queued",
      "stage": "queued",
      "code": "JOB_QUEUED",
      "level": "info",
      "message": "Job queued for execution.",
      "progress": {
        "phase": 1,
        "phaseCount": 6
      },
      "createdAt": "2026-06-30T10:00:00.000Z"
    },
    {
      "id": "job_001:evt:4",
      "jobId": "job_001",
      "tenantId": "default",
      "collectionId": "col_123",
      "sequence": 4,
      "status": "running",
      "stage": "loading_source",
      "code": "SOURCE_ANALYSIS_COMPLETED",
      "level": "info",
      "message": "Indexing source analysis completed.",
      "details": {
        "fileCount": 12,
        "indexedFileCount": 11,
        "parsedSourceDocumentCount": 87,
        "unsupportedFileCount": 1
      },
      "progress": {
        "phase": 3,
        "phaseCount": 6,
        "itemsCompleted": 87,
        "unit": "documents"
      },
      "createdAt": "2026-06-30T10:00:04.000Z"
    }
  ]
}
```

Notes:

- Events are returned in ascending `sequence` order.
- `status` remains one of `queued`, `running`, `succeeded`, `failed`, `cancelled`; use `stage` and `code` for the finer-grained timeline.
- `progress.phase` / `progress.phaseCount` describe stage progress, not a fake byte-level percentage.
- Step 5 (embedding and writing chunks) is done in slices of 64 chunks. Each slice is embedded in small groups (the provider's batch size: 4 for `builtin`, 64 for `openai-compatible`) and then written. In an incremental job the slice's copied chunks take their stored text and vector from the active index (no model call). Between `VECTOR_INDEXING_STARTED` and `VECTOR_INDEXING_COMPLETED`, `CHUNKS_REUSED` events (message `Copying unchanged chunks (64 of 900).`, `details.chunksCopied`; the job's `progress.stage` is `"copying"`), `CHUNKS_EMBEDDED` events (message `Embedding chunks (16 of 176).`, counting only the chunks that are embedded, `details.chunksEmbedded`) and `CHUNKS_WRITTEN` events (`details.chunksWritten`) report `progress.itemsCompleted` (copied plus embedded) of `progress.itemsTotal` chunks. A slice is written only after it is fully embedded, so written never exceeds embedded. On an external embedding service with `maxParallelRequests` above 1, that many slices are worked on at once, so `details.chunksWritten` (chunks written) can be below `progress.itemsCompleted` (copied plus embedded); with the built-in model the slices go one after another. A cancel takes effect after the embedding group or write that is running.
- Throttling: a `CHUNKS_REUSED`, `CHUNKS_EMBEDDED` or `CHUNKS_WRITTEN` event is written only when at least 2 seconds have passed since the previous progress event of step 5, or when progress grew by at least 5% of the total since then. No event is written for the final chunk; `VECTOR_INDEXING_COMPLETED` covers it. `percent` of a running job follows the embedding progress within step 5 and never goes backwards.
- `details` contains stage-specific metrics such as parsed document count, chunk count, unsupported file count, and the target physical collection name.
- Response includes `Cache-Control: no-store`.

### `DELETE /v1/admin/jobs/:jobId`

Deletes a terminal job and returns `204 No Content`.

Rules:

- Allowed only for `succeeded`, `failed`, or `cancelled` jobs.
- For `queued` or `running`, the backend returns `400 INVALID_JOB_STATUS`.

### `POST /v1/admin/jobs/bulk-delete`

Deletes multiple terminal jobs.

Request body:

```json
{
  "jobIds": [
    "job_001",
    "job_002"
  ]
}
```

Rules:

- Every provided job must exist for the current tenant.
- Every provided job must already be terminal.
- If any job is queued or running, the whole request fails with `400 INVALID_JOB_STATUS`.
- Success returns `204 No Content`.

### `POST /v1/admin/jobs/:jobId/cancel`

Cancels a queued or running job and returns `204 No Content`.

Rules:

- Allowed only for `queued` or `running`.
- If the job is already terminal, the backend returns `400 INVALID_JOB_STATUS`.
- After cancellation, refetch collection detail and public readiness because collection status can change immediately.
- A cancel is not a failure: the collection goes back to `ready` when it has an active index, otherwise to `creating` (not indexed yet).

## Admin Error Codes

| Code | HTTP status | Meaning |
| --- | --- | --- |
| `INVALID_REQUEST_BODY` | `400` or `413` | Invalid create, update, validate, cursor, or bulk-delete payload, or JSON body too large |
| `UNAUTHORIZED` | `401` | Admin auth is enabled and the request has no valid session |
| `FORBIDDEN` | `403` | The current admin role cannot perform this action, or the action token is missing/invalid for a protected mutation |
| `COLLECTION_FORBIDDEN` | `403` | Another tenant owns the collection |
| `COLLECTION_NOT_FOUND` | `404` | Collection does not exist |
| `COLLECTION_INDEX_ALREADY_RUNNING` | `409` | A reindex job is already active (also returned by document uploads and deletes while it runs) |
| `FILE_TOO_LARGE` | `413` | An uploaded file is larger than `uploads.maxFileSizeMb` |
| `TOO_MANY_FILES` | `400` | More than 20 files in one upload request |
| `UNSUPPORTED_FILE` | `400` | None of the uploaded files has a supported type and a valid name; see `details.rejected` |
| `DOCUMENT_NOT_FOUND` | `404` | The document to delete does not exist in the collection |
| `EMBEDDING_SERVICE_NOT_FOUND` | `404` | The embedding service does not exist for this tenant (also when a collection names an unknown `embeddingServiceId`) |
| `EMBEDDING_SERVICE_IN_USE` | `409` | The embedding service is still used by collections (`details.collections`) |
| `EMBEDDING_SERVICE_READ_ONLY` | `409` | The `server` service comes from `.env` / config and cannot be changed through the API |
| `CHAT_SERVICE_NOT_FOUND` | `404` | The chat service does not exist for this tenant (also `PUT /chat-settings` with an unknown `serviceId`, or `server` while it is not configured) |
| `CHAT_SERVICE_IN_USE` | `409` | The chat service is the tenant's chat choice (`details.chatSettings`) |
| `CHAT_SERVICE_READ_ONLY` | `409` | The `server` chat service comes from `.env` / config and cannot be changed through the API |
| `CHAT_MODEL_MISSING` | `422` | `PUT /chat-settings`: the chat service does not offer the model (`details.availableModels`) |
| `ACCESS_KEY_NOT_FOUND` | `404` | The access key does not exist for this tenant (or, for snippets, not for this collection) |
| `COLLECTION_STORAGE_INCONSISTENT` | `503` | Document delete: the document's chunks could not be removed from the search index (Chroma unreachable); nothing was deleted, retry later |
| `INVALID_JOB_STATUS` | `400` | Job action was attempted in the wrong job state |
| `UNAVAILABLE_MODEL` | `422` | Create or reindex preflight: no embedding model for `openai-compatible`, a built-in model outside the catalog, or a model the embedding service does not offer; see `details.availableModels` and `details.recommendedActions` |
| `EMBEDDING_PROVIDER_NOT_CONFIGURED` | `422` | Create or reindex preflight: `openai-compatible` was chosen but `embedding.baseUrl` is not configured |
| `EMBEDDING_PROVIDER_UNREACHABLE` | `503` | Create or reindex preflight could not reach the embedding service or the API key was rejected; see `details.embeddingBaseUrl` |
| `ROUTE_NOT_FOUND` | `404` | Job lookup failed tenant scoping or the route is wrong |
| `RATE_LIMIT_EXCEEDED` | `429` | Reindex limit was hit |
| `INTERNAL_ERROR` | `500` | Required backend dependency is missing or another internal failure occurred |

## Structured Validation Errors

- Zod-backed payload validation failures usually include `details.issues`.
- Error responses may include `requestId`; log it and surface it in troubleshooting screens.

## Practical Frontend Rules

- Use validate endpoints before saving expensive changes.
- Use `impact.reindexRequired` to decide whether to offer an immediate reindex CTA.
- After a successful patch, trust the returned collection DTO rather than reconstructing state locally.
- Treat `nextCursor` as opaque.
- Never parse JSON from `204` responses.
