# HTTP Workflows

This file provides end-to-end request examples for the most important backend workflows.

Set these environment variables first:

```powershell
$BASE_URL = "http://localhost:3010"
$TENANT_ID = "default"
$USER_ID = "frontend-user"
$REQUEST_ID = [guid]::NewGuid().ToString()
$COOKIE_JAR = Join-Path $env:TEMP "rag-admin-cookie.txt"
```

## 0. System Readiness Diagnostics

### Summary readiness

```powershell
curl.exe -s "$BASE_URL/ready"
```

### Full readiness details

```powershell
curl.exe -s "$BASE_URL/ready?details=true"
```

### Strict readiness for deployment checks

```powershell
curl.exe -i "$BASE_URL/ready?details=true&strict=true"
```

Use `/ready` for environment or deployment diagnostics. For collection-specific UI behavior, use `GET /v1/rag/collections/:collectionId/ready`.

Answer generation is optional. Without a chat LLM (the shipped default) the summary reports `queryEnabled: false`, `queryReady: false`, `systemReadyFor: "retrieve-and-index"`, and still `ready: true`; `/retrieve` and indexing work, `/query` returns `503 CHAT_NOT_CONFIGURED`. With a chat LLM chosen (Chat services in the admin panel; `chatSource` is `tenant`, else `none`), `dependencies.chat` in `?details=true` shows the result of a cached `GET {baseUrl}/models` check of its service (never a generation).

`GET /ready` has no check of a default embedding: every collection has its own embedding, checked by its collection `/ready` (`modelAvailability`). With the `builtin` provider, `EMBEDDING_MODEL_NOT_DOWNLOADED` is a non-blocking warning until the first indexing downloads the model (about 346 MB, one time, into the `RAG_EMBEDDING_CACHE_DIR` folder). With an embedding service, it is a cached `GET {baseUrl}/models` check; `EMBEDDING_PROVIDER_UNREACHABLE`, `EMBEDDING_PROVIDER_AUTH_FAILED` and `EMBEDDING_MODEL_MISSING` block `index` for that collection.

## 1. Public RAG Flow

The examples send `x-tenant-id` (no access key). An app with a collection access key sends `-H "Authorization: Bearer $ACCESS_KEY"` instead; the key then decides the tenant and allows only its collection. A server with *Public API needs an access key* on (Settings > Apps & websites; the default) answers only requests with a key (or an admin session), so the `x-tenant-id` examples only work after an admin turned it off. Ready-to-use code for a collection: `GET /v1/admin/collections/:collectionId/snippets` (admin panel: **Use in your app**).

### List visible collections

```powershell
curl.exe -s `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/rag/collections"
```

### Load one public collection

```powershell
$COLLECTION_ID = "your-collection-id"

curl.exe -s `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/rag/collections/$COLLECTION_ID"
```

### Inspect one collection's readiness

```powershell
curl.exe -s `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/rag/collections/$COLLECTION_ID/ready"
```

Important:

- A `200` response does not automatically mean query is enabled.
- Check `capabilities.query`, `capabilities.retrieve`, `blockers`, and `warnings`.
- Without a chat LLM, `capabilities.query` is `false`, `modelAvailability.chatModel` is `null`, and `warnings` contains `CHAT_NOT_CONFIGURED`; `capabilities.retrieve` is unaffected.

### Retrieve evidence only

```powershell
curl.exe -s `
  -X POST `
  -H "content-type: application/json" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  -d '{"question":"What rulings exist on this topic?","k":5}' `
  "$BASE_URL/v1/rag/collections/$COLLECTION_ID/retrieve"
```

The response JSON includes the effective `embeddingProvider` and `embeddingModel` used for retrieval (always the pair the collection's active index was built with), and `timings` (where the time went).

To follow the request while it runs, ask for the stage stream (`-N` turns off curl's buffering):

```powershell
curl.exe -s -N `
  -X POST `
  -H "content-type: application/json" `
  -H "accept: text/event-stream" `
  -H "x-tenant-id: $TENANT_ID" `
  -d '{"question":"What rulings exist on this topic?"}' `
  "$BASE_URL/v1/rag/collections/$COLLECTION_ID/retrieve"
```

```text
event: stage
data: {"stage":"queued","waitingFor":"indexing"}

event: stage
data: {"stage":"embedding"}

event: stage
data: {"stage":"searching"}

event: result
data: {"question":"What rulings exist on this topic?", ... ,"timings":{"queueMs":812,"embeddingMs":95,"searchMs":14,"totalMs":930}}
```

`waitingFor: "indexing"` means the embedding model was busy with an index job's batch. The stream ends with one `result` or one `error` event (the same error envelope as without the stream). `/query` streams the same way, with `generation_queued` and `generating` after `searching`.

To see what the server is busy with (embedding queues, index jobs, slots in use):

```powershell
curl.exe -s "$BASE_URL/v1/admin/runtime"
```

Embedding-specific failures (also possible on `/query`):

- `503 EMBEDDING_PROVIDER_NOT_CONFIGURED`: the collection uses the `openai-compatible` provider but its embedding service no longer exists (add one in the admin panel, Embedding services).
- `503 EMBEDDING_PROVIDER_UNREACHABLE`: the embedding service cannot be reached, or the built-in model could not be downloaded or loaded.
- `502 EMBEDDING_PROVIDER_ERROR`: the embedding service returned an HTTP error; see `details.upstreamStatus` and `details.providerMessage`.
- `409 EMBEDDING_DIMENSION_MISMATCH`: the query vector size differs from the index (`details.expectedDimensions`, `details.gotDimensions`); reindex the collection.

### Ask a grounded question

```powershell
curl.exe -s `
  -X POST `
  -H "content-type: application/json" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  -d '{"question":"Does withholding tax apply in this case?"}' `
  "$BASE_URL/v1/rag/collections/$COLLECTION_ID/query"
```

The response JSON includes the effective `embeddingProvider` / `embeddingModel` used for retrieval and the `chatModel` / `chatServiceId` that generated the answer.

This endpoint needs the optional chat LLM (any OpenAI-compatible chat completions API): the tenant's choice ([Choose the chat LLM for /query](#choose-the-chat-llm-for-query)); without one it returns `503 CHAT_NOT_CONFIGURED`. Chat-specific failures:

- `503 CHAT_NOT_CONFIGURED`: the tenant has no chat LLM (retrieve-only), or the chat service it chose no longer exists. Returned before body validation and collection lookup, without `Retry-After`. Use `/retrieve` instead.
- `503 CHAT_PROVIDER_UNREACHABLE`: the chat API cannot be reached.
- `502 CHAT_PROVIDER_ERROR`: the chat API returned an HTTP error (bad key, unknown model, 429, 5xx); see `details.upstreamStatus` and `details.providerMessage`.

## 2. Admin Auth Flow

Sign-in is always on: the admin shell and `/v1/admin/**` routes require a session cookie, and protected mutations also require `x-admin-action-token`. There is no header-based fallback.

The admin examples below keep `x-tenant-id` and `x-user-id` visible out of habit; `/v1/admin/**` ignores caller-supplied tenant/user headers and derives both values from the session.

### Create the first admin (new server)

While the server has no user it prints a one-time setup code to its log (`docker compose logs backend`).

```powershell
curl.exe -s "$BASE_URL/v1/admin/setup"        # {"required":true}

curl.exe -i `
  -c "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -d '{"setupCode":"<code from the log>","username":"owner","password":"a password of 12 or more characters"}' `
  "$BASE_URL/v1/admin/setup"
```

`201` signs the new admin in (cookie saved in `$COOKIE_JAR`). `403 SETUP_CODE_INVALID` for a wrong code, `409 SETUP_DONE` once a user exists. Later users are added by admins with `POST /v1/admin/users`, see [admin_api_endpoints.md](./admin_api_endpoints.md#first-admin-and-users).

### Log in

```powershell
curl.exe -i `
  -c "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -d '{"username":"owner","password":"your-password"}' `
  "$BASE_URL/v1/admin/auth/login"
```

### Inspect current admin session

```powershell
curl.exe -s `
  -b "$COOKIE_JAR" `
  "$BASE_URL/v1/admin/auth/session"
```

### Mint a signed action token for one mutating route

```powershell
$ACTION_TOKEN_RESPONSE = curl.exe -s `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -d '{"method":"POST","path":"/v1/admin/collections/example/reindex"}' `
  "$BASE_URL/v1/admin/auth/action-token"
```

### Log out

```powershell
curl.exe -i `
  -b "$COOKIE_JAR" `
  -X POST `
  "$BASE_URL/v1/admin/auth/logout"
```

### Read and change server settings

Everyone signed in reads the settings; admins change them (capability `manageSettings`, action token). Send only what changed; `null` goes back to the default.

```powershell
curl.exe -s -b "$COOKIE_JAR" "$BASE_URL/v1/admin/settings"

$ACTION_TOKEN = ((curl.exe -s `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -d '{"method":"PUT","path":"/v1/admin/settings"}' `
  "$BASE_URL/v1/admin/auth/action-token" | ConvertFrom-Json).actionToken)

curl.exe -s `
  -b "$COOKIE_JAR" `
  -X PUT `
  -H "content-type: application/json" `
  -H "x-admin-action-token: $ACTION_TOKEN" `
  -d '{"values":{"rateLimitPerMinute":120,"publicBaseUrl":"https://rag.example.com"}}' `
  "$BASE_URL/v1/admin/settings"
```

The change applies at once. `400 INVALID_REQUEST_BODY` with `details.issues` (`{ key, message }`) when a value is out of range or the chunk overlap is not smaller than the chunk size; nothing is saved then.

## 3. Admin Collection Creation Flow

### Inspect backend defaults for the create form

```powershell
curl.exe -s `
  -b "$COOKIE_JAR" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/admin/config/defaults"
```

Use this response to show the backend defaults in the create form before the user saves anything. It has no chat block: each tenant chooses its chat LLM with `PUT /v1/admin/chat-settings`, which is not part of the collection form. The values are the *New collections* settings (`GET /v1/admin/settings`).

### Inspect model discovery for the create form

```powershell
curl.exe -s `
  -b "$COOKIE_JAR" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/admin/models"
```

Use this response to populate the embedding provider select and the embedding model autocomplete or datalist suggestions while still allowing free text input. The shape is `{ default: { provider, model, serviceId? }, providers: { builtin: { models, cacheDir } }, embeddingServices: [{ id, name, reachable, authOk, models, error? }], defaultEmbeddingServiceId, chatServices }`: built-in models come from a fixed catalog, each embedding service's models from its own `GET /models`. Collections have no chat model field.

### Create a collection

```powershell
$ACTION_TOKEN = ((curl.exe -s `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -d '{"method":"POST","path":"/v1/admin/collections"}' `
  "$BASE_URL/v1/admin/auth/action-token" | ConvertFrom-Json).actionToken)

curl.exe -s `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -H "x-admin-action-token: $ACTION_TOKEN" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  -d '{"displayName":"Example Collection"}' `
  "$BASE_URL/v1/admin/collections"
```

The collection gets its own folder, and you add its documents with the files endpoints (see "Upload documents to a collection" below). A request cannot give a folder: `sourcePath` returns `400 INVALID_REQUEST_BODY`.

Omitted `embeddingProvider` / `embeddingModel` mean the built-in model (`modelDefaults` in `GET /v1/admin/config/defaults`). To use another provider, send for example `"embeddingProvider":"openai-compatible","embeddingModel":"bge-m3"` (an `openai-compatible` collection needs an explicit model). The create preflight never downloads or embeds; it can fail with `422 UNAVAILABLE_MODEL`, `422 EMBEDDING_PROVIDER_NOT_CONFIGURED`, or `503 EMBEDDING_PROVIDER_UNREACHABLE`, and then creates nothing.

### Validate before saving or reindexing

```powershell
curl.exe -s `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  -d '{"chunkSize":512,"chunkOverlap":64,"embeddingProvider":"openai-compatible","embeddingModel":"bge-m3"}' `
  "$BASE_URL/v1/admin/collections/$COLLECTION_ID/validate"
```

Interpretation:

- `impact.immediateFields` take effect without reindex.
- `impact.reindexFields` require reindex before the active index matches the saved config. `embeddingProvider` and `embeddingModel` are reindex-bound: live reads keep using the active embedding until the reindex succeeds.

### Save a patch

```powershell
$ACTION_TOKEN = ((curl.exe -s `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -d "{""method"":""PATCH"",""path"":""/v1/admin/collections/$COLLECTION_ID""}" `
  "$BASE_URL/v1/admin/auth/action-token" | ConvertFrom-Json).actionToken)

curl.exe -s `
  -b "$COOKIE_JAR" `
  -X PATCH `
  -H "content-type: application/json" `
  -H "x-admin-action-token: $ACTION_TOKEN" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  -d '{"retrievalK":8,"retrievalDistanceThreshold":0.35}' `
  "$BASE_URL/v1/admin/collections/$COLLECTION_ID"
```

### Inspect physical collection lifecycle visibility

```powershell
curl.exe -s `
  -b "$COOKIE_JAR" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/admin/collections/$COLLECTION_ID/physical-collections"
```

Use this response to inspect which physical collection is currently active, which older rebuilds are waiting for cleanup, and whether any target build failed before activation.

### Upload documents to a collection

Every collection has its own folder. Upload its documents as `multipart/form-data`, one `files` part per document (at most 20 per request). A file with an existing name replaces it.

```powershell
$UPLOAD_PATH = "/v1/admin/collections/$COLLECTION_ID/files"
$ACTION_TOKEN = ((curl.exe -s `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -d "{""method"":""POST"",""path"":""$UPLOAD_PATH""}" `
  "$BASE_URL/v1/admin/auth/action-token" | ConvertFrom-Json).actionToken)

curl.exe -s `
  -b "$COOKIE_JAR" `
  -H "x-admin-action-token: $ACTION_TOKEN" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -F "files=@handbook.pdf" `
  -F "files=@notes.md" `
  "$BASE_URL$UPLOAD_PATH"
```

Notes:

- Success is `201 Created` with `uploaded`, `rejected` (unsupported type or invalid name, per file) and the collection's `indexState` (`documentsChanged: true`).
- `409 COLLECTION_INDEX_ALREADY_RUNNING`: wait for the running job. `413 FILE_TOO_LARGE`: the file is above the *Largest file* setting (50 MB by default).
- Then trigger a reindex (section 4); searches use the new documents once the job succeeds. (Deletes, below, need no reindex.)

### List documents

```powershell
curl.exe -s `
  -b "$COOKIE_JAR" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  "$BASE_URL/v1/admin/collections/$COLLECTION_ID/files"
```

Works for every collection.

### Delete a document

```powershell
$FILE_NAME = [uri]::EscapeDataString("notes.md")
$DELETE_PATH = "/v1/admin/collections/$COLLECTION_ID/files/$FILE_NAME"
$ACTION_TOKEN = ((curl.exe -s `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -d "{""method"":""DELETE"",""path"":""$DELETE_PATH""}" `
  "$BASE_URL/v1/admin/auth/action-token" | ConvertFrom-Json).actionToken)

curl.exe -i `
  -b "$COOKIE_JAR" `
  -X DELETE `
  -H "x-admin-action-token: $ACTION_TOKEN" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  "$BASE_URL$DELETE_PATH"
```

Success is `204 No Content`; an unknown name returns `404 DOCUMENT_NOT_FOUND`. The document's chunks are removed from the active index at once, so it leaves search results without a reindex. `503 COLLECTION_STORAGE_INCONSISTENT` means Chroma could not be updated and nothing was deleted.

### Add an embedding service and use it in a collection

Embedding services are connections to OpenAI-compatible embedding APIs (Ollama, OpenAI, LM Studio...). Adding one takes effect immediately, without a restart. Managing them needs the admin role.

```powershell
$ACTION_TOKEN = ((curl.exe -s `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -d '{"method":"POST","path":"/v1/admin/embedding-services"}' `
  "$BASE_URL/v1/admin/auth/action-token" | ConvertFrom-Json).actionToken)

curl.exe -s `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -H "x-admin-action-token: $ACTION_TOKEN" `
  -d '{"name":"Ollama","baseUrl":"http://host.docker.internal:11434/v1"}' `
  "$BASE_URL/v1/admin/embedding-services"
```

Notes:

- Check a service before using it: `POST /v1/admin/embedding-services/test` with `{"serviceId":"<service-id>"}` (or `{"baseUrl":"...","apiKey":"..."}` before saving) lists its models with a free `GET /models`; it needs no action token.
- Create a collection with `"embeddingProvider":"openai-compatible","embeddingServiceId":"<service-id>","embeddingModel":"bge-m3"`. Change a service's URL or key with `PATCH /v1/admin/embedding-services/<service-id>`; collections use it at once. `DELETE` refuses a service that collections still use (`409 EMBEDDING_SERVICE_IN_USE`).

### Choose the chat LLM for /query

`/query` needs a chat LLM. Add a chat service, look at its models, then choose the service and model for the tenant. Every step takes effect at once, without a restart. Mint a token for each mutating call as above (`{"method":"POST","path":"/v1/admin/chat-services"}`, `{"method":"PUT","path":"/v1/admin/chat-settings"}`) and send it as `x-admin-action-token`; only the admin role may do this.

```powershell
# 1. Add the chat service (an Ollama on the Docker host here; add "apiKey" for cloud APIs).
$CHAT_SERVICE_ID = ((curl.exe -s `
  -X POST `
  -H "content-type: application/json" `
  -d '{"name":"Ollama chat","baseUrl":"http://host.docker.internal:11434/v1"}' `
  "$BASE_URL/v1/admin/chat-services" | ConvertFrom-Json).service.id)

# 2. List its models (a free GET /models; nothing is generated).
curl.exe -s `
  -X POST `
  -H "content-type: application/json" `
  -d "{`"serviceId`":`"$CHAT_SERVICE_ID`"}" `
  "$BASE_URL/v1/admin/chat-services/test"

# 3. Choose the service and a model for this tenant.
curl.exe -s `
  -X PUT `
  -H "content-type: application/json" `
  -d "{`"serviceId`":`"$CHAT_SERVICE_ID`",`"model`":`"gemma3:4b`"}" `
  "$BASE_URL/v1/admin/chat-settings"

# 4. Check it: source "tenant", status.code "CHAT_MODEL_AVAILABLE".
curl.exe -s "$BASE_URL/v1/admin/chat-settings"
```

Notes:

- `PUT /v1/admin/chat-settings` refuses a model the service does not list (`422 CHAT_MODEL_MISSING`, `details.availableModels`). If the service is down, the choice is still saved and `warnings` says why it cannot be used yet.
- `DELETE /v1/admin/chat-settings` removes the choice: answers are off again (retrieve-only; `/query` returns `503 CHAT_NOT_CONFIGURED`).
- `DELETE /v1/admin/chat-services/<id>` refuses the chosen service (`409 CHAT_SERVICE_IN_USE`).
- Public clients see the result without the admin API: `GET /ready` (`queryEnabled`, `config.chatServiceId`) and `capabilities.query` in collection readiness, per tenant (`x-tenant-id`).

## 4. Reindex Flow

### Trigger reindex

```powershell
$ACTION_TOKEN = ((curl.exe -s `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -d "{""method"":""POST"",""path"":""/v1/admin/collections/$COLLECTION_ID/reindex""}" `
  "$BASE_URL/v1/admin/auth/action-token" | ConvertFrom-Json).actionToken)

curl.exe -i `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "x-admin-action-token: $ACTION_TOKEN" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/admin/collections/$COLLECTION_ID/reindex"
```

To rebuild everything instead of copying unchanged files from the active index, send a body:

```powershell
curl.exe -i `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -H "x-admin-action-token: $ACTION_TOKEN" `
  -d "{""mode"":""full""}" `
  "$BASE_URL/v1/admin/collections/$COLLECTION_ID/reindex"
```

Notes:

- Success is `202 Accepted`.
- The response includes a `job.id` and `job.requestedMode`. Without a body the mode is `auto`: unchanged files (same path and SHA-256) are copied with their vectors from the active index, unless the embedding, chunk settings, distance metric or index format changed. The job detail then shows `mode` (`incremental` or `full`), `fullReason` and `reusedFileCount` / `reusedChunkCount`.
- If a reindex is already active, expect `409 COLLECTION_INDEX_ALREADY_RUNNING`.
- The embedding preflight (no download, no embedding) can reject the request with `422 UNAVAILABLE_MODEL`, `422 EMBEDDING_PROVIDER_NOT_CONFIGURED`, or `503 EMBEDDING_PROVIDER_UNREACHABLE`; no job is started then.
- With the `builtin` provider, the first job downloads the model once (about 346 MB) before embedding, so it takes longer than later jobs. With less than about 600 MB free in the model folder the job fails with "Not enough free disk space…" before downloading anything.
- Rate-limit headers are present on success and on `429`.

### Poll job detail

```powershell
$JOB_ID = "your-job-id"

curl.exe -s `
  -b "$COOKIE_JAR" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/admin/jobs/$JOB_ID"
```

### Poll job event timeline

```powershell
curl.exe -s `
  -b "$COOKIE_JAR" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/admin/jobs/$JOB_ID/events"
```

Use this response for stage-aware progress UIs. `status` stays coarse; `stage`, `code`, and `details` explain what the job is doing now and what it has already completed.

### Poll job list

```powershell
curl.exe -s `
  -b "$COOKIE_JAR" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/admin/jobs?collectionId=$COLLECTION_ID&status=queued,running&limit=10"
```

Notes:

- `status` can be repeated or comma-separated.
- `nextCursor` is opaque; pass it back unchanged if you paginate.

### Re-check public readiness after indexing

```powershell
curl.exe -s `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/rag/collections/$COLLECTION_ID/ready"
```

## 5. Audit History Flow

### List newest-first history for one collection

```powershell
curl.exe -s `
  -b "$COOKIE_JAR" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/admin/audit-log?collectionId=$COLLECTION_ID&limit=25"
```

### Filter audit history across multiple collections

```powershell
$COLLECTION_ID_2 = "another-collection-id"

curl.exe -s `
  -b "$COOKIE_JAR" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/admin/audit-log?collectionId=$COLLECTION_ID&collectionId=$COLLECTION_ID_2&limit=25"
```

### Filter audit history across multiple operations

```powershell
curl.exe -s `
  -b "$COOKIE_JAR" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/admin/audit-log?collectionId=$COLLECTION_ID&operation=query&operation=retrieve&limit=25"
```

Notes:

- `collectionId` and `operation` are repeatable query params for multi-select filters.
- Results are newest-first.
- `nextCursor` is opaque; pass it back unchanged if you paginate.
- If any selected collection is outside the current tenant, expect `403 COLLECTION_FORBIDDEN`.
- If any selected collection does not exist, expect `404 COLLECTION_NOT_FOUND`.
- Use this endpoint for persisted operator history such as collection creation and settings changes (`collection_create`, `collection_update`), reindex, job cancels (`job_cancel`), delete, document uploads and deletes (`document_upload`, `document_delete`), query, retrieve, and related failures.

## 6. Job Cancel And Delete Flow

These mutations require the session cookie **and** a freshly minted `x-admin-action-token` (bound to the exact method + path), exactly like the reindex flow. The snippets below mint the token just in time.

### Cancel a queued or running job

```powershell
$ACTION_TOKEN = ((curl.exe -s `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -d "{""method"":""POST"",""path"":""/v1/admin/jobs/$JOB_ID/cancel""}" `
  "$BASE_URL/v1/admin/auth/action-token" | ConvertFrom-Json).actionToken)

curl.exe -i `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "x-admin-action-token: $ACTION_TOKEN" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/admin/jobs/$JOB_ID/cancel"
```

Expected result:

- `204 No Content`

### Delete a terminal job

```powershell
$ACTION_TOKEN = ((curl.exe -s `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -d "{""method"":""DELETE"",""path"":""/v1/admin/jobs/$JOB_ID""}" `
  "$BASE_URL/v1/admin/auth/action-token" | ConvertFrom-Json).actionToken)

curl.exe -i `
  -b "$COOKIE_JAR" `
  -X DELETE `
  -H "x-admin-action-token: $ACTION_TOKEN" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/admin/jobs/$JOB_ID"
```

Expected result:

- `204 No Content`

### Bulk-delete terminal jobs

```powershell
$ACTION_TOKEN = ((curl.exe -s `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "content-type: application/json" `
  -d "{""method"":""POST"",""path"":""/v1/admin/jobs/bulk-delete""}" `
  "$BASE_URL/v1/admin/auth/action-token" | ConvertFrom-Json).actionToken)

curl.exe -i `
  -b "$COOKIE_JAR" `
  -X POST `
  -H "x-admin-action-token: $ACTION_TOKEN" `
  -H "content-type: application/json" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  -d '{"jobIds":["job_001","job_002"]}' `
  "$BASE_URL/v1/admin/jobs/bulk-delete"
```

## 7. Rate Limit Failure Example

```powershell
curl.exe -i `
  -X POST `
  -H "content-type: application/json" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  -d '{"question":"limited?"}' `
  "$BASE_URL/v1/rag/collections/$COLLECTION_ID/query"
```

If rate-limited, expect:

- `429 RATE_LIMIT_EXCEEDED`
- `Retry-After`
- `X-RateLimit-Limit`
- `X-RateLimit-Remaining`
- `X-RateLimit-Reset`

## 8. Invalid Request Example

```powershell
curl.exe -s `
  -X PATCH `
  -H "content-type: application/json" `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  -d '{"unknownPatchKey":true}' `
  "$BASE_URL/v1/admin/collections/$COLLECTION_ID"
```

Expect:

- `400 INVALID_REQUEST_BODY`
- often `details.issues`

## 9. Recommended Frontend Polling Strategy

- Poll `/v1/admin/jobs/:jobId` or `/v1/admin/jobs` every `2-5s` while reindex is queued or running.
- Poll `/v1/admin/jobs/:jobId/events` every `2-5s` when the current UI needs stage-level progress detail.
- Poll `/v1/rag/collections/:collectionId/ready` every `2-5s` while the selected collection has an active job.
- Refresh `/v1/admin/collections/:collectionId/physical-collections` and `/v1/admin/audit-log` when the current admin view depends on lifecycle or persisted history.
- Stop polling once the job is terminal or readiness no longer reports an active queued/running job.
- On `429`, wait for `Retry-After` before polling again.
