# Operations

Running the backend day to day: health checks, limits, logs, index lifecycle and scripts. API details are in [user_api_endpoints.md](./user_api_endpoints.md) and [admin_api_endpoints.md](./admin_api_endpoints.md).

## Health and readiness

- `GET /health`: liveness (the process is up).
- `GET /ready`: system readiness. Always `200`; read `ready`, `retrieveReady`, `queryReady`, `indexReady` and `systemReadyFor` in the body. `?strict=true` returns `503` when the system is not ready; `?details=true` adds every check with blockers, warnings and recommended actions.
- `GET /v1/rag/collections/:collectionId/ready`: whether one collection can serve retrieval and answers right now. Use it as the gate before enabling search in a UI.
- The checks are cheap: they never run an embedding or a generation. The built-in model is checked against its catalog and download cache; external services with a free, cached `GET /models`.

## Limits

- Rate limiting (on by default): `rateLimit.windowMs` / `rateLimit.maxRequestsPerWindow` per tenant, user, collection and operation, for query, retrieve and re-index. Over the limit the API returns `429 RATE_LIMIT_EXCEEDED` with `Retry-After` and `X-RateLimit-*` headers.
- Concurrency: `limits.maxConcurrentEmbeddings` and `limits.maxConcurrentGenerations` cap parallel query embeddings and chat calls per model / service, and `limits.maxConcurrentIndexJobs` (default 2) caps the index jobs that run at once. A request that waits longer than `limits.queueTimeoutMs` (default 30 s) for a slot returns `503 MODEL_BACKPRESSURE` with `Retry-After`; see [Concurrency model](#concurrency-model).
- JSON request bodies are limited to 1 MB. Document uploads (`POST /v1/admin/collections/:id/files`) are multipart: each file up to `uploads.maxFileSizeMb` (default 50 MB), at most 20 files per request; files are streamed to disk, not held in memory.
- Rate limits and admin sessions are kept in memory, so they assume a single backend instance.

## Logs and debug timings

- Every request gets a request id (`x-request-id`, generated if missing), returned in errors and written to the structured operational log, which is also stored in the registry (`operational_logs`). The admin panel's audit log shows the persisted history.
- Every query and retrieve response has `timings` (`queueMs`, `embeddingMs`, `searchMs`, plus `generationQueueMs` and `generationMs` for query, and `totalMs`); the operational log stores them in `details.timings`. With `Accept: text/event-stream` the request also reports its stage while it runs ([user API](./user_api_endpoints.md#request-stages-and-timings)).
- Set `observability.includeDebugTimings: true` to add `debug.latency` (`retrievalMs`, `generationMs`, `totalMs`) to query and retrieve responses; it is `false` by default.
- `GET /v1/admin/runtime` shows what the server is busy with right now: the built-in models' queues, running index jobs and the slots in use. The admin panel shows it in the Health view.

## Concurrency model

What one backend process guarantees when several collections, users and jobs share it, and what it does not. For an overview from an application's point of view, see [concurrency.md](./concurrency.md).

**How work is scheduled**

- **One embedding scheduler per target** (a built-in model, or an external service + model), shared by every collection that uses it:
  - Searches go first. Searches that wait together are embedded in **one** call (up to 16 texts): ten concurrent searches cost one model round, not ten.
  - Document batches of index jobs take turns **by job** (round-robin), so a small job is never stuck behind every batch of a big one.
  - Starvation guard: while document batches wait, searches may keep a built-in model busy for at most 1 s in a row (counted from the end of the last document batch); then the next document batch goes first. Indexing therefore always progresses, at roughly half speed under constant search load.
  - A built-in model runs one call at a time (one worker thread), so a search waits at most for the batch that is running (4 texts). The model uses `embedding.builtinThreads` CPU threads (default: half of the logical cores, at most 8), so it leaves room for the HTTP thread, the parsing worker and Chroma. An external service gets one merged search call beside `limits.maxConcurrentDocumentBatches` document calls (default 1; raise it for cloud services that serve requests in parallel).
  - A request whose client disconnects leaves the queue and is never embedded. In a merged call the other searches still get their result; the HTTP request to an external service is cancelled only when every search in it gave up.
- **Index job queue**: at most `limits.maxConcurrentIndexJobs` jobs (default 2) run at once; more stay `queued` with a `queuePosition` and a "Waiting for N other index jobs" message, and start in order. Cancelling a queued job takes it out of the queue. Queued jobs survive a restart and are resumed in their order; running jobs are marked interrupted (as before). The sample collection's first job uses the same queue. The CLI indexer (`npm run index`) runs in its own process, outside this queue.
- **Limits per target, tenants take turns**: `limits.maxConcurrentEmbeddings` and `limits.maxConcurrentGenerations` apply per embedding model/service and per chat service/model, so a slow service never takes slots from another one. Waiting requests of different tenants take turns.
- One Chroma readability check per retrieve/query (not two).
- **Document parsing in a worker thread**: reading files (PDF, DOC, DOCX, TXT, MD), their SHA-256 and the chunking of an index job run in one shared worker thread, not in the thread that answers HTTP requests. Files are handled one at a time and jobs interleave between files; a file that cannot be read fails alone, with the same message as before, and a cancelled job stops before the next file. If the worker dies (for example out of memory on a huge file), the file being read fails and the next one starts a new worker. The folder scan and the Chroma calls stay on the main thread (they are asynchronous I/O).
- **Built-in model threads** (`embedding.builtinThreads`, default automatic = half of the logical cores, 1 to 8): onnxruntime otherwise uses every core and fights the HTTP thread, the parsing worker and Chroma, which made searches 5-10x slower under CPU load. On a 12-thread development machine, 6 threads were the fastest for a search (about 240 ms against 270-440 ms with 10-12) and for a document batch.

**Guaranteed**

- Collections are isolated as data: each has its own Chroma collections, and a re-index builds a new version next to the active one (blue/green), so reads keep using the active version until the swap. Deleting or re-indexing one collection never changes another one's data.
- The HTTP server stays responsive while documents are embedded: built-in models run in a worker thread, and document parsing runs in another worker thread, so indexing never blocks `/health`, the admin panel or other requests on the main thread.
- A search waits at most for one document batch, plus the merged searches ahead of it.
- A request never waits for a slot without bound: after `limits.queueTimeoutMs` it gets `503 MODEL_BACKPRESSURE` with `Retry-After` and `details: { stage, waitedMs }`.
- Reads of the same collection do not lock each other. While a collection re-indexes, its reads continue from the active version; uploads and deletes of its documents are refused with `409` until the job ends (by design).
- A client can see why a request waits (`waitingFor` in the stage stream), where its time went (`timings`), where a job waits (`queuePosition`) and the current load (`GET /v1/admin/runtime`).

**Not guaranteed**

- Zero delay. The CPU, a built-in model and Chroma are physically shared: searches on a model that is indexing wait for the running batch, and the machine's cores are shared by the model, the server and Chroma.
- Load from outside RAGStation: if another application uses the same Ollama (or other) service, the scheduler cannot see or order its requests.
- A single file that is parsed is not interrupted: cancelling a job takes effect before the next file. Parsing a very large file uses one CPU core in the parsing worker and competes with the model and Chroma for cores.

**Measurements** (`npm run test:load`, one development machine with 12 logical cores and the built-in model; the numbers show the shape, not a promise for other hardware)

| While another collection is being indexed | Before the scheduler work | After |
|---|---|---|
| Search on another collection, p50 / p95 / max | 1001 / 1683 / 2331 ms (full run, 10 clients) | 631 / 965 / 1084 ms (`--quick`, 4 clients) |
| Main thread blocked when a job starts (event loop lag max) | 565-690 ms | 62 ms |
| `/health` p95 | 13 ms | 13 ms |
| Small re-index while a big one runs, compared to running alone | 8x slower | 2-5x slower |
| Aborted searches that still reached an external embedding service | 150 of 190 | 0 |
| Unexpected errors | 0 | 0 |

- "Before" is the code before the embedding scheduler, the index job queue, the parsing worker and `embedding.builtinThreads`; the "After" runs are the shorter `--quick` size, so only the order of magnitude compares.
- Most of a search's time during indexing is waiting for the model (`queueMs`), not the model itself (about 250 ms for a search) or Chroma (about 55 ms).
- Heavy CPU load from other programs on the same machine slows the built-in model noticeably; an external embedding service (Ollama on a GPU, a cloud API) avoids that.
- Run `npm run test:load -- --quick` to measure your own machine (isolated: its own backend, Chroma and data, removed afterwards).

## Embedding and chat services and their keys

- Embedding services added through the admin panel or `/v1/admin/embedding-services` are stored in the registry (`data/registry.sqlite`), with their API keys in **plain text**. The API never returns a key, and keys are redacted from errors and job errors. Treat the registry file and its backups as secret.
- Whoever can manage embedding services decides where document text is sent, and the server makes requests to the URLs they enter. Only the `admin` role can manage them when admin auth is on; turn it on before other people can reach the server.
- Chat services (`/v1/admin/chat-services`) and each tenant's chat choice (`/v1/admin/chat-settings`) are stored the same way, chat API keys in plain text too. Whoever manages them decides where questions and retrieved document text are sent for answer generation; only the `admin` role can do it when admin auth is on.
- A service's URL or key change applies to the next request of every collection that uses it (clients are cached per service version); no restart and no re-index are needed.

## Built-in model

- The built-in model runs in a worker thread of the backend, not in the thread that answers HTTP requests, so the API (searches in other collections, the admin panel, `/health`) keeps answering while a collection is being indexed. It is loaded once (one copy in memory) on first use. Searches go before queued indexing batches (4 texts each), so a search waits at most for the batch that is running. If the worker stops unexpectedly (for example out of memory), the requests waiting for it fail with a clear error and the next request starts it again.

### Download


- The first job with the `builtin` provider downloads the model once into `embedding.cacheDir` (default `models/`; with Docker `./models`): about 346 MB. Before the download starts, the server checks the free disk space there and needs about 600 MB. With less, the job fails with "Not enough free disk space to download it: about … MB is needed in …, … MB is free" and nothing is downloaded; free up space, then re-index.

## Documents on disk

- Uploads collections keep their documents in `data/collections/<collection id>` (with Docker: `./data/collections` next to `docker-compose.yml`). Deleting the collection deletes that folder. Back up `./data` to keep both the documents and the registry.
- Folder collections read their `sourcePath` directly; nothing in the API changes those files. Scans of a folder never descend into `data/collections`, so a folder collection on `data` does not index other collections' uploads.
- An upload makes the collection `reindex_required` until the next re-index; until then searches use the previous content. A delete removes the document's chunks from the active index at once (and lowers `chunkCount` / `documentCount`, and `indexedFileCount` by one), so it needs no re-index; if Chroma cannot be reached, nothing is deleted (`503 COLLECTION_STORAGE_INCONSISTENT`).
- Uploads and deletes are refused while the collection's index job is queued or running, so a job always reads a stable set of files.
- The Docker image runs as root, so on a Linux host the files it writes into `./data` (registry and uploads) belong to root; use `sudo` to remove them by hand.

## Index lifecycle and cleanup

- Each re-index builds a new physical Chroma collection and switches the collection to it only when the build succeeds (blue/green), so searches keep working during a rebuild. One re-index job can run per collection at a time.
- **Incremental re-index** (default, `mode: "auto"`): files whose bytes did not change since the active index (same path and SHA-256) are only hashed, not parsed, chunked or embedded; their chunks and stored vectors are copied from the active index into the new version, in the same order and with the same ids a full re-index would produce. Changed and new files are read and embedded as usual; deleted files are left out. A large collection where one file changed is re-indexed in about the time of that one file plus a Chroma copy. The job falls back to a full rebuild, with the reason in its `fullReason`, when the embedding (provider, model or service), `chunkSize`/`chunkOverlap`, `distanceMetric` or the loader/chunker version (`INDEX_FORMAT_VERSION` in [src/ingestion/chunking.ts](../src/ingestion/chunking.ts), raised whenever the same file would give different chunks) changed, or the active index cannot be read. Indexes built before incremental re-index carry no format version and are rebuilt fully once. `mode: "full"` always rebuilds everything. A failed or cancelled job's half-built version is still deleted; re-running it copies again whatever was unchanged, so it effectively continues where the active index left off. Copying uses only Chroma reads and writes; it never goes through the embedding model's queue.
- Retired physical collections are deleted after `cleanup.retentionMs`. Their lifecycle states are `delete_pending`, `cleanup_failed` (retried) and `failed_build`.
- Storage delete handling is idempotent not-found cleanup behavior: deleting something that is already gone is not an error. Accessing another tenant's collection returns `COLLECTION_FORBIDDEN`.
- Interrupted jobs never stay "running". When the server stops (restart, update, `docker compose stop`), it marks its running jobs failed with "Interrupted: the server stopped while this job was running. Re-index again." A running job (in the server or in `npm run index`) also records a heartbeat every 30 seconds; a job without one for 3 minutes (its process crashed or was killed) is failed at startup or by a check that runs every minute. The collection keeps serving its previous index; re-index it again.
- Step 5 of a job (embedding and writing chunks) is the longest and, with a slow embedding model, can take minutes. The job reports it in slices of 64 chunks, embedded in groups of 4 (`builtin`) or 64 (`openai-compatible`): `CHUNKS_EMBEDDED` and `CHUNKS_WRITTEN` events carry the chunk counts, and `progress.updatedAt` of the job shows when the last one was recorded. To keep the event log small, such an event is written only when at least 2 seconds have passed since the previous one, or progress grew by at least 5% of the chunks; none is written for the final chunk (`VECTOR_INDEXING_COMPLETED` covers it). A cancel takes effect after the group or write that is running.
- Docker: the compose file gives the backend `stop_grace_period: 30s` so it can stop cleanly; shutdown stops the built-in model's worker thread after the running jobs are marked interrupted.
- `GET /v1/admin/collections` (with `/v1/admin/jobs/` for job status) is a registry-style discovery endpoint and does not return query/retrieve capability flags. Its items include `readyUrl`, `queryUrl` and `retrieveUrl`; when a collection has no active index yet, the `activeVersion` and `chunkCount` fields stay `null` instead of disappearing from the response shape.
- The HTTP application is assembled in [src/app.ts](../src/app.ts).

## Scripts

- `npm run dev`: start in watch mode. `npm run build` then `npm start`: compile and run.
- `npm run onboard`: write the config interactively (see [configuration.md](./configuration.md)).
- `npm run index -- --collection-id <id>`: re-index an existing collection from the command line.
- `npm run admin:hash-password -- "<password>"`: scrypt hash for a config user.
- `npm test`, `npm run test:integration` (needs Chroma), `npm run typecheck`, `npm run typecheck:test`.
- `npm run test:load [-- --scenario 0,1,2,3,4,5,6 --quick --strict --think-ms 3000]`: load test and measurement of the concurrency model ([scripts/loadTest.ts](../scripts/loadTest.ts)). It is a pure HTTP client of the API and builds its own isolated environment: a backend on port 3030 started from `C:\Codes\rs-admin-e2e` (own registry, uploads and config), a Chroma container `rs-admin-e2e-chroma` on port 8030 and a fake OpenAI-compatible embedding service on port 3031; it never touches port 3010, Chroma on 8000 or `data/`, and removes everything when it ends. It needs Docker and the built-in model in `models/`. A full run takes about 40 minutes and uses about 1.5 GB of RAM; `--quick` is a smaller smoke run. Results (`report.md`, `report.json`, `server.log`) go to `.local/load/<timestamp>/`. The pass/fail criteria are provisional and live in one `THRESHOLDS` object at the top of the script; the exit code is 0 unless `--strict` is given.
