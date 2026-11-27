# Operations

Running the backend day to day: health checks, limits, logs, index lifecycle and scripts. API details are in [user_api_endpoints.md](./user_api_endpoints.md) and [admin_api_endpoints.md](./admin_api_endpoints.md).

## Health and readiness

- `GET /health`: liveness (the process is up).
- `GET /ready`: system readiness. Always `200`; read `ready`, `retrieveReady`, `queryReady`, `indexReady` and `systemReadyFor` in the body. `?strict=true` returns `503` when the system is not ready; `?details=true` adds every check with blockers, warnings and recommended actions.
- `GET /v1/rag/collections/:collectionId/ready`: whether one collection can serve retrieval and answers right now. Use it as the gate before enabling search in a UI.
- The checks are cheap: they never run an embedding or a generation. The built-in model is checked against its catalog and download cache; external services with a free, cached `GET /models`.
- The admin panel's **System health** view reads `GET /health`, `GET /ready?details=true` and `GET /v1/admin/runtime`, and shows each fact once, top to bottom: the status (search, answers and indexing, each with the server's sentence), **Needs attention** (blockers, warnings and operational alerts with what to do; only when there is one), the checks and the configuration, the load right now, then collections and index versions next to the server-wide settings. It refreshes every 30 seconds while open.

## Limits

- Rate limiting (on by default): `rateLimit.maxRequestsPerMinute` (`RAG_RATE_LIMIT_PER_MINUTE`, default 60, `0` = off) per tenant, user, collection and operation, for query, retrieve and re-index. Over the limit the API returns `429 RATE_LIMIT_EXCEEDED` with `Retry-After` and `X-RateLimit-*` headers.
- Concurrency: `limits.maxConcurrentIndexJobs` (default 2) caps the index jobs that run at once; each external embedding and chat service has its own `maxParallelRequests` (default 1). A request that waits longer than `limits.queueTimeoutMs` (default 30 s) in the embedding model's queue or for its chat service returns `503 MODEL_BACKPRESSURE` with `Retry-After`; see [Concurrency model](#concurrency-model) and [configuration.md](./configuration.md#concurrency-settings-who-sets-what) for who sets which value.
- JSON request bodies are limited to 1 MB. Document uploads (`POST /v1/admin/collections/:id/files`) are multipart: each file up to `uploads.maxFileSizeMb` (default 50 MB), at most 20 files per request; files are streamed to disk, not held in memory.
- Rate limits and admin sessions are kept in memory, so they assume a single backend instance.

## Logs and timings

- Every request gets a request id (`x-request-id`, generated if missing), returned in errors and written to the structured operational log, which is also stored in the registry (`operational_logs`). The admin panel's audit log shows the persisted history: collection creation and settings changes (which settings changed), documents, index jobs (including cancels), searches and service changes; reading a job is not recorded. A collection's **Activity log** button opens the audit log filtered to that collection.
- `observability.logRetentionDays` (off by default) deletes `operational_logs` entries older than that many days, once at startup and then daily, in the same maintenance cycle that runs every minute (see below). The audit log (`GET /v1/admin/audit-log`) reads the same table, so **this also deletes the audit history** older than that; leave it off if you need a complete audit trail.
- Every query and retrieve response has `timings` (`queueMs`, `embeddingMs`, `searchMs`, plus `generationQueueMs` and `generationMs` for query, and `totalMs`); the operational log stores them in `details.timings`. With `Accept: text/event-stream` the request also reports its stage while it runs ([user API](./user_api_endpoints.md#request-stages-and-timings)).
- `GET /v1/admin/runtime` shows what the server is busy with right now: the built-in models' queues (state, what runs, queued searches and batches, CPU threads), the external embedding services' queues (with each service's `maxParallelRequests` and calls in flight), running and queued index jobs, answers in progress and waiting per chat service, the process's CPU, memory and event loop lag, and `uptimeSec`. Other tenants' services are never named. The admin panel shows it in the Health view.
- Above those numbers, the Health view's **What this means** box says in one sentence what is waiting right now and which setting is behind it. It reads the same snapshot, with no history, so a hint shows only while its condition holds; otherwise it says "Nothing is waiting right now." A hint names who can change the setting: a service's `maxParallelRequests` is the tenant admin's (Embedding / Chat services), an env variable is the server operator's (restart).

  | Hint | Shown when | What to do |
  |---|---|---|
  | Answers waiting for a chat service | A chat service has answers waiting for a slot | If the LLM server handles more requests in parallel, raise the service's `maxParallelRequests` (`RAG_CHAT_MAX_PARALLEL_REQUESTS` for "server"). Waits longer than `queueTimeoutMs` end with 503 |
  | Built-in model loading | A built-in model is still loading (the first start downloads it) | Wait; searches and indexing start when it is ready |
  | Searches waiting for index batches | Searches are queued while the built-in model runs an index batch | Each search waits for at most one batch. More CPU threads (`RAG_EMBEDDING_BUILTIN_THREADS`) speed up both, or index at a quieter time |
  | Index call slots in use | Every index call slot of an external embedding service is in use (its models added up) and batches wait | Searches are not affected. If the service handles more, raise its `maxParallelRequests` (`RAG_EMBEDDING_MAX_PARALLEL_REQUESTS` for "server") |
  | Index jobs waiting for a slot | `limits.maxConcurrentIndexJobs` jobs run and more are queued | Raise `RAG_MAX_CONCURRENT_INDEX_JOBS` to start more at once; on the built-in model they share one model and do not finish sooner |

  The event loop lag is shown but gets no hint: what is too much depends on the machine.

## Concurrency model

What one backend process guarantees when several collections, users and jobs share it, and what it does not. For an overview from an application's point of view, see [concurrency.md](./concurrency.md).

**How work is scheduled**

- **One embedding scheduler per target** (a built-in model, or an external service + model), shared by every collection that uses it:
  - Searches go first. Searches that wait together are embedded in **one** call (up to 16 texts): searches that arrive while the model is busy cost one more model round together, not one round each. There is no separate limit on searches: the queue, `limits.queueTimeoutMs` and the rate limit bound them.
  - Document batches of index jobs take turns **by job** (round-robin), so a small job is never stuck behind every batch of a big one.
  - Starvation guard: while document batches wait, searches may keep a built-in model busy for at most 1 s in a row (counted from the end of the last document batch); then the next document batch goes first, so indexing always progresses under constant search load (how much slower depends on how long a batch takes; not measured separately).
  - A built-in model runs one call at a time (one worker thread), so a search waits for the call that is running (a document batch of 4 texts, or a merged search call), plus the merged search calls ahead of it if more than 16 searches wait, plus at most one document batch that the starvation guard lets go first. The model uses `embedding.builtinThreads` CPU threads (default: half of the available CPUs, container limit included, at most 8), so it leaves room for the HTTP thread, the parsing worker and Chroma. An external service gets one merged search call beside as many document calls as its `maxParallelRequests` (default 1; raise it for services that really serve requests in parallel, such as most cloud APIs).
  - A request whose client disconnects leaves the queue and is never embedded. In a merged call the other searches still get their result; the HTTP request to an external service is cancelled only when every search in it gave up.
- **Index job queue**: at most `limits.maxConcurrentIndexJobs` jobs (default 2) run at once; more stay `queued` with a `queuePosition` and a live "Waiting for N other index jobs" progress message (the `JOB_WAITING_FOR_SLOT` event itself says "Waiting for a free index slot."), and start in order. Cancelling a queued job takes it out of the queue. Queued jobs survive a restart and are resumed in their order; running jobs are marked interrupted (as before). The sample collection's first job uses the same queue. The CLI indexer (`npm run index`) runs in its own process, outside this queue.
- **Answer generation per chat service, tenants take turns**: a chat service generates at most its `maxParallelRequests` answers at once; more wait in RAGStation's queue (stage `generation_queued`, `generationQueueMs`, at most `limits.queueTimeoutMs`). One service never takes slots from another one, and waiting requests of different tenants take turns. RAGStation manages retrieval for many collections, users and jobs itself. Answer generation (query) runs on the LLM server you connect; that server decides how many answers are generated at once and how fast. RAGStation sends up to the chat service's `maxParallelRequests` requests at once, keeps the rest in its own queue and reports the wait (`generation_queued`, `generationQueueMs`). Waiting inside the LLM server is not visible to RAGStation and counts as `generationMs`.
- One Chroma readability check per retrieve/query (not two).
- **Document parsing in a worker thread**: reading files (PDF, DOC, DOCX, TXT, MD), their SHA-256 and the chunking of an index job run in one shared worker thread, not in the thread that answers HTTP requests. The CPU-bound parts (parsing, hashing, splitting) run one after another on the worker's single thread, while waiting for the disk interleaves between requests, so jobs share the worker request by request; a file that cannot be read fails alone, with the same message as before, and a cancelled job stops before the next file. The folder scan and the Chroma calls stay on the main thread (they are asynchronous I/O).
- **If the parsing worker dies** (for example one job's huge file runs it out of memory), every request that was waiting on it is sent once more to a new worker, one at a time: files of other jobs that were merely in flight are read normally, and only a request that kills the worker a second time fails ("the parsing worker stopped while reading this file"). For a file that is that file's failure; if it happens while a job is chunking, the whole index job fails with that error (nothing is half-indexed: the new version is never swapped in and the active index stays). Per-file failures while reading are different: they only skip that file, which is listed among the unsupported files with its reason ("Failed to load: ...").
- **Built-in model threads** (`embedding.builtinThreads`, default automatic = half of the available CPUs, container CPU limit included, 1 to 8): onnxruntime otherwise uses every core and competes with the HTTP thread, the parsing worker and Chroma. In a one-off micro-benchmark on a 12-thread development machine, 6 threads were the fastest for a search (about 240 ms; 10-12 threads gave 230-440 ms and were noisier) and for a document batch. Searches got markedly slower when other programs loaded the CPU; that was observed during the load test, not measured on its own.

**Guaranteed**

- Collections are isolated as data: each has its own Chroma collections, and a re-index builds a new version next to the active one (blue/green), so reads keep using the active version until the swap. Deleting or re-indexing one collection never changes another one's data.
- The HTTP server stays responsive while documents are embedded: built-in models run in a worker thread, and document parsing runs in another worker thread, so embedding and parsing do not run on the thread that answers `/health`, the admin panel and other requests (that thread still does the folder scan and the Chroma calls; the measured lag is below).
- A search waits for the call that is running and the calls ahead of it as described above, never behind a whole index job.
- A request never waits without bound: `limits.queueTimeoutMs` (default 30 s) bounds each of its waits: the wait in the embedding model's queue for the search, and, for a query, the wait in the chat service's queue (its `maxParallelRequests`). The two are bounded separately, so a query waits at most twice `queueTimeoutMs` in queues in total; `timings.queueMs` and `timings.generationQueueMs` show each wait. After that it gets `503 MODEL_BACKPRESSURE` with `Retry-After` and `details: { stage, waitedMs, retryAfterSeconds }`, and it leaves the queue. `Retry-After` is a tenth of `queueTimeoutMs`, at least 1 and at most 10 seconds (3 s by default). Only the first load (or download) of a built-in model does not count against it. The work itself is bounded by `collectionDefaults.timeoutMs` (default 180 s); a search that hits it also leaves the model's queue.
- Reads of the same collection do not lock each other. While a collection re-indexes, its reads continue from the active version; uploads and deletes of its documents are refused with `409` until the job ends (by design).
- A client can see why a request waits (`waitingFor` in the stage stream), where its time went (`timings`), where a job waits (`queuePosition`) and the current load (`GET /v1/admin/runtime`).

**Not guaranteed**

- Zero delay. The CPU, a built-in model and Chroma are physically shared: searches on a model that is indexing wait for the running batch, and the machine's cores are shared by the model, the server and Chroma.
- Load from outside RAGStation: if another application uses the same Ollama (or other) service, the scheduler cannot see or order its requests.
- A single file that is parsed is not interrupted: cancelling a job takes effect before the next file. Parsing a very large file uses one CPU core in the parsing worker and competes with the model and Chroma for cores.

**Measurements** (`npm run test:load`, one development machine with 12 logical cores and the built-in model, runs of 2026-11-21; the numbers show the shape, not a promise for other hardware). Only runs of the same size are compared side by side. The built-in model's latencies below are from 2026-11-21. The behaviour checks with fake external services were run again on 2026-11-24 (end of this list); on that day the built-in model itself was several times slower for reasons outside RAGStation, so its latencies from that day are not in the table.

Search on another collection while one collection is indexed (scenario 1 at `--quick` size: 4 reader clients, a 250-chunk re-index):

| Code | p50 / p95 / max |
|---|---|
| Embedding scheduler and job queue, before `builtinThreads` and the 4-text batch | 880-940 / 1900-2160 / 2120-2400 ms |
| Current (also `builtinThreads`, built-in batch of 4, parsing worker) | 620-670 / 960-1050 / 1030-1080 ms |

- The baseline before any of this work was measured only at full size (10 reader clients, an 1100-chunk re-index): p50 about 1000 ms, p95 about 1650-1680 ms, max about 2330-2410 ms. That is a different, heavier workload, so it is not in the table.
- Most of a search's time during indexing is waiting for the model (`queueMs`), not the model itself (about 250 ms for a search) or Chroma (about 55 ms).
- Main thread: the event loop lag peaked at 62 ms in the current quick run of scenario 1 (text documents); in the other quick-size scenarios after the parsing worker it reached about 110 and 185 ms. Before the parsing worker it peaked at 565-587 ms when a text re-index started (full size) and at 690 ms when a 360-page PDF started; the PDF case was measured again only at quick size (60 pages, 2026-11-24, below).
- Aborted searches on an external embedding service: before the scheduler, 150 of 190 aborted searches still reached the service in a quick run (2 of 183 in a full run on a saturated machine, so the number depends on load); after it, 0 of 191 in a quick run.
- A small re-index next to a big one: 8-9x slower than alone before the job queue and the round-robin (full size), 2-5x after (quick size, again a different workload).
- `/health` p95 was about 13 ms in scenario 1 and 20-28 ms in the other scenarios; no request failed unexpectedly in any of these runs.
- Heavy CPU load from other programs on the same machine slows the built-in model; an external embedding service (Ollama on a GPU, a cloud API) does not compete with the backend for CPU.
- Short runs of 2026-11-24 (`--quick`, scenarios 2, 4, 5, 7; fake external services):
  - Scenario 2: an external embedding service with `maxParallelRequests` 1 had at most 1 indexing call in flight (741 chunks in 12.3 s); raised to 2 through the API without a restart, 2 in flight (7.6 s).
  - Scenario 7: a chat service with `maxParallelRequests` 2 never got more than 2 answers at once. Under steady load (8 clients, 1 s per answer) `generationQueueMs` was p50 0.85 s and p95 3.8 s. A burst of 8 queries with 12 s per answer gave 6 answers and 2 `503 MODEL_BACKPRESSURE` responses (stage `generation_queued`, `Retry-After` 3 s), and the 2 never reached the LLM.
  - Scenario 4: 485 of 485 cross-tenant reads answered 403, uploads and deletes during the collection's own job answered 409.
  - Scenario 5 (a 60-page PDF at quick size): `/health` p95 29 ms.
  - No unexpected errors (0 of about 5,300 requests).
  - The built-in model alone took 1.5-3.9 s for one search that day (about 0.24 s on 2026-11-21), so built-in searches took 4-7 s at p50 and the main thread lagged up to about 1 s when a re-index started next to 20 clients, roughly the same factor slower. These describe the machine's state and are not compared with the numbers above.
- Run `npm run test:load -- --quick` to measure your own machine (isolated: its own backend, Chroma and data, removed afterwards; see [Scripts](#scripts)).

## Embedding and chat services and their keys

- Embedding services added through the admin panel or `/v1/admin/embedding-services` are stored in the registry (`data/registry.sqlite`), with their API keys in **plain text**. The API never returns a key, and keys are redacted from errors and job errors. Treat the registry file and its backups as secret.
- Whoever can manage embedding services decides where document text is sent, and the server makes requests to the URLs they enter. Only the `admin` role can manage them when admin auth is on; turn it on before other people can reach the server.
- Chat services (`/v1/admin/chat-services`) and each tenant's chat choice (`/v1/admin/chat-settings`) are stored the same way, chat API keys in plain text too. Whoever manages them decides where questions and retrieved document text are sent for answer generation; only the `admin` role can do it when admin auth is on.
- A service's URL or key change applies to the next request of every collection that uses it (clients are cached per service version); no restart and no re-index are needed.

## Publishing a collection to apps and websites

Access keys (admin panel: a collection's **Use in your app** tab, or `/v1/admin/collections/:id/access-keys`) let apps and web pages read one collection; the same tab gives the code (HTML chatbot, JavaScript, curl, Python). Keys are stored in the registry in plain text and shown to admins: they are publishable (a web page that uses one shows it), protected by their scope (one collection, read only, allowed websites, their own request limit) and stopped at once by deleting them.

Before a server is reachable from the internet:

1. Turn on admin auth (`adminAuth.enabled: true` with users, see [admin auth](./admin_auth.md)).
2. Set `RAG_REQUIRE_ACCESS_KEY=true`, so requests without a key (with only an `x-tenant-id` header) are refused.
3. Put the server behind HTTPS (a reverse proxy) and set `RAG_PUBLIC_BASE_URL` to the public address, so the code samples name it and pages of the server itself are recognised.
4. Give each app or website its own key, with only its websites in `allowedOrigins` and a request limit that fits it (shared by all its visitors).
5. Keep `rateLimit.maxRequestsPerMinute` on: it limits requests without a key (and is the default limit of new keys).

## Built-in model

- The built-in model runs in a worker thread of the backend, not in the thread that answers HTTP requests, so the API (searches in other collections, the admin panel, `/health`) keeps answering while a collection is being indexed. It is loaded once (one copy in memory) on first use. Searches go before queued indexing batches (4 texts each), so a search waits at most for the batch that is running. If the worker stops unexpectedly (for example out of memory), the requests waiting for it fail with a clear error and the next request starts it again.

### Download


- The first job with the `builtin` provider downloads the model once into `embedding.cacheDir` (default `models/`; with Docker `./models`): about 346 MB. Before the download starts, the server checks the free disk space there and needs about 600 MB. With less, the job fails with "Not enough free disk space to download it: about … MB is needed in …, … MB is free" and nothing is downloaded; free up space, then re-index.

## Documents on disk

- Every collection keeps its uploaded documents in `data/collections/<collection id>` (with Docker: `./data/collections` next to `docker-compose.yml`). The folder is worked out from the id; no collection reads any other folder on the server. Deleting the collection deletes that folder. Back up `./data` to keep both the documents and the registry.
- A collection with no folder yet (nothing uploaded) or no indexable files cannot be indexed: the check before a re-index reports `NO_INDEXABLE_DOCUMENTS` (its settings can still be saved, with that as a warning) and an index job ends with "This collection has no indexable documents. Upload documents (…), then re-index."
- An upload makes the collection `reindex_required` until the next re-index; until then searches use the previous content. A delete removes the document's chunks from the active index at once (and lowers `chunkCount` / `documentCount`, and `indexedFileCount` by one), so it needs no re-index; if Chroma cannot be reached, nothing is deleted (`503 COLLECTION_STORAGE_INCONSISTENT`).
- Uploads and deletes are refused while the collection's index job is queued or running, so a job always reads a stable set of files.
- The Docker image runs as root, so on a Linux host the files it writes into `./data` (registry and uploads) belong to root; use `sudo` to remove them by hand.

## Index lifecycle and cleanup

- Each re-index builds a new physical Chroma collection and switches the collection to it only when the build succeeds (blue/green), so searches keep working during a rebuild. One re-index job can run per collection at a time.
- **Incremental re-index** (default, `mode: "auto"`): files whose bytes did not change since the active index (same path and SHA-256) are only hashed, not parsed, chunked or embedded; their chunks and stored vectors are copied from the active index into the new version, with the same ids a full re-index would produce. Changed and new files are read and embedded as usual; deleted files are left out. A large collection where one file changed is re-indexed in about the time of that one file plus a Chroma copy. The job falls back to a full rebuild, with the reason in its `fullReason`, when the embedding (provider, model or service), `chunkSize`/`chunkOverlap`, `distanceMetric` or the loader/chunker version (`INDEX_FORMAT_VERSION` in [src/ingestion/chunking.ts](../src/ingestion/chunking.ts), raised whenever the same file would give different chunks) changed, or the active index cannot be read. Indexes built before incremental re-index carry no format version and are rebuilt fully once. `mode: "full"` always rebuilds everything. A failed or cancelled job's half-built version is still deleted; re-running it copies again whatever was unchanged, so it effectively continues where the active index left off. Copying uses only Chroma reads and writes; it never goes through the embedding model's queue. The active index is listed with ids and metadata only, and texts and vectors are read per slice of 64 chunks, so memory stays small for large collections. A slice that cannot be read is embedded instead of failing the job (event `CHUNK_COPY_FALLBACK`). The new version takes its distance metric from the job (fixed when the job was created), so editing the metric while a job waits does not mix metrics.
- One maintenance cycle runs at startup and then every minute (the first periodic run waits until the startup run has finished): it fails index jobs without a heartbeat, queues orphaned queued jobs, deletes retired physical collections whose `cleanup.retentionMs` has passed, and prunes old operational logs (`observability.logRetentionDays`, at most once a day). There is no other cleanup timer.
- Retired physical collections are deleted after `cleanup.retentionMs` (default 1 hour, at least 5 minutes, so searches that resolved the old index before a swap can finish). Their lifecycle states are `delete_pending`, `cleanup_failed` and `failed_build`. A failed delete is retried later, not every minute: after 10 minutes at first, then after about as long as the collection has been retired, at most 6 hours. Only Chroma's own "does not exist" answer counts as already deleted.
- Storage delete handling is idempotent not-found cleanup behavior: deleting something that is already gone is not an error. Accessing another tenant's collection returns `COLLECTION_FORBIDDEN`.
- Interrupted jobs never stay "running". When the server stops (restart, update, `docker compose stop`), it marks its running jobs failed with "Interrupted: the server stopped while this job was running. Re-index again." A running job (in the server or in `npm run index`) also records a heartbeat every 30 seconds; a job without one for 3 minutes (its process crashed or was killed) is failed at startup or by a check that runs every minute. The collection keeps serving its previous index; re-index it again.
- Step 5 of a job (embedding and writing chunks) is the longest and, with a slow embedding model, can take minutes. The job reports it in slices of 64 chunks, embedded in groups of 4 (`builtin`) or 64 (`openai-compatible`; as many slices at once as the service's `maxParallelRequests`, the built-in model one after another): `CHUNKS_EMBEDDED` and `CHUNKS_WRITTEN` events carry the chunk counts, and `progress.updatedAt` of the job shows when the last one was recorded. To keep the event log small, such an event is written only when at least 2 seconds have passed since the previous one, or progress grew by at least 5% of the chunks; none is written for the final chunk (`VECTOR_INDEXING_COMPLETED` covers it). A cancel takes effect after the group or write that is running.
- Docker: the compose file gives the backend `stop_grace_period: 30s` so it can stop cleanly; shutdown stops the built-in model's worker thread after the running jobs are marked interrupted.
- `GET /v1/admin/collections` (with `/v1/admin/jobs/` for job status) is a registry-style discovery endpoint and does not return query/retrieve capability flags. Its items include `readyUrl`, `queryUrl` and `retrieveUrl`; when a collection has no active index yet, the `activeVersion` and `chunkCount` fields stay `null` instead of disappearing from the response shape.
- The HTTP application is assembled in [src/app.ts](../src/app.ts).

## Scripts

- `npm run dev`: start in watch mode. `npm run build` then `npm start`: compile and run.
- `npm run onboard`: write the config interactively (see [configuration.md](./configuration.md)).
- `npm run index -- --collection-id <id> [--full]`: re-index an existing collection from the command line. Like the API's default (`mode: "auto"`), it re-embeds only changed files when it can; `--full` rebuilds everything (the API's `mode: "full"`).
- `npm run admin:hash-password -- "<password>"`: scrypt hash for a config user.
- `npm test`, `npm run test:integration` (needs Chroma), `npm run typecheck`, `npm run typecheck:test`.
- `npm run test:load [-- --scenario 0,1,2,3,4,5,6 --quick --strict --think-ms 3000 --env-dir DIR --model-cache DIR]`: load test and measurement of the concurrency model ([scripts/loadTest.ts](../scripts/loadTest.ts)). It is a pure HTTP client of the API and builds its own isolated environment: a backend on port 3030 started from `--env-dir` (default `../rs-admin-e2e` next to the repository; own registry, uploads and config, deleted at the end; never the repository itself), a Chroma container `rs-admin-e2e-chroma` on port 8030 and a fake OpenAI-compatible embedding service on port 3031. It refuses to start when one of these ports is already in use, stops when its own backend exits, starts that backend without the shell's `RAG_*` variables, never touches port 3010, Chroma on 8000 or `data/`, and removes everything when it ends (also after a crash or Ctrl+C). It needs Docker and the built-in model in `--model-cache` (default `models/` in the repository; a missing model is downloaded, about 350 MB). A full run takes about 40 minutes and uses about 1.5 GB of RAM; `--quick` is a smaller smoke run. Results (`report.md`, `report.json`, `server.log`) go to `.local/load/<timestamp>/`. The pass/fail criteria are provisional and live in one `THRESHOLDS` object at the top of the script; the exit code is 0 unless `--strict` is given.
