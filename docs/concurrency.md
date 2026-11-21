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
- Searches go ahead of indexing work, and searches that wait together are embedded in one call (up to 16; `limits.maxConcurrentEmbeddings`, default 16, caps how many can wait per model). Searches that arrive while the model is busy cost one more model round together, not one round each.
- Index jobs take turns batch by batch, so a small job is not stuck behind a big one.
- A starvation guard keeps indexing moving under constant search load.

**Index jobs are queued, not piled up.**
- At most `limits.maxConcurrentIndexJobs` jobs (default 2) run at once.
- Further jobs wait with a `queuePosition` and a "Waiting for N other index jobs" message.
- Queued jobs survive a restart and start in their order.

**Users and tenants share fairly.**
- Concurrency limits apply per embedding model or service and per chat service, so a slow service never takes capacity from another one.
- Waiting requests of different tenants take turns.

**Overload gets a clear answer.**
- A request never waits without bound. If it waits longer than `limits.queueTimeoutMs` (default 30 s) in total, for a slot and in the embedding model's queue, it gets `503 MODEL_BACKPRESSURE` with `Retry-After` and how long it waited. Only the very first load (or download) of the built-in model does not count.
- A client that disconnects, or a search that times out, leaves the queue, and its search is never sent to the model or service.

**Re-indexing only redoes what changed.**
- A re-index copies the chunks and vectors of unchanged files (same path and SHA-256) from the active version, and embeds only changed and new files.
- If the embedding model, its service or that service's URL, the chunk settings, or the versions of the packages that read and split files changed, the job rebuilds everything and says why in its `fullReason`.
- `mode: "full"` forces a full rebuild.

## What you can see

Every part of this is visible through the API. The admin panel only displays it.

| What | Where |
|---|---|
| Where a search's time went | `timings` on every retrieve and query response: `queueMs`, `embeddingMs`, `searchMs`, `generationQueueMs`, `generationMs`, `totalMs` |
| What a request is doing right now | send `Accept: text/event-stream` and read the `stage` events: `queued` (with `waitingFor`: `indexing`, `other_requests` or `model_loading`), `embedding`, `searching`, `generation_queued`, `generating`; then one `result` or `error` event with the normal body |
| How far an index job is | `GET /v1/admin/jobs/:id`: `progress` with step, `stage` (`embedding` / `writing`), `itemsCompleted` of `itemsTotal` chunks and `updatedAt`; on the job itself `queuePosition` while it waits, and `mode`, `fullReason` and reuse counts for incremental re-index |
| What the server is busy with | `GET /v1/admin/runtime`: queues per embedding model or service, running and queued jobs, slots in use per limit, and the process's CPU, memory and event loop lag |
| The limits in force | `GET /v1/admin/server-info` → `limits` |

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

These numbers come from `npm run test:load` on one development machine with 12 logical cores and the built-in model. They show the shape, not a promise for other hardware, and only runs of the same size are compared directly.

- **Search on another collection while one is indexed** (short run: 4 clients, a 250-chunk re-index): about 0.62-0.67 s at p50 and 0.96-1.05 s at p95 now, against 0.88-0.94 s and 1.9-2.2 s with the same run before the thread and batch-size changes. The heavier baseline from before all of this work (10 clients, 1100 chunks) had about 1 s at p50 and 1.7 s at p95.
- **Main thread:** the event loop lag peaked at 62 ms in the current short run with text files. Before document parsing moved to a worker thread it reached 0.57-0.69 s when a job started; the 360-page PDF case has not been measured again since.
- **Small re-index next to a big one:** 2-5x slower than alone, against 8-9x before (different run sizes).
- **Aborted searches that still reached an external embedding service:** 0 of 191 now; 150 of 190 in the same short run before.
- **Unexpected errors:** none in any run.

The full table is in [operations.md](./operations.md#concurrency-model). Run `npm run test:load -- --quick` to measure your own machine; it uses its own backend, Chroma and data, and removes them afterwards.

## Limits

- **Not zero delay.** The CPU, the built-in model and Chroma are physically shared: a search on a model that is indexing waits for the call that is running (a batch of 4 texts with the built-in model) and the calls ahead of it.
  - For large document sets or many users, use an external embedding service such as Ollama on a GPU or a cloud API.
  - `limits.maxConcurrentDocumentBatches` lets a service that serves requests in parallel take more indexing work.
- **Load from outside RAGStation** on the same embedding service, or heavy CPU use by other programs on the same machine, is outside the scheduler's control.
- **One backend process.** Rate limits, sessions and queues are kept in memory; horizontal scaling over several processes is not supported yet.
- **Uploading or deleting documents** of a collection is refused (`409`) while that collection's own index job is queued or running, so a job always reads a stable set of files.
- **The CLI indexer** (`npm run index`) runs in its own process, outside the job queue.
