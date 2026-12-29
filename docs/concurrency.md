# Many collections, many users, one server

RAGStation serves many collections, tenants and users from one backend process, and it keeps indexing from getting in the way of search. This page is the home for how that works: the scheduler, the queues, backpressure, fairness and the measured numbers. The settings that tune it are in [configuration.md](./configuration.md#concurrency-settings-who-sets-what).

## What you can rely on

**Collections are independent.**
- Each collection has its own documents, its own storage in the vector database and its own embedding model.
- Creating, re-indexing or deleting one collection never changes another one's data.

**Search keeps working while you re-index.**
- A re-index builds a new version next to the active one (blue/green).
- Searches use the active version until the new one is complete, then switch over.
- A failed re-index leaves the active version untouched.
- Reads of the same collection do not lock each other.

**The server stays responsive.**
- Embedding with the built-in model and document parsing (PDF, Office files, spreadsheets, …) run in worker threads, not in the thread that answers HTTP requests.
- `/health`, the admin panel and searches keep answering while large documents are read and embedded (the measured main-thread lag is below). The HTTP thread still does the folder scan and the vector store calls; both are asynchronous I/O.

**Search goes first, and indexing still finishes.**
- Every embedding model or service has one scheduler, shared by all collections that use it.
- Searches go ahead of indexing work, and searches that wait together are embedded in one call (up to 16 distinct texts). Searches that arrive while the model is busy cost one more model round together, not one round each. There is no separate limit on searches: the queue, the queue wait and the rate limit bound them.
- A question asked before is not embedded again. Each embedding model or service has its own LRU cache of query vectors: at most 512 entries and an estimated 32 MiB (the estimate counts the vectors and a little per entry, not the keys, so the real footprint is somewhat higher), each entry living 10 minutes. Only the exact question matches, and it is keyed by a SHA-256 hash of it, so the cache does not retain the question text; questions over 16 KiB are not cached. A hit skips the model queue, and a query that arrived while the same embedding was in flight is checked again before dispatch, so it does not repeat completed work; two identical queries waiting together go to the model as one text. Changing the model or an external service's URL/key creates a fresh instance and cache. What each cache holds and how often it is reused: `queryEmbeddingCache` in [GET /v1/admin/runtime](./admin_api_endpoints.md#get-v1adminruntime).
- Index jobs take turns batch by batch (round-robin by job), so a small job is not stuck behind every batch of a big one.
- A starvation guard keeps indexing moving under constant search load: while document batches wait, searches may keep a built-in model busy for at most 1 s in a row (counted from the end of the last document batch); then the next document batch goes first. How much slower indexing gets depends on how long a batch takes; this was not measured separately.
- A built-in model runs one call at a time (one worker thread). A search waits for the call that is running (a document batch of 4 texts, or a merged search call), plus the merged search calls ahead of it if more than 16 searches wait, plus at most one document batch that the starvation guard lets go first. Never behind a whole index job.
- On an external embedding service the search call goes beside the indexing calls, so searches do not wait behind indexing there. The service gets at most its `maxParallelRequests` indexing calls at once, from one job or shared by several; a single job sends that many at once, so raising the value speeds up even one big re-index on a service that really works in parallel.
- A request whose client disconnects, or a search that times out, leaves the queue and is never embedded. In a merged call the other searches still get their result; the HTTP request to an external service is cancelled only when every search in it gave up.

**Index jobs are queued, not piled up.**
- At most *Index jobs at once* (Settings > Load, default 2) jobs run at once.
- Further jobs wait with a `queuePosition` and a live "Waiting for N other index jobs" progress message (computed by the server; the `JOB_WAITING_FOR_SLOT` event message is the static "Waiting for a free index slot."). They start in order, and cancelling a queued job takes it out of the queue.
- Queued jobs survive a restart and start in their order; running jobs are marked interrupted. The sample collection's first job and the jobs the folder check starts ([operations.md](./operations.md#index-lifecycle-and-cleanup)) use the same queue.

**Users and tenants share fairly.**
- Every embedding model or service has its own queue and every chat service its own slots, so a slow service never takes capacity from another one.
- Waiting answers of different tenants take turns on a shared chat service.
- The rate limit (*Requests per minute* in Settings > Load, default 60, per tenant, user, collection and operation) keeps one client from flooding the others.

**Overload gets a clear answer.**
- A request never waits without bound. If it waits longer than *Longest wait in a queue* (Settings > Load, default 30 s) in the embedding model's queue or for its chat service, it gets `503 MODEL_BACKPRESSURE` with `Retry-After` and how long it waited, and it leaves the queue. The status, header and `details` are in [Public Error Codes](./user_api_endpoints.md#public-error-codes) and [Request stages and timings](./user_api_endpoints.md#request-stages-and-timings).
- The search wait and, for a query, the chat wait are bounded separately, so a query waits at most twice that in queues in total; `timings.queueMs` and `timings.generationQueueMs` show each wait.
- Only the very first load (or download) of the built-in model does not count against the wait.
- The work itself is bounded by *Step timeout* (`stepTimeoutMs`, Settings > Load, default 180 s); a search that hits it also leaves the model's queue.

**Re-indexing only redoes what changed.**
- A re-index copies the chunks and vectors of unchanged files from the active version and embeds only changed and new files; `mode: "full"` forces a full rebuild. When it has to rebuild everything anyway, the job says why in its `fullReason`. The rules are in [operations.md](./operations.md#index-lifecycle-and-cleanup).

## How the workers behave

- **Document parsing in a worker thread.** Reading files (every supported format), their SHA-256 and the chunking of an index job run in one shared worker thread. The CPU-bound parts run one after another on the worker's single thread, while waiting for the disk interleaves between requests, so jobs share the worker request by request. A file that cannot be read fails alone, with the same message as before. Cancelling a job sends an abort into the active file load; synchronous parser work still finishes its current CPU-bound section, while asynchronous loading and OCR stop at their next cancellation point.
- **OCR has its own bounded queue inside the parsing worker.** Tesseract recognition runs in worker threads, one recognition at a time in each parsing-worker process, so a scanned PDF cannot start several CPU-heavy recognitions at once. Up to two warm workers, keyed by language set and cache directory, are kept in an LRU pool for 60 seconds when idle, so alternating multilingual jobs do not restart WASM for every page. It still shares the machine with the built-in embedding model; a scanned page is much slower than a text page. Recognizing a page and rendering it each time out after 30 s (a render that times out ends the file's OCR, because it cannot be stopped midway), and at most 100 pages and 15 minutes of OCR are spent on one file; the rest is reported as `FILE_OCR_INCOMPLETE` instead of failing the file. Cancelling a job aborts the active recognition and discards its worker, or stops before the next page/render. In-process users such as `npm run eval` close the warm pool explicitly so they can exit immediately.
- **If the parsing worker dies** (for example one job's huge file runs it out of memory), every request that was waiting on it is sent once more to a new worker, one at a time: files of other jobs that were merely in flight are read normally, and only a request that kills the worker a second time fails ("the parsing worker stopped while reading this file"). If that happens while a job is chunking, the whole index job fails with that error. Nothing is half-indexed: the new version is never swapped in and the active index stays. Per-file failures while reading are different: they only skip that file, which is listed among the unsupported files with its reason ("Failed to load: ...").
- **If the built-in model's worker stops** (for example out of memory), the requests waiting for it fail with a clear error and the next request starts it again.
- **Built-in model threads** (`RAG_EMBEDDING_BUILTIN_THREADS`, rules in [configuration.md](./configuration.md#the-machine-env)): onnxruntime otherwise uses every core and competes with the HTTP thread, the parsing worker and the vector database. In a one-off micro-benchmark on a 12-thread development machine, 6 threads were the fastest for a search (about 240 ms; 10-12 threads gave 230-440 ms and were noisier) and for a document batch. Searches got markedly slower when other programs loaded the CPU; that was observed during the load test, not measured on its own.
- **Adding a retrieval model.** A model added under **Retrieval models** ([API](./admin_api_endpoints.md#retrieval-models)) is downloaded and tested in the background in its own worker thread (an embedding model is loaded up to three times to compare poolings, one load at a time, and closed afterwards). It costs CPU and memory while it runs but never blocks searches. Each load is bounded (30 minutes) and a download can be cancelled.
- One vector store readability check per retrieve/query (not two).
- **Hybrid search adds no queue.** It is on for new collections, so this is the usual cost of a search. Keyword writes (indexing) and keyword searches are synchronous SQLite calls on the main thread (a write stems the words and goes in groups of 16 chunks, with other requests served between two groups; a group takes from a few milliseconds to a few tens of them, more while its words are new to the stem cache. Searches take milliseconds on small and medium collections; not measured on very large ones, where a search with many words can take longer and holds up other requests for that time; each response shows this cost in `timings.keywordSearchMs`). While `npm run index` (a separate process) writes to the same file, a search waits for the write to finish (at most 5 s, then the search falls back to vector only with reason `failed`); a hybrid search costs one extra vector store query for the passages only the keyword search found (none when the vector search already returned them all).
- **Neighbouring passages add no queue.** One read from the vector store per search or answer request.
- **A search limited to documents that found nothing reads the index's stored paths and searches again on them.** One more read from the vector store, and only on that path (a search that finds chunks never pays for it): the distinct `sourcePath` values of the collection, metadata only, which is what tells "the index holds those documents under another root, so search on the paths it stores" from "there is nothing here". When the documents are under another root the search runs again on the union of this server's paths and the stored ones — extra vector searches, only on a search that found nothing: one, unless that union is longer than the setting `maxSearchFiles`, and then one per batch of that many, the closest of all of them kept — and `409 SEARCH_FILES_ROOT_MISMATCH` stays only for when that search finds no chunk of them either. PostgreSQL answers the read in one query on an index of that key; Chroma, Qdrant, Weaviate and OpenSearch are read page by page, so on a very large index this can take a while. It runs under the search's own time budget and never fails the request: when it does not finish, the search keeps the empty answer it would have had. [Why the check is there](./architecture.md#search-within-given-documents).

## Reranking

A collection with a reranker ([admin fields](./admin_api_endpoints.md#reranking)) scores its candidate passages with a built-in cross-encoder after the vector search. The model runs in its own worker thread, so it never blocks the HTTP server, with the same onnx threads as the built-in embedding model (`RAG_EMBEDDING_BUILTIN_THREADS`).

- **One request at a time per rerank model.** Each model has one slot (a semaphore); tenants take turns for it, like for chat services. The model is shared by every collection that uses it.
- **Waiting is bounded, and never fatal.** A search waits for the slot at most the setting `queueTimeoutMs`; scoring may take at most the step timeout. When the wait or the scoring runs out, the model is still downloading or loading, or it fails, the search does not fail and does not return `503`: it returns the passages in vector order with `rerank.applied: false` and a `reason` (`busy`, `timeout`, `model_loading`, `failed`), and writes an operational log line (operation `rerank`, status `skipped`).
- **Cost.** Scoring takes time in proportion to `rerankCandidates` (on the evaluation set, on a CPU: about 0.6 s with 10 candidates and 1.2 s with 20). It is reported as `timings.rerankMs` and as the `reranking` stage.
- **What you can see.** `GET /v1/admin/runtime` lists `rerankModels` with `state`, `inUse` and `waiting`.

## Query and the LLM

Retrieval is RAGStation's own work and everything above applies to it. Answers (`/query`) are different:

> RAGStation manages retrieval for many collections, users and jobs itself. Answer generation (query) runs on the LLM server you connect; that server decides how many answers are generated at once and how fast. RAGStation sends up to the chat service's `maxParallelRequests` requests at once, keeps the rest in its own queue and reports the wait (`generation_queued`, `generationQueueMs`). Waiting inside the LLM server is not visible to RAGStation and counts as `generationMs`.

- Set each chat service's `maxParallelRequests` to what its LLM server really handles (for Ollama `OLLAMA_NUM_PARALLEL`, for a cloud API its concurrency limit). The default is 1: extra answers wait in RAGStation's queue, where the wait is visible and bounded by *Longest wait in a queue*.
- A higher value than the LLM server handles does not make answers faster; it only moves the waiting into the LLM server, where RAGStation cannot see it, and the request is then bounded only by *Step timeout* (`stepTimeoutMs`, Settings > Load).
- How fast answers come depends on the LLM server and its hardware; RAGStation does not promise it.
- `GET /v1/admin/server-info` returns this statement as `generation.note`, so clients can show it; `GET /v1/admin/runtime` → `generation` shows each chat service's answers in progress and waiting.

## Evaluation runs

An [evaluation run](./admin_api_endpoints.md#evaluation) searches its questions one after another, and one run at a time on the whole server. Its searches go through the same queues as live ones, with the same priority: at most one of them is in flight, and the queue wait (`queueTimeoutMs`) applies to it too — a search that runs out of it fails the run.

## Who sets what

The three kinds of setting (machine, server-wide, per service) and where each is changed are in [configuration.md](./configuration.md#concurrency-settings-who-sets-what).

## What you can see

Every part of this is visible through the API. The admin panel only displays it.

| What | Where |
|---|---|
| Where a search's time went | `timings` on every retrieve and query response ([fields](./user_api_endpoints.md#request-stages-and-timings)) |
| What a request is doing right now, and why it waits | `Accept: text/event-stream` and the `stage` events with `waitingFor` ([stage stream](./user_api_endpoints.md#request-stages-and-timings)) |
| How far an index job is, and where it waits | `progress` and `queuePosition` of `GET /v1/admin/jobs/:id` ([job fields](./admin_api_endpoints.md#get-v1adminjobsjobid)); `mode`, `fullReason` and reuse counts for an incremental re-index |
| Rerank models and their queue | `rerankModels` in `GET /v1/admin/runtime` |
| What the server is busy with | `GET /v1/admin/runtime` ([fields](./admin_api_endpoints.md#get-v1adminruntime); how the Health view reads it: [operations.md](./operations.md#logs-and-timings)) |
| The settings in force | `GET /v1/admin/settings`; the machine's CPU threads in `GET /v1/admin/server-info` → `builtinThreads` |

## Measured

These numbers come from `npm run test:load` on one development machine with 12 logical cores and the built-in model. They show the shape, not a promise for other hardware, and only runs of the same size are compared side by side. The built-in model's latencies are from runs of 2026-11-21. The behaviour checks with fake external services were run again on 2026-11-24 (end of this list); on that day the built-in model itself was several times slower for reasons outside RAGStation, so its latencies from that day are not in the table.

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

Short runs of 2026-11-24 (`--quick`, scenarios 2, 4, 5 and 7), which check behaviour that does not depend on the machine's speed, with fake external services:

- **External embedding service, `maxParallelRequests`:** at 1 the service never had more than 1 indexing call in flight and a 741-chunk re-index took 12.3 s; raised to 2 through the API while the server ran, it had 2 in flight and the same re-index took 7.6 s. Searches on a collection of that service, meanwhile: p50 0.44 s, p95 0.67 s (the fake service answers in 300 ms).
- **Answer generation, chat service with `maxParallelRequests` 2:** the LLM never got more than 2 answers at once. With 8 clients asking in a loop (fake LLM: 1 s per answer), the others waited in RAGStation's queue (`generationQueueMs` p50 0.85 s, p95 3.8 s; 9 of 12 streamed queries showed `generation_queued`). With 8 queries at once and 12 s per answer, 6 were answered and 2 got `503 MODEL_BACKPRESSURE` (stage `generation_queued`, `Retry-After` 3 s) after their 30 s in the chat queue; those 2 never reached the LLM.
- **Two tenants on one collection that is re-indexed:** 485 of 485 cross-tenant reads answered 403; uploading and deleting files of that collection during its job answered 409.
- **A PDF being indexed** (60 pages at this size): `/health` p95 29 ms.
- **Unexpected errors:** 0 of about 5,300 requests.
- **The built-in model was much slower on that day** for reasons outside RAGStation: the model alone, without RAGStation, took 1.5-3.9 s for one search (about 0.24 s on 2026-11-21). Searches with it took 4-7 s at p50 and the main thread lagged up to about 1 s (when a re-index started next to 20 clients), roughly that same factor slower than on 2026-11-21. Those numbers describe the machine's state, so they are not compared with the ones above.

Run `npm run test:load -- --quick` to measure your own machine; it uses its own backend, Chroma and data, and removes them afterwards (see [Scripts](./operations.md#scripts)).

## Limits

- **Not zero delay.** The CPU, the built-in model and the vector database are physically shared: a search on a model that is indexing waits for the call that is running (a batch of 4 texts with the built-in model) and the calls ahead of it. The machine's cores are shared by the model, the server and the vector database.
  - For large document sets or many users, use an external embedding service such as Ollama on a GPU or a cloud API.
  - An external service's `maxParallelRequests` lets a service that serves requests in parallel take more indexing work, also from a single job.
- **Load from outside RAGStation** on the same embedding or chat service (for example another application using the same Ollama), or heavy CPU use by other programs on the same machine, is outside the scheduler's control: it cannot see or order those requests.
- **Parsing a very large file** uses one CPU core in the parsing worker and competes with the model and the vector database for cores. Cancelling a job reaches the active file load: OCR stops at the current recognition/page boundary, while a synchronous parser must first finish its current CPU-bound section.
- **One backend process.** Rate limits, sessions and queues are kept in memory; horizontal scaling over several processes is not supported yet.
- **Uploading or deleting documents** of a collection is refused (`409`) while that collection's own index job is queued or running, so a job always reads a stable set of files.
- **The CLI indexer** (`npm run index`) runs in its own process, outside the job queue.
