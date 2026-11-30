# Many collections, many users, one server

RAGStation serves many collections, tenants and users from one backend process, and it keeps indexing from getting in the way of search. This page describes what that means for an application built on it. The detailed rules are in [operations.md → Concurrency model](./operations.md#concurrency-model).

## What you can rely on

**Collections are independent.**
- Each collection has its own documents, its own Chroma storage and its own embedding model.
- Creating, re-indexing or deleting one collection never changes another one's data.

**Search keeps working while you re-index.**
- A re-index builds a new version next to the active one (blue/green).
- Searches use the active version until the new one is complete, then switch over.
- A failed re-index leaves the active version untouched.

**The server stays responsive.**
- Embedding with the built-in model and document parsing (PDF, DOCX, …) run in worker threads, not in the thread that answers HTTP requests.
- `/health`, the admin panel and searches keep answering while large documents are read and embedded (the measured main-thread lag is below).

**Search goes first, and indexing still finishes.**
- Every embedding model or service has one scheduler, shared by all collections that use it.
- Searches go ahead of indexing work, and searches that wait together are embedded in one call (up to 16). Searches that arrive while the model is busy cost one more model round together, not one round each.
- On an external embedding service the search call goes beside the indexing calls, so searches do not wait behind indexing there. The service gets at most its `maxParallelRequests` indexing calls at once, from one job or shared by several; a single job sends that many at once, so raising the value speeds up even one big re-index on a service that really works in parallel.
- Index jobs take turns batch by batch, so a small job is not stuck behind a big one.
- A starvation guard keeps indexing moving under constant search load.

**Index jobs are queued, not piled up.**
- At most *Index jobs at once* (Settings > Load, default 2) jobs run at once.
- Further jobs wait with a `queuePosition` and a live "Waiting for N other index jobs" progress message (computed by the server; the `JOB_WAITING_FOR_SLOT` event message is the static "Waiting for a free index slot.").
- Queued jobs survive a restart and start in their order.

**Users and tenants share fairly.**
- Every embedding model or service has its own queue and every chat service its own slots, so a slow service never takes capacity from another one.
- Waiting answers of different tenants take turns on a shared chat service.
- The rate limit (*Requests per minute* in Settings > Load, default 60, per tenant, user, collection and operation) keeps one client from flooding the others.

**Overload gets a clear answer.**
- A request never waits without bound. If it waits longer than *Longest wait in a queue* (Settings > Load, default 30 s) in the embedding model's queue or for its chat service, it gets `503 MODEL_BACKPRESSURE` with `Retry-After` and how long it waited. Only the very first load (or download) of the built-in model does not count.
- A client that disconnects, or a search that times out, leaves the queue, and its search is never sent to the model or service.

**Re-indexing only redoes what changed.**
- A re-index copies the chunks and vectors of unchanged files (same path and SHA-256) from the active version, and embeds only changed and new files.
- If the embedding model, its service or that service's URL, the chunk settings, the distance metric (`distance_metric_changed`), or the versions of the packages that read and split files changed, or the active index cannot be read, the job rebuilds everything and says why in its `fullReason`.
- `mode: "full"` forces a full rebuild.

## Query and the LLM

Retrieval is RAGStation's own work and everything above applies to it. Answers (`/query`) are different:

> RAGStation manages retrieval for many collections, users and jobs itself. Answer generation (query) runs on the LLM server you connect; that server decides how many answers are generated at once and how fast. RAGStation sends up to the chat service's `maxParallelRequests` requests at once, keeps the rest in its own queue and reports the wait (`generation_queued`, `generationQueueMs`). Waiting inside the LLM server is not visible to RAGStation and counts as `generationMs`.

- Set each chat service's `maxParallelRequests` to what its LLM server really handles (for Ollama `OLLAMA_NUM_PARALLEL`, for a cloud API its concurrency limit). The default is 1: extra answers wait in RAGStation's queue, where the wait is visible and bounded by *Longest wait in a queue*.
- A higher value than the LLM server handles does not make answers faster; it only moves the waiting into the LLM server, where RAGStation cannot see it, and the request is then bounded only by *Step timeout* (`stepTimeoutMs`, Settings > Load).
- How fast answers come depends on the LLM server and its hardware; RAGStation does not promise it.
- `GET /v1/admin/server-info` returns this statement as `generation.note`; `GET /v1/admin/runtime` → `generation` shows each chat service's answers in progress and waiting.

## Settings

| Setting | Who sets it | Where |
|---|---|---|
| *Longest wait in a queue* (30 s), *Index jobs at once* (2), *Requests per minute* (60), *Step timeout* (180 s) | An admin; they apply to every tenant | Admin panel: **Settings** > **Load** (or `PUT /v1/admin/settings`); applies at once |
| CPU threads of the built-in model (automatic) | Whoever runs the server | `.env`: `RAG_EMBEDDING_BUILTIN_THREADS`, then restart. Shown as `builtinThreads` in `GET /v1/admin/server-info` |
| `maxParallelRequests` of an embedding or chat service (1) | The admin who adds the service | Admin panel (**Embedding services**, **Chat services**) or the service API; applies at once |

Details: [configuration.md](./configuration.md#concurrency-settings-who-sets-what).

## What you can see

Every part of this is visible through the API. The admin panel only displays it.

| What | Where |
|---|---|
| Where a search's time went | `timings` on every retrieve and query response: `queueMs`, `embeddingMs`, `searchMs`, `generationQueueMs`, `generationMs`, `totalMs` |
| What a request is doing right now | send `Accept: text/event-stream` and read the `stage` events: `queued` (with `waitingFor`: `indexing`, `other_requests` or `model_loading`), `embedding`, `searching`, `generation_queued`, `generating`; then one `result` or `error` event with the normal body |
| How far an index job is | `GET /v1/admin/jobs/:id`: `progress` with step, `stage` (`copying` / `embedding` / `writing`), `itemsCompleted` of `itemsTotal` (`unit`: chunks) and `updatedAt`; on the job itself `queuePosition` while it waits, and `mode`, `fullReason` and reuse counts for incremental re-index |
| What the server is busy with | `GET /v1/admin/runtime`: queues per embedding model or service (with each service's `maxParallelRequests` and calls in flight), running and queued jobs, answers in progress and waiting per chat service, and the process's CPU, memory and event loop lag |
| The settings in force | `GET /v1/admin/settings` (every setting with its value, default and who changed it); the machine's CPU threads in `GET /v1/admin/server-info` → `builtinThreads` |

Example of a streamed retrieve while another collection is being indexed:

```text
event: stage
data: {"stage":"queued","waitingFor":"indexing"}

event: stage
data: {"stage":"embedding"}

event: stage
data: {"stage":"searching"}

event: result
data: {"question":"…","sources":[…],"timings":{"queueMs":409,"embeddingMs":251,"searchMs":54,"totalMs":716}, …}
```

## Measured

These numbers come from `npm run test:load` on one development machine with 12 logical cores and the built-in model. They show the shape, not a promise for other hardware, and only runs of the same size are compared directly. The built-in model's latencies are from runs of 2026-11-21; the behaviour checks with fake external services are from short runs of 2026-11-24 (below).

- **Search on another collection while one is indexed** (short run: 4 clients, a 250-chunk re-index): about 0.62-0.67 s at p50 and 0.96-1.05 s at p95 now, against 0.88-0.94 s and 1.9-2.2 s with the same run before the thread and batch-size changes. The heavier baseline from before all of this work (10 clients, 1100 chunks) had about 1 s at p50 and 1.7 s at p95.
- **Main thread:** the event loop lag peaked at 62 ms in the current short run of the search-while-indexing scenario (text files) and at about 110-185 ms in the other short scenarios; `/health` p95 was 13 ms there and 20-28 ms in the others. Before document parsing moved to a worker thread it reached 0.57-0.69 s when a job started; the 360-page PDF case was measured again only at quick size (60 pages, 2026-11-24, below).
- **Small re-index next to a big one:** 2-5x slower than alone, against 8-9x before (different run sizes).
- **Aborted searches that still reached an external embedding service:** 0 of 191 now; 150 of 190 in the same short run before.
- **Unexpected errors:** none in any run.

Short runs of 2026-11-24 (`--quick`, scenarios 2, 4, 5 and 7). These check behaviour that does not depend on the machine's speed, with fake external services:

- **External embedding service, `maxParallelRequests`:** at 1 the service never had more than 1 indexing call in flight and a 741-chunk re-index took 12.3 s; raised to 2 through the API while the server ran, it had 2 in flight and the same re-index took 7.6 s. Searches on a collection of that service, meanwhile: p50 0.44 s, p95 0.67 s (the fake service answers in 300 ms).
- **Answer generation, chat service with `maxParallelRequests` 2:** the LLM never got more than 2 answers at once. With 8 clients asking in a loop (fake LLM: 1 s per answer), the others waited in RAGStation's queue (`generationQueueMs` p50 0.85 s, p95 3.8 s; 9 of 12 streamed queries showed `generation_queued`). With 8 queries at once and 12 s per answer, 6 were answered and 2 got `503 MODEL_BACKPRESSURE` (stage `generation_queued`, `Retry-After` 3 s) after their 30 s in the chat queue; those 2 never reached the LLM.
- **Two tenants on one collection that is re-indexed:** 485 of 485 cross-tenant reads answered 403; uploading and deleting files of that collection during its job answered 409.
- **A PDF being indexed** (60 pages at this size): `/health` p95 29 ms.
- **Unexpected errors:** 0 of about 5,300 requests.
- **The built-in model was much slower on that day** for reasons outside RAGStation: the model alone, without RAGStation, took 1.5-3.9 s for one search (about 0.24 s on 2026-11-21). Searches with it took 4-7 s at p50 and the main thread lagged up to about 1 s (when a re-index started next to 20 clients), roughly that same factor slower than on 2026-11-21. Those numbers describe the machine's state, so they are not compared with the ones above.

The full table is in [operations.md](./operations.md#concurrency-model). Run `npm run test:load -- --quick` to measure your own machine; it uses its own backend, Chroma and data, and removes them afterwards.

## Limits

- **Not zero delay.** The CPU, the built-in model and Chroma are physically shared: a search on a model that is indexing waits for the call that is running (a batch of 4 texts with the built-in model) and the calls ahead of it.
  - For large document sets or many users, use an external embedding service such as Ollama on a GPU or a cloud API.
  - An external service's `maxParallelRequests` lets a service that serves requests in parallel take more indexing work, also from a single job.
- **Load from outside RAGStation** on the same embedding service, or heavy CPU use by other programs on the same machine, is outside the scheduler's control.
- **One backend process.** Rate limits, sessions and queues are kept in memory; horizontal scaling over several processes is not supported yet.
- **Uploading or deleting documents** of a collection is refused (`409`) while that collection's own index job is queued or running, so a job always reads a stable set of files.
- **The CLI indexer** (`npm run index`) runs in its own process, outside the job queue.
