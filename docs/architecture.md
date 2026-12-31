# RAGStation architecture

> The architectural rationale of RAGStation (formerly Radar RAG and Vanilla RAG Backend). In this document "vanilla RAG" is the name for the basic (textbook) RAG flow that connects the retrieval and generation steps directly.

## 1. Purpose and scope

This document has two goals, brought together in one place:

1. To make clear which basic components a vanilla RAG backend consists of in theory.
2. To explain how this theoretical architecture is implemented in this repo, with which files and flows.

This repo is not an "agentic RAG" system. It is an implementation of a "Vanilla RAG backend".
The goal is to take a single user question and:

1. find the right documents,
2. extract the relevant parts from those documents,
3. give this context to the LLM,
4. return the answer through the API.

For this reason the architecture is kept simple on purpose. There is no router, tool orchestration, self-reflection, multi-hop planning or agent loop. An AI assistant that wants one runs it itself, over `/retrieve` or the [MCP server](#mcp-server).

## 2. What is a vanilla RAG backend?

A vanilla RAG backend is the most basic backend architecture. It connects the retrieval and generation steps directly.

In its simplest form it consists of this flow:

1. Read the data source.
2. Split the documents into chunks that suit the model.
3. Convert the chunks to embeddings.
4. Write the embeddings to a vector store.
5. When a user question arrives, embed the question.
6. Fetch the most similar chunks.
7. Give these chunks to the LLM in the prompt.
8. Return the answer to the client.

In this approach the main job of the backend is to set up the contract between retrieval and generation.

## 3. The architectural decision of this repo

This repo builds Vanilla RAG as a backend on these principles:

- The HTTP API layer and the RAG orchestration are separated.
- The indexing flow and the query flow are separated.
- LangChain is used as the retrieval and model integration layer.
- The vectors live in one vector database per server, chosen by `RAG_VECTOR_STORE`: Chroma (the default), PostgreSQL with pgvector, Qdrant, Weaviate or OpenSearch. Each is reached through the vector store adapter of [src/vectorStores/](../src/vectorStores/) ([Vector store adapter](#vector-store-adapter) below).
- Embeddings come through the LangChain `Embeddings` interface from one of two providers: `builtin` (the default; `onnx-community/embeddinggemma-2-ONNX`, q8, ~346 MB with the tokenizer, runs on the CPU inside the backend process with transformers.js v4, and is downloaded once on first use into the `RAG_EMBEDDING_CACHE_DIR` folder (default `models/`); no external service is needed) or `openai-compatible` (the project's own `OpenAICompatibleEmbeddings` client with any OpenAI-compatible `/v1/embeddings` API: Ollama `http://localhost:11434/v1`, OpenAI, LM Studio, vLLM...). The backend no longer depends on Ollama; Ollama is only one of the possible targets of the `openai-compatible` provider (or of the chat LLM).
- The built-in embedding and reranker models come from two places: a fixed catalog in code (EmbeddingGemma, the multilingual reranker; these cannot be removed) and the registry table `local_models` (models an admin added from Hugging Face; server-wide, not per tenant). The synchronous lookups (`src/embeddings/models.ts`, `src/reranking/models.ts`) see both, and the worker threads get the full model spec (pooling, prefixes, weights) with each load, so they need no registry access. Details: [src/localModels/](../src/localModels/) and [Retrieval models](./admin_api_endpoints.md#retrieval-models).
- Answer generation is optional: the chat LLM connects through LangChain `ChatOpenAICompletions` (`@langchain/openai`) to any OpenAI-compatible chat completions API (Ollama `http://localhost:11434/v1`, LM Studio, vLLM, OpenAI, OpenRouter...). The chat LLM belongs to the tenant, not to the collection: `/query` is answered only by the tenant's choice (`/v1/admin/chat-settings`: a chat service + a model); with no choice it returns `503 CHAT_NOT_CONFIGURED` (retrieve-only); `DELETE /v1/admin/chat-settings` turns answer generation off again. There is no chat LLM that comes from `.env`. Chat services (`/v1/admin/chat-services`, "Chat services" in the admin panel) use the same API contract and the same route code as embedding services; if the chosen service has been deleted, the system does not fall back to another service, and `/query` returns `503 CHAT_NOT_CONFIGURED` with the reason. The default state is retrieve-only.
- Settings are kept in two places and there is one rule: **`.env` manages the machine, the admin panel manages everything else.** There is no config file; machine settings come from the `MACHINE_ENV` list in [src/config.ts](../src/config.ts), other settings come from the `server_settings` table in the registry ([src/settings.ts](../src/settings.ts)) (see 5.6).

As a result of these decisions the project gets a minimal but readable backend skeleton.

### Everything rests on the API

The backend and its `/v1` API are the main work of this project. The admin panel, the MCP server, the chat widget and any later add-on are made to help its users and are built on that API, so that anyone can write a better one with the API alone. An add-on offers only what the API already offers, through the same backend operation, and what the API lacks is added to the API first. The reason is one implementation per piece of work: an add-on with its own path to the data would need its own access checks, limits and fixes, and the copies would drift apart. The rule for changes is in [CONTRIBUTING.md](../CONTRIBUTING.md#design-principles).

Not yet true everywhere: the MCP tools `ragstation_read_around` and `ragstation_read_document_part` have no endpoint of their own under `/v1/rag`, and the document list that `ragstation_list_documents` gives is only in the admin API. These endpoints are to be added; no further tool is added this way.

## 4. High-level architecture

```mermaid
flowchart TD
    U[Client] --> APP[Express App\nsrc/app.ts]
    APP --> RAGAPI[RAG Router\nsrc/http/ragRouter.ts]
    APP --> ADMINAPI[Admin Router\nsrc/http/adminRouter.ts]
    APP --> READY[Health/Readiness\n/health + /ready]

    RAGAPI --> REG[(SQLite Registry\ncollections + index_jobs + physical_collections)]
    ADMINAPI --> REG
    RAGAPI --> RAG[src/rag.ts]
    RAG --> CHROMA[(Chroma)]
    RAG --> EMB[Embedding provider\nbuiltin: in-process ONNX\nor openai-compatible API]
    RAG -.optional.-> CHATLLM[(Chat LLM\nOpenAI-compatible API)]

    ADMINAPI --> RUNNER[IndexJobRunner]
    RUNNER --> JOBS[src/indexing/jobs.ts]
    JOBS --> BUILD[src/indexing/buildPhysicalCollection.ts]
    BUILD --> EMB
    BUILD --> CHROMA
    BUILD --> REG

    SRV[src/server.ts bootstrap] --> REG
    SRV --> RUNNER
    SRV --> CLEAN[Startup stale-job recovery\n+ due cleanup]
    CLEAN --> REG
    CLEAN --> CHROMA
```

This diagram has two main lines:

- The runtime query/retrieve handling line
- The registry-backed admin/indexing line

### 4.1 Multi-collection control plane

The real multi-collection behavior in this repo is built on these control-plane rules:

1. The source of truth for logical collections is the SQLite registry. The `collections`, `index_jobs` and `physical_collections` tables keep the user-facing logical identity, the job state and the physical collection lifecycle separate.
2. The public `collectionId` is tenant-scoped and stable. The request context is built from the `x-tenant-id`, `x-user-id` and `x-request-id` headers; for requests that carry an access key (`Authorization: Bearer rsk_...`) the key decides the tenant and these headers are ignored (`src/http/ragAccess.ts`); the physical collection name inside the vector database is separate from this public identity.
3. Every rebuild creates a new versioned physical collection in the vector database. `targetPhysicalCollection` and `targetVersion` are kept in the registry job record.
4. The job lifecycle is tracked explicitly with the states `queued -> running -> succeeded|failed|cancelled`. The source of truth for jobs is the SQLite registry; the in-process runner only manages the lifecycle of the background promise.
5. After a successful build, the active pointer is switched atomically to the new physical collection inside a transaction. So if there is an old active version, query/retrieve is not interrupted during the rebuild.
6. The previous active physical collection is not deleted at once. It is moved to the `delete_pending` state in the registry, `delete_after = now + retiredIndexRetentionMinutes` is set (Settings > Housekeeping; default 60 min, minimum 5) and it is deleted in the due cleanup step. `cleanup_failed` records can be retried later. If the storage delete returns "not found", cleanup counts it as idempotent success and the record is marked `deleted`; a target physical record that failed during the build stays `failed_build` and does not enter retention cleanup.
7. `GET /ready` is registry-aware, but it is not collection-aware. It checks the registry, the vector store and the optional chat LLM; there is no default embedding, and the embedding of each collection is checked on its own `/ready` route. It does not fail just because there is no default collection.
8. `GET /v1/rag/collections/:collectionId/ready` returns the `activeJob`, `activeVersion`, `vectorStoreReadable`, `vectorStoreChunkCount` and capability fields of the chosen logical collection.
9. Access control separates `403` from `404`. If the collection exists globally but the request's tenant cannot see it, the response is `403 COLLECTION_FORBIDDEN`; if it does not exist at all, it is `404 COLLECTION_NOT_FOUND`.
10. In the HTTP layer the request rate limiter runs as central middleware; the limit key is made of `tenantId`, `userId`, `collectionId` and the operation (`query`, `retrieve`, `reindex`); for requests with an access key there is a single bucket per key (every `/v1/rag` request counts, including listing and reads, with the key's own limit). The access layer (key and CORS) runs before the request log, the body parser and the rate limiter. On the model side, backpressure is in two places: searches wait in the embedding scheduler's queue (there is no separate limit; requests that wait together are merged 16 at a time), and answer generation runs as many requests at once as each chat service's `maxParallelRequests` value, the rest wait in RAGStation's queue and the waiting tenants advance in turn. A request that waits longer than the queue wait time (`queueTimeoutMs`, default 30 s) gets `503 MODEL_BACKPRESSURE` and `Retry-After`. The server-wide settings (queue wait time, index jobs at once, requests per minute, step timeout) are changed in the admin panel under **Settings** > Load and apply at once; the CPU thread count of the built-in model is a machine setting (`.env`, `RAG_EMBEDDING_BUILTIN_THREADS`). `maxParallelRequests` per service is changed through the API and the panel. Because the LLM runs outside RAGStation, the speed and parallelism of answer generation depend on the LLM server; this limit is stated clearly in the API (`server-info` → `generation.note`), in the docs and in the panel.
11. The active read path always uses the embedding provider/model pair with which the active physical collection was built (`activeEmbeddingProvider` + `activeEmbeddingModel`); it never falls back to another embedding. The default embedding of a new collection is the built-in model, and it never changes existing collections. Even if an admin changes the `embeddingProvider` or `embeddingModel` (desired) value, this value does not affect the current read model until a new reindex job completes successfully and the active pointer swap is done; the swap records the `targetEmbeddingProvider` / `targetEmbeddingModel` pair that the job really built as the active pair. This removes the risk of a model mismatch (dimension mismatch and the like) and gives zero-downtime reads. If a reindex fails, the old active snapshot is kept.
12. Concurrency model: there is one scheduler for each embedding model/service ([src/embeddings/scheduler.ts](../src/embeddings/scheduler.ts)). Queries go first and the ones that wait together are merged into a single call; the document batches of indexing jobs go round-robin between jobs; there is a 1 s guard so that indexing does not starve under a constant query load; aborted requests are dropped from the queue. At most the "Index jobs at once" setting (`maxConcurrentIndexJobs`, default 2) indexing jobs run, the others wait in line with `queuePosition` and are not lost on a restart. File reading and chunking run in a separate worker thread and the built-in model runs in another worker thread; the HTTP thread is not blocked. Ahead of the scheduler each embeddings instance keeps a small cache of the vectors of the questions asked before it ([src/embeddings/queryCache.ts](../src/embeddings/queryCache.ts)), so a repeated question costs no model call and no queue; the limits and what it does and does not keep are in [concurrency.md](concurrency.md). Every retrieve/query returns `timings` and reports its stages live with `Accept: text/event-stream`; `GET /v1/admin/runtime` shows the load of the system. Details and measurements: [docs/concurrency.md](concurrency.md).

## 5. Core components

### 5.1 API layer

Theoretical role:

- Accepts requests from the outside world.
- Validates the request.
- Is the entry point that calls the RAG orchestration.
- Returns the result as JSON.

Implementation in the repo:

- The API composition is set up in [src/app.ts](../src/app.ts).
- [src/server.ts](../src/server.ts) only does the bootstrap: the SQLite registry, the job runner, stale job recovery, due cleanup and the `listen` call.
- The HTTP surface is split between [src/http/adminRouter.ts](../src/http/adminRouter.ts) and [src/http/ragRouter.ts](../src/http/ragRouter.ts).
- Request bodies are validated with Zod 4.
- After a successful validation, collection resolution, registry access and the RAG helpers are called.

The job of this file in the backend architecture is kept within this boundary:

- HTTP parsing
- validation
- error mapping
- returning the response

This design is right, because retrieval and prompt orchestration are not embedded in the API layer.

#### 5.1.1 Current endpoint surface

The HTTP surface of the repo consists of these main endpoints:

- `GET /`
- `GET /health`
- `GET /ready`
- `GET /openapi.yaml` (this API's own description, read from `docs/openapi.yaml` next to the code)
- `POST /v1/admin/collections`
- `PATCH /v1/admin/collections/:collectionId`
- `POST /v1/admin/collections/:collectionId/reindex`
- `GET /v1/admin/jobs/:jobId`
- `GET /v1/rag/collections`
- `GET /v1/rag/collections/:collectionId`
- `GET /v1/rag/collections/:collectionId/ready`
- `POST /v1/rag/collections/:collectionId/retrieve`
- `POST /v1/rag/collections/:collectionId/query`
- `POST /v1/rag/mcp` (the MCP server, see [MCP server](#mcp-server))

This surface gathers the query/retrieve flow, collection discovery, the admin lifecycle and operational health information inside the same backend boundary. The CLI flow (`npm run index`, `npm run admin:reset-password`) exists for operator convenience; first-run setup is not done with an onboarding CLI but in the panel; the CLI follows the same registry rules as the HTTP admin surface.

#### 5.1.2 Admin auth, RBAC and signed action token

The admin surface in this repo is hardened with a sign-in layer that is always on:

1. Admin sign-in is always on (there is no mode that turns auth off): `/admin` and `/v1/admin/**` are protected with a session cookie. There is one server for one organisation; the admin is the owner of the server.
2. The session cookie is set as `HttpOnly`, `SameSite=Lax`, path `/` and `Secure` in production.
3. Users are in the `admin_users` table in the registry (the username is lower case `[a-z0-9._-]`, 1-64 characters; the password is 12-256 characters); no plaintext password is kept, a scrypt hash (async) is required. While there is no user, the server writes a one-time **setup code** to the console (about 100 bits: 20 characters from an alphabet of 31 characters) (`docker compose logs backend`); `GET/POST /v1/admin/setup` creates the first admin in one step with this code (a wrong code is `403 SETUP_CODE_INVALID`, if a user already exists it is `409 SETUP_DONE`, one attempt per second). Users are managed with `/v1/admin/users` (`manageUsers`, admin only); everyone changes their own password with `PUT /v1/admin/account/password`; the last admin can be neither demoted nor removed (`409 LAST_ADMIN`). For a lost password, `npm run admin:reset-password -- <user>` prints a new random password. Sessions are checked against the user on every request (a removed user or a changed password drops the session at once; a role change applies at once); the session secret is generated randomly for each process (a restart signs everyone out). After 10 failed sign-ins for the same client + username, `429 RATE_LIMIT_EXCEEDED` is returned for 15 minutes; an unknown username takes as long as a wrong password.
4. The `viewer`, `operator` and `admin` roles are mapped by the admin route capability matrix (`manageUsers` and `manageSettings` belong only to admin).
5. Mutating admin routes require a short-lived, single-use `x-admin-action-token` bound to route/method/tenant.
6. Public `/v1/rag` is protected not by admin auth but by **collection access keys**. A key (`rsk_...`, `Authorization: Bearer`) is read-only for a single collection, decides the tenant (the tenant in the header is ignored), and carries the list of allowed sites (`allowedOrigins`) and its own per-minute request limit; it stops at once when it is deleted. Because it appears on a web page it is a "publishable" key: it is stored in plain text in the registry and shown to the admin, and the protection comes from its scope. The single access layer in front of `/v1/rag` (`src/http/ragAccess.ts`) handles CORS and the key before the log, the body parser and the rate limit: pages of other sites pass only with a key that allows that site. When the setting `requireAccessKey` (Settings > Apps & websites; **on by default**) is on, a request without a key is accepted only with an admin session; the panel's Try it tab works this way. If an admin turns the setting off, requests without a key work with the `x-tenant-id` header and the panel shows this with an `ACCESS_KEY_NOT_REQUIRED` warning. The keys and the ready-made code samples that use them (chat widget, JavaScript, curl, PowerShell, Python, and the setup of an AI assistant for the [MCP server](#mcp-server)) are in the admin API (`/v1/admin/collections/:id/access-keys`, `/v1/admin/collections/:id/snippets`); the code is generated in the backend and the panel only shows it.

#### `GET /v1/rag/collections`

Purpose:

- To list the logical collection records that the user can see within their tenant.
- To give fast collection discovery without running an expensive vector store / embedding probe.

Output:

- `collections[]`
- For each item `id`, `displayName`, `description`, `status`, `indexedFileCount`, `chunkCount`, `activeVersion`, `updatedAt`, `indexState` ([src/http/ragRouter.ts](../src/http/ragRouter.ts), `mapToPublicCollectionDTO`)
- For each item `readyUrl`, `queryUrl`, `retrieveUrl`
- If there is no active index yet, `activeVersion` and `chunkCount` are `null` (so is `indexedFileCount`); the fields are not dropped from the response shape.

This endpoint does not return `capabilities.query` or `capabilities.retrieve`. The list is only a registry-level discovery contract; the real query/retrieve availability must be read from the `capabilities` field of the `GET /v1/rag/collections/:collectionId/ready` response.

#### `GET /`

Purpose:

- To show simply that the service is up
- To show the consumer the main endpoints in one place

Input:

- No request body
- No query parameter

Output:

- `name`
- `version`
- `status`
- `message`
- `endpoints`

Typical use:

- A quick check by a person
- Backend bootstrap information
- Giving the consumer developer a self-documenting entry point
- Giving basic endpoint discovery without exposing internal config details

#### `GET /health`

Purpose:

- To do a liveness check
- To show that the process is up without running a dependency probe

Input:

- No request body
- No query parameter

Output:

- `status`
- `alive`
- `version`
- `port`
- `uptimeSec`
- `timestamp`

Behavior:

- This endpoint does not check the vector store, the embedding provider or the collection state.
- The aim is only to show whether the backend process responds.

This distinction matters, because liveness and readiness are not the same problem.

#### `GET /ready`

Purpose:

- To explain what the system is really ready for
- To report separately the readiness for retrieve, for running a RAG query and for starting indexing
- To return operational blockers, warnings and recommended actions

Input:

- No request body
- Optional query parameters:
  - `details=true`
  - `strict=true`

Output:

- The default call returns a short readiness summary:
  - `status`
  - `ready`
  - `systemReadyFor`
  - `overallSummary`
  - `retrieveReady`
  - `queryEnabled`
  - `queryReady`
  - `indexReady`
  - `retrieveSummary`
  - `querySummary`
  - `indexSummary`
  - `blockerCodes`
  - `warningCodes`
  - `recommendedActions`
  - `blockers` / `warnings` (each reduced to `code`, `message`, `recommendedAction`)
  - `dependencies.registry.ok`
  - `dependencies.vectorStore.ok` / `dependencies.vectorStore.type` (the kind of database in use, from the adapter); `dependencies.previousVectorStore` while a store switch is under way
  - `dependencies.chat.ok` / `dependencies.chat.configured`
  - `config.chatModel` (`null` if there is no chat LLM), `config.chatServiceId`, `config.chatSource` (`tenant` or `none`), `config.port`, `config.vectorStoreUrl`
  - `diagnostics`
  - `operations`, `operationalAlerts`
- When `details=true` is given, the detailed payload is sent instead. It has no `config` and no `diagnostics` (the `config` values are at the top level: `port`, `chatModel`, `chatServiceId`, `chatSource`, `vectorStoreUrl`), its `blockers` and `warnings` are complete, and it adds:
  - `checks`
  - `capabilities.retrieve`, `capabilities.query` (with an `enabled` field), `capabilities.index`
  - `vectorStoreLatencyMs`
  - `dependencies` in full (`dependencies.vectorStore.url`, `dependencies.previousVectorStore`, `dependencies.chat`: `configured`, `baseUrl`, `model`, `reachable`, `authOk`, `modelListed`, `ok`, `latencyMs`, `httpStatus?`, `availableModels?`, `error?`; the API key is never returned)

What it mainly checks:

- Whether the vector store is reachable
- (The embedding is not checked in `/ready`; the per-collection check is below.) Whether the embedding of a collection is usable: for `builtin`, whether the model is in the catalog and downloaded to the cache; for `openai-compatible`, whether the collection's embedding service exists, whether the service is reachable, whether the API key is accepted and whether the model is in the list
- Whether the chat LLM is configured; if it is, whether it is reachable, whether the API key is accepted and whether the model is in the list

The chat LLM check is a free `GET {baseUrl}/models` request cached for 30 seconds (to the chat service the tenant chose); `/ready` never runs generation. The check codes affect only the `query` capability: `CHAT_NOT_CONFIGURED` (skip, not blocking), `CHAT_PROVIDER_UNREACHABLE`, `CHAT_PROVIDER_AUTH_FAILED`, `CHAT_MODEL_MISSING` (fail, blocks only query), `CHAT_MODEL_UNVERIFIED` (warn: the provider does not offer a model list), `CHAT_MODEL_AVAILABLE` (pass). The vector store and registry checks affect the `retrieve`, `query` and `index` capabilities together.

The embedding check is cheap and never runs an embedding or downloads a model: for `builtin`, a catalog + cache check (the `RAG_EMBEDDING_CACHE_DIR` folder); for an embedding service, a free `GET {baseUrl}/models` request cached for 30 seconds. Each collection is checked with its own active provider/model pair in `GET /v1/rag/collections/:collectionId/ready`. Check codes: `EMBEDDING_MODEL_READY` (pass), `EMBEDDING_MODEL_NOT_DOWNLOADED` (warn, not blocking: the built-in model is downloaded once at the first indexing), `EMBEDDING_MODEL_UNVERIFIED` (warn: the service does not offer a model list), `EMBEDDING_MODEL_UNSUPPORTED`, `EMBEDDING_PROVIDER_NOT_CONFIGURED`, `EMBEDDING_PROVIDER_UNREACHABLE`, `EMBEDDING_PROVIDER_AUTH_FAILED`, `EMBEDDING_MODEL_MISSING` (fail). The old `OLLAMA_*`, `EMBED_MODEL_*` and `EMBED_SMOKE_*` codes have been removed.

Readiness semantics:

- `ready = retrieveReady && indexReady && (!queryEnabled || queryReady)`. A setup without a chat LLM (retrieve-only) can also be `ready: true`.
- `queryReady` is always `false` if no chat LLM is configured; `querySummary` explains in this case why `/query` is off.
- `systemReadyFor` values: `query-and-index`, `retrieve-and-index`, `query`, `retrieve`, `index`, `neither`. Example: if the registry and the vector store are ready but the tenant's chat LLM is not chosen (a retrieve-only setup), the value is `retrieve-and-index`; if the vector store is unreachable, it is `neither`.

HTTP status semantics:

- The default `/ready` call always returns `200` and reports the real state in the `ready`, `retrieveReady`, `queryReady`, `indexReady` fields of the JSON.
- When the public API is set to need an access key (the `requireAccessKey` setting, on by default; admin panel → Settings → Apps & websites), a call without an admin session gets a body of only `status`, `ready` and a `message` pointing at the panel ([src/app.ts](../src/app.ts), the `/ready` handler): the tenant part of the report (the chat model, the service ids, the addresses) is not answered to an anonymous caller. It is still `200`, and `strict=true` still turns a not-ready state into `503`.
- When `strict=true` is given and the system is not ready, it returns `503`.

Note: The old architecture checked a default collection. After multi-collection, this general `/ready` route measures *independently of any collection* only the system dependencies (the vector store, the registry, the chat LLM). For the health of a specific collection, `GET /v1/rag/collections/:collectionId/ready` is used.

#### `GET /v1/rag/collections/:collectionId/ready`

Purpose:

- To report the reachability and the index state of the chosen collection.

Output:

- `id`
- `activeJob`
- `activeVersion`
- `vectorStoreReadable`
- `vectorStoreChunkCount`
- `modelAvailability.embeddingProvider` / `modelAvailability.embeddingModel` (the pair with which the active index was built; reads use this)
- `modelAvailability.embeddingModelAvailable`
- `modelAvailability.embeddingServiceId` (an `openai-compatible` collection: the service the active index was built with)
- `modelAvailability.desiredEmbeddingProvider` / `modelAvailability.desiredEmbeddingModel` (only if the saved pair differs from the active pair; takes effect after a reindex), `modelAvailability.desiredEmbeddingServiceId`
- `modelAvailability.chatModel` / `chatServiceId` (the tenant's chat LLM: the tenant's choice; `null` if there is no choice)
- `modelAvailability.chatModelAvailable` (the result of the chat provider check)
- `status`
- `hasActivePhysicalCollection`
- `capabilities.query`
- `capabilities.retrieve`
- `capabilities.reindex`
- `blockers`, `warnings`, `recommendedActions` (the check codes this section names below, each an issue of `code`, `message`, `recommendedAction?`)

A request with an access key gets only `id`, `status`, `activeVersion` and `capabilities` ([src/http/ragRouter.ts](../src/http/ragRouter.ts)).

Before a query, this endpoint tells the user whether the collection is indexed or is in the "indexing" status. If the active physical collection is readable, `capabilities.query=true` and `capabilities.retrieve=true` can stay even when the collection status is `indexing`; so during a rebuild, queries keep being served from the old active version. But if the active embedding provider/model pair that the collection uses for reading is not usable (the built-in model is not in the catalog, the `openai-compatible` service is not configured/unreachable/the key is rejected, or the model is not in the list), this shows in the `modelAvailability` field, the matching `EMBEDDING_*` code goes into `blockers`, and the `query`/`retrieve` capability flags drop. `EMBEDDING_MODEL_NOT_DOWNLOADED` and `EMBEDDING_MODEL_UNVERIFIED` show only in `warnings` and do not drop the capabilities. The chat model does not belong to the collection; the tenant's optional chat LLM affects only `capabilities.query` (`capabilities.query = retrieve && chat configured && provider ok`). `CHAT_NOT_CONFIGURED` and `CHAT_MODEL_UNVERIFIED` show in `warnings`, and `CHAT_PROVIDER_UNREACHABLE` / `CHAT_PROVIDER_AUTH_FAILED` / `CHAT_MODEL_MISSING` show in `blockers`; these do not affect retrieve.

#### `POST /v1/rag/collections/:collectionId/query`

Purpose:

- To take the user's question over the chosen logical collection and run the retrieval + generation flow
- To return the result as JSON in the form answer + sources

This endpoint is optional: if the tenant has not chosen a chat LLM (the default), after the body validation and the collection resolution it returns `503 CHAT_NOT_CONFIGURED` (so another tenant's collection always gets 403/404) (there is no `Retry-After` header; this is a configuration state, not a temporary load). In this case the client should use `/retrieve`.

Input:

- JSON request body (limit 1MB; 413 Payload Too Large if exceeded)
- Required field: `question: string`

Example input:

```json
{
    "question": "Turizm amaçlı kiralama izin belgesi alınmış konutun kiraya verilmesi nasıl vergilendirilir?"
}
```

Successful output:

- `answer: string`
- `distanceScoreThreshold: number`
- `thresholdLeftOut: number` (passages the distance threshold removed; 0 = none)
- `nearestLeftOutDistance?: number` (only when `thresholdLeftOut` > 0)
- `sources: Array<{ documentId?, sourcePath?, sourceType?, chunkIndex?, distanceScore?, content }>`
- `mmr?` (only when the collection has MMR diversity on), `rerank?` (only when it has a reranker), `keyword?` (only when it has hybrid search), `neighbours?` (only when it has neighbouring passages on), `context?` (only when neighbouring passages were applied: exactly the passages the chat model read) — all from `RetrievalResult`, [src/rag.ts](../src/rag.ts)
- `files: string[]` (only when the request named documents to search), `embeddingServiceId` (only for an `openai-compatible` collection)
- `collectionId: string`
- `collectionDisplayName: string`
- `activeVersion: string`
- `embeddingProvider: "builtin" | "openai-compatible"` (the collection's active embedding provider)
- `embeddingModel: string`
- `chatModel: string`, `chatServiceId: string` (the chat LLM model and service that produced the answer)

Every query response carries the `timings` field (`queueMs`, `embeddingMs`, `searchMs`, `generationQueueMs`, `generationMs`, `totalMs`; plus `keywordSearchMs` when the collection has hybrid search, `mmrMs` when it has MMR diversity on, `rerankMs` when it has a reranker and `neighboursMs` when it has neighbouring passages on).

Example error cases:

- `400`: if the body is invalid or `question` is empty
- `413`: if the JSON body sent is too large
- `404`: if the collection (or the related active version) is not found (`COLLECTION_NOT_FOUND` / `COLLECTION_NOT_READY`)
- `503`: if the collection is being indexed for the first time (`COLLECTION_INDEXING`)
- `422`: if no chunk is left under the retrieval threshold (`NO_RELEVANT_CONTEXT`) or if the retrieved chunks are not enough to produce an answer (`ANSWER_NOT_IN_RETRIEVED_CONTEXT`)
- `502`: if the model returns an empty answer (`EMPTY_MODEL_RESPONSE`)
- `429`: if the request rate limiter exceeds the limit for the tenant/user/collection/operation key (`RATE_LIMIT_EXCEEDED`)
- `503`: if the concurrent request limit is exceeded, the wait time in the generation queue runs out, the step timeout (`stepTimeoutMs`) is exceeded or the model service drops the connection (`MODEL_BACKPRESSURE`; `details.cause` gives the reason)
- `499`: if the client closes the connection (`CLIENT_CLOSED_REQUEST`; the response reaches nobody, it is only written to the log and the audit log)
- `503`: if the chat LLM is not configured (`CHAT_NOT_CONFIGURED`) or the chat API cannot be reached (`CHAT_PROVIDER_UNREACHABLE`)
- `502`: if the chat API returns an HTTP error (`CHAT_PROVIDER_ERROR`; e.g. an invalid key 401, an unknown model 404, 429, 5xx). `details` has `upstreamStatus`, `providerMessage` (API key redacted), `chatModel`, `embeddingModel`
- `503`: if the collection uses `openai-compatible` embedding but the embedding service no longer exists (`EMBEDDING_PROVIDER_NOT_CONFIGURED`), the embedding service cannot be reached, or the built-in model cannot be downloaded/loaded (`EMBEDDING_PROVIDER_UNREACHABLE`)
- `502`: if the embedding service returns an HTTP error (`EMBEDDING_PROVIDER_ERROR`; `details` has `upstreamStatus`, `providerMessage` (API key redacted), `embeddingProvider`, `embeddingModel`)
- `409`: if the dimension of the question vector does not match the collection's index (`EMBEDDING_DIMENSION_MISMATCH`; `details.expectedDimensions`, `details.gotDimensions`; the fix is a reindex)
- `500`: if some other unexpected backend error happens

Important note:

- Before leaving collection readability to LangChain, the backend confirms it by asking the vector store itself in the `resolveReadableCollection` layer (the vector store adapter's `assertReadable`). This removes the risk of accidentally creating an empty collection (zero-downtime).

This endpoint is the main product endpoint of the repo. It is the most critical API surface for the goal of a Vanilla RAG backend.

#### `POST /v1/rag/collections/:collectionId/retrieve`

Purpose:

- To return only the retrieval result for the user's question, without running generation
- To make the retrieval layer separately visible for debug, evaluation and observability

Input:

- JSON request body
- Required field: `question: string`
- Optional field: `k: number`

Example input:

```json
{
    "question": "Turizm amaçlı kiralama izin belgesi alınmış konutun kiraya verilmesi nasıl vergilendirilir?",
    "k": 5
}
```

Successful output:

- `question: string`
- `k: number`
- `distanceScoreThreshold: number`
- `thresholdLeftOut: number` (passages the distance threshold removed; 0 = none)
- `nearestLeftOutDistance?: number` (only when `thresholdLeftOut` > 0)
- `sourceCount: number`
- `sources: Array<{ documentId?, sourcePath?, sourceType?, chunkIndex?, distanceScore?, content }>`
- `mmr?` (only when the collection has MMR diversity on), `rerank?` (only when it has a reranker), `keyword?` (only when it has hybrid search), `neighbours?` (only when it has neighbouring passages on), `context?` (only when neighbouring passages were applied)
- `timings` (see below)
- `files: string[]` (only when the request named documents to search), `embeddingServiceId` (only for an `openai-compatible` collection)
- `collectionId: string`
- `collectionDisplayName: string`
- `activeVersion: string`
- `embeddingProvider: "builtin" | "openai-compatible"`
- `embeddingModel: string` (together with the provider: the pair with which the collection's active index was built; not the configured default)

Every retrieve response carries the `timings` field (`queueMs`, `embeddingMs`, `searchMs`, `totalMs`; plus `keywordSearchMs` when the collection has hybrid search, `mmrMs` when it has MMR diversity on, `rerankMs` when it has a reranker and `neighboursMs` when it has neighbouring passages on).

Example error cases:

- `400`: if the body is invalid, `question` is empty or `k` is invalid
- `404`: if the collection is not active
- `429`: if the request rate limiter exceeds the limit for the tenant/user/collection/operation key (`RATE_LIMIT_EXCEEDED`)
- `503`: if resources are exhausted because of the concurrent limit (`MODEL_BACKPRESSURE`)
- `422`: if no chunk is left under `retrievalDistanceThreshold` (`NO_RELEVANT_CONTEXT`)
- `503` / `502` / `409`: the same embedding errors as query (`EMBEDDING_PROVIDER_NOT_CONFIGURED`, `EMBEDDING_PROVIDER_UNREACHABLE`, `EMBEDDING_PROVIDER_ERROR`, `EMBEDDING_DIMENSION_MISMATCH`)

This endpoint is not a required part of the product flow; its main job is to make it easy to observe retrieval quality independently of generation.

#### MCP server

`POST /v1/rag/mcp` lets AI assistants (Claude Code, Cursor, VS Code, ...) list the collections a key can read, search one of them, read the passages around one it found, read a part of one document in file order, and list that collection's documents — five tools (`ragstation_list_collections`, `ragstation_search`, `ragstation_read_around`, `ragstation_read_document_part`, `ragstation_list_documents`, in [src/mcp/toolNames.ts](../src/mcp/toolNames.ts)) — over the Model Context Protocol. It is one more route of the public router, behind the same access layer, request log, body parser and rate limiter as `retrieve`; behaviour and fields: [user_api_endpoints.md](./user_api_endpoints.md#mcp-server-post-v1ragmcp). Why it is built this way:

- **The official SDK, in one file.** [src/mcp/server.ts](../src/mcp/server.ts) is the only file that imports `@modelcontextprotocol/server` (the protocol: both the 2026-07-28 revision and the earlier ones that open with `initialize`, the JSON-RPC errors, the tool schemas). [src/mcp/toolResults.ts](../src/mcp/toolResults.ts) shapes results and errors for a model and has no SDK import, so it is tested on its own; [src/mcp/toolNames.ts](../src/mcp/toolNames.ts) holds the tool names alone, so the server registers them and the setup samples in [collectionSnippets.ts](../src/snippets/collectionSnippets.ts) name them from one place; the five tools' input schemas are one exported function of `server.ts` (`mcpToolInputSchemas`), which the `registerTool` calls and the test that compares the connection details' tool lines both read, so an argument added to a tool and left out of the sample fails a test. LangChain has no MCP server class, so the LangChain-first rule does not apply; the search itself is the one of `retrieve` (`searchCollection`, over `retrieveSources`).
- **Our own Express bridge, not `@modelcontextprotocol/node`.** That package would add Hono and its Node server to turn Express requests into web `Request`s; the bridge in `server.ts` does it in a few lines: the body `express.json` already parsed, the headers without `Authorization` and `Cookie` (the access layer used the key; the SDK sees the caller only through the request context it is handed), and an abort signal that fires when the client goes away.
- **Stateless.** One MCP server object per HTTP request (well under a millisecond), no sessions, nothing kept between requests: it works behind any proxy and with several clients at once, and the per-key texts (instructions naming the collection) are never shared between keys.
- **Access keys only.** The tools search the key's collection, so a request without a key (an admin session, or a header-only request while keys are not required) has nothing to search: the access layer ([src/http/ragAccess.ts](../src/http/ragAccess.ts)), the one place that admits callers, refuses it with `401 ACCESS_KEY_REQUIRED` and an `access_denied` row, before the body is read; the endpoint only fails closed behind it. The search tool takes no collection id: a key reaches one collection, and a model asked to choose would invent ids. No OAuth: no `WWW-Authenticate` header, so clients do not start a sign-in.
- **What reaches an outside model is an allow-list.** Every field of a result is copied by name, so a field added to the retrieval result later does not reach the model by itself; the service fields `retrieve` hides from keys never do. Error texts are fixed sentences per code — and per tool for the codes the tools share, worded for the tool that returned it, and for the codes only one tool can give (a server folder the machine cannot serve is the documents tool's alone), because the API's messages may name the embedding service, its address, a model or a server path; the audit log keeps the real message under the request id.
- **Bounded per request.** One JSON-RPC message per request (batches are refused), so the key's rate limit, which counts HTTP requests, also bounds searches; at most 20,000 characters of passage text per result; the question and `k` follow the rules of `retrieve`. Answers are Server-Sent Events with keep-alive comments, so a client waits for a slow search instead of giving up.
- **A read-around tool, named by the passage's own text.** `ragstation_read_around` returns the passages before and after one a search found, in the same file, for when an answer continues across a chunk boundary. The passage is named by the `passageId` the search gives each located passage — a fingerprint of the passage's text, not a chunk index — so the tool is stateless and self-verifying: a re-index, an id from another collection, or an id never issued all fail the same way with `PASSAGE_NOT_FOUND`, and a key cannot read another collection, index or file, nor a chunk that was not found. The file comes from the stored chunks, never from the call. Bounded per request like the search (at most 10 chunks a side, the same 20,000-character text budget, nearest first, never cut), and it writes one audit row per call. The id is the caller's input, and the read builds one chunk index per chunk of the range it names, so the range is bounded before any read at the widest block a search can merge (`MAX_PASSAGE_RANGE_CHUNKS`): found passages are cut to `k` before any neighbour is merged, a found passage brings its `neighbourWindow` chunks in on each side, and two found passages land in one block while the gap between them is at most twice that window plus one — so the widest block is all `k` of them at that gap, `k` × (2 × `neighbourWindow` + 1), 350 chunks at the largest of each. Wider is refused with the same `PASSAGE_NOT_FOUND` as an id that never was, and the index is never read for it — a forged id cannot make the server build a list of millions of indexes, and it learns nothing from the refusal that an unknown id does not. The bound is derived from the merge itself and pinned by tests that run it on spaced found chunks, so no real id is refused: a tighter one answers `PASSAGE_NOT_FOUND` to an id the collection's own search issued.
- **A part read that follows the file, not the query.** `ragstation_read_document_part` reads a document, a span of pages or a section in file order. It rests on one property of a build: a file's chunks are one unbroken `chunkIndex` range. No adapter lists a file's chunks, so the tool gets one of them with a vector search limited to the file (the search only says where the file is) and finds the file's first chunk, and the first chunk of a page window, by bisection over `chunksByIndexes` (a few small reads in a document of any length); a section has no order to bisect, so the file is read on from its start until it appears — at most `MAX_SECTION_SCAN_CHUNKS` (4,000) chunks in one call, which then hands back a continuation to look further, and only the batch in hand is kept in memory. Only the first place under a heading path is read, and the answer says so: looking for a second one would mean reading the whole file. The window is applied to each chunk read, not as a `metadata` filter of the search: a filter tests a chunk's first page only, refuses a one-page range and needs a re-indexed OpenSearch collection. So no adapter needs a new method, and the cost is several database reads per call. A continuation is named like a passage (`passageIdFor`), so the tool stays stateless, and the other-root case is recognised by the search's own rule (`storedUnderAnotherRoot`).
- **A documents tool, not a field of the collection list.** The listing reads the collection's folder — the same reads as the admin files route (`listCollectionFiles` and the registry's per-file OCR knowledge), minus its admin-only fields — so it is its own tool: the collection list stays the cheap registry read it is, and the listing is paged like a search's text is bounded (at most 200 documents a page, sorted by name, an opaque keyset cursor — the page's last place in that order, bounded whatever the name — continuing it, and a folder filter, matched as the search's `files` matches a folder, narrowing it; a document taken out of search stays listed with `includeInSearch: false`, so the model can say why it answers nothing). A file name is data written by whoever uploaded the document: names are folded to one line and bounded before they reach the model, and the instructions frame passages and file names as information, never as instructions. The call writes one audit row per call, naming the tool as every tool call does; the key's rate limit bounds how often it is read, and the file names of a collection are visible to its key holder by decision.
- **Every tool call leaves one row, and where a request came from is read, not stored.** One `writeAuditRow` in `buildServer` ([src/mcp/server.ts](../src/mcp/server.ts)) writes the row of every tool: `details.transport`, `details.tool` and `details.path`, with `operation: "retrieve"` for the three that return document text and `"read"` for the two that list (a listing finds no passages, and `read` is what the rate limiter writes for this endpoint, so one operation filter finds a key's calls and its refusals together). No new column and no `ensureColumn`: the audit log's *channel* — over MCP, from a website, from an app — is derived from what the rows already carry (`details.path` for the endpoint, `details.origin` for the browser), in one rule at [src/observability/auditChannels.ts](../src/observability/auditChannels.ts) that answers a row in JavaScript and the same rows in SQL (`json_extract` over `details_json`), so the filter runs without reading every row and nothing is migrated. Rows older versions wrote still read as MCP calls of the tool they name.
- **No answer tool.** The assistant is itself a language model with the conversation; a server-written answer would hide the passages, spend the tenant's chat service and fail where none is configured.

#### Admin API endpoints (management)

By the Multi-Collection concept, the API routes below are used for collection management:

- `POST /v1/admin/collections`: Passes Zod validation and creates the metadata of a new logical collection (it does not index yet). The body has the optional fields `embeddingProvider` (`builtin` | `openai-compatible`) and `embeddingModel`; if they are not given, the built-in model is used. `openai-compatible` asks for an explicit model (`422 UNAVAILABLE_MODEL`) and needs an embedding service: if `embeddingServiceId` is not given, the tenant's only service is chosen (`400` if there are several, `422 EMBEDDING_PROVIDER_NOT_CONFIGURED` if there is none).
- `PATCH /v1/admin/collections/:collectionId`: Updates the configuration of an existing collection (embedding provider/model, metrics, etc.). `embeddingProvider` and `embeddingModel` are fields tied to reindex: a change produces `reindex_required` in the index snapshot (`embeddingProvider` is now part of the snapshot). Collections have no chat model; if `chatModel` is sent in the body, `400 INVALID_REQUEST_BODY` is returned.
- The create and reindex preflight checks only the embedding and never downloads a model or runs an embedding: for `builtin` only a catalog check is done (a model not yet downloaded is not a problem, it is downloaded at the start of indexing); for `openai-compatible`, the existence of the service is checked (if no service is given, the tenant's only service is chosen) and a free `GET {baseUrl}/models` request is made. Error codes: `422 UNAVAILABLE_MODEL` (no model, a model outside the built-in catalog or a model the service does not offer; `details.availableModels`), `422 EMBEDDING_PROVIDER_NOT_CONFIGURED`, `503 EMBEDDING_PROVIDER_UNREACHABLE` (`details.embeddingBaseUrl`). The old `OLLAMA_UNREACHABLE` code has been removed.
- `GET /v1/admin/config/defaults`: Returns the defaults for the create form (`modelDefaults.embeddingProvider`, `modelDefaults.embeddingModel`; only for new collections) and the new collection settings (`collectionDefaults`); there is no chat block (tenants choose the chat LLM with `/v1/admin/chat-settings`). All server settings go through `GET/PUT /v1/admin/settings` (reading needs only a session, changing needs `manageSettings`); `GET /v1/admin/server-info` returns `generation.note` and `builtinThreads`.
- `GET /v1/admin/models`: Embedding model suggestions per provider: `{ default, providers: { builtin: { models, addedModels, cacheDir } }, embeddingServices: [{ id, name, reachable, authOk, models, error? }], defaultEmbeddingServiceId, chatServices, rerankModels: [{ id, approxDownloadMb, source }] }` ([src/embeddings/index.ts](../src/embeddings/index.ts) `EmbeddingModelCatalog`, plus the `rerankModels` the router adds). `addedModels` are those of the built-in `models` an admin added under Retrieval models, the rest come with RAGStation; `rerankModels` are the rerankers a collection can choose, each marked `catalog` or `added`. The built-in models come from a fixed catalog, and the models of each embedding service come from its own `GET /models` list.
- `POST /v1/admin/collections/:collectionId/reindex`: Triggers the `Index Job` that will run asynchronously in the background for that collection and write data to a new physical table (`rag_tenant_..._version`) without interrupting the old data. The job builds with the collection's saved embedding pair (`targetEmbeddingProvider` / `targetEmbeddingModel`); a successful swap records this pair as `activeEmbeddingProvider` / `activeEmbeddingModel`.
- `GET /v1/admin/jobs/:jobId`: Returns the state of the given job.

### 5.2 RAG orchestrator layer

Theoretical role:

- Takes the user question and combines the retrieval and generation steps.
- Decides which context goes into the prompt.
- Turns the model result into the backend response format.

Implementation in the repo:

- This layer is in [src/rag.ts](../src/rag.ts).
- `answerQuestion(question, { collectionName, retrievalK, runtimeConfig, embeddingProvider, embeddingModel, retrievalDistanceThreshold, context, abortSignal })` is the main generation orchestration function of this architecture. The chat LLM comes with the `chatTarget` parameter: the router resolves it with `resolveChatTarget` (the tenant's choice; if there is no choice, there is no chat target).
- `retrieveSources(question, { collectionName, k, runtimeConfig, embeddingProvider, embeddingModel, retrievalDistanceThreshold, context, abortSignal })` exposes the retrieval layer as a separate helper.
- The embedding client is under [src/embeddings/](../src/embeddings/): `getEmbeddings(runtimeConfig, { provider, model })` returns the project's own `BuiltinEmbeddings` class for `builtin` ([src/embeddings/builtin.ts](../src/embeddings/builtin.ts); transformers.js v4, CPU, the query prefix is `task: search result | query: `, the document prefix is `title: none | text: `) and the project's own `OpenAICompatibleEmbeddings` class for `openai-compatible` ([src/embeddings/openaiCompatibleEmbeddings.ts](../src/embeddings/openaiCompatibleEmbeddings.ts); because LangChain's `OpenAIEmbeddings` cannot take a per-call abort signal); both are on the LangChain `Embeddings` interface. The built-in model catalog is in [src/embeddings/models.ts](../src/embeddings/models.ts). Chat and embedding share the OpenAI-compatible service checks through [src/providers/openaiCompatible.ts](../src/providers/openaiCompatible.ts).

This layer does these things in order:

1. The HTTP layer completes the collection resolution with `resolveReadableCollection`; the RAG flow is not entered before the vector store's readability is verified.
2. `retrieveSources(...)` embeds the question with the collection's active embedding provider/model pair (`embedQuery`) and calls `similaritySearchVectorWithScore` on the vector store bound to the collection. If the vector store reports a vector dimension mismatch, `409 EMBEDDING_DIMENSION_MISMATCH` is produced.
3. The results are sorted in increasing `distanceScore` order and the ones above the collection-specific `retrievalDistanceThreshold` are removed.
4. On the query side, if `maxContextTokens` (Settings > Answers) is set, chunks are chosen so as to fit this budget; if it is not set, all retrieved chunks are sent (`retrievalK x chunkSize` already limits the context).
5. The retrieved chunks are arranged inside the system prompt.
6. The question is given to the model as a `HumanMessage` and the context as a `SystemMessage`; the tenant's optional chat LLM is used for generation (`503 CHAT_NOT_CONFIGURED` if there is no choice) (there is no per-collection chat model).
7. The model answer is validated against the backend contract; if there is no grounded answer, a typed error is produced instead of a string fallback.

Here retrieval and answerability are treated as different problems:

- Retrieval can succeed and an answer still cannot be produced.
- Especially in specific factoid questions such as "at least how many TL", "which date", "how many days", topically close chunks can be found and the evidence can still fall short.
- In this case the backend counts the retrieval as successful and counts the generation result as insufficient by the contract.

This fits the textbook flow of Vanilla RAG.

### 5.3 Retrieval layer

Theoretical role:

- Finds the closest context of the question in the embedding space.
- Provides the external memory layer that is given to the LLM.

Implementation in the repo:

- Retrieval is done over the vector store in [src/rag.ts](../src/rag.ts): whichever database `RAG_VECTOR_STORE` names (Chroma by default).
- The vector store is one `VectorStore` class per database — RAGStation's own `ChromaVectorStore` and `RagstationOpenSearchVectorStore`, and for pgvector, Qdrant and Weaviate a `Ragstation…` subclass of LangChain's package for that database — plus a `VectorStoreAdapter` per database ([src/vectorStores/](../src/vectorStores/)); `createVectorStore({ collectionName, runtimeConfig, embeddingProvider, embeddingModel, embeddingTarget?, vectorStoreAdapter? })` returns it for the collection's embedding, through the adapter's `vectorStore()`. See [Vector store adapter](#vector-store-adapter).
- The retrieval step is a similarity search, optionally merged with a keyword search ([hybrid search](#hybrid-search)), optionally re-picked for diversity (MMR), with an optional rerank of its top passages.
- `/retrieve` and `/query` optionally add the chunks around each passage found, in the same file, as `context` (what the chat model gets in `/query`; the terms are in [Neighbouring passages](./user_api_endpoints.md#terms)); the passages found, their order and scores do not change; each gains `contextChunkStart`/`contextChunkEnd` when it was merged.

#### Vector store adapter

This section is the home of the vector store design; everywhere else that mentions it gives one sentence and links here. Two pieces, in [src/vectorStores/](../src/vectorStores/): a `VectorStore` class per database (writing and searching) and a `VectorStoreAdapter` interface for the rest.

**Why our own `VectorStore` class.** LangChain's `VectorStore` is an abstract base class: it fixes the contract (`addVectors`/`addDocuments` to write, `similaritySearchVectorWithScore` to search) and leaves the database to the subclass, so a class of our own costs one file and keeps every LangChain tool that expects a `VectorStore`. The one that existed for Chroma came from `@langchain/community`, which is sunset ([#44](https://github.com/kmkarakaya/ragstation/issues/44)); the design principles ([CONTRIBUTING.md](../CONTRIBUTING.md#design-principles)) ask for a class of our own extending the base class, with the provider's own SDK confined to that database's single file — `src/vectorStores/chroma.ts` is the only file in `src/` that imports `chromadb`. It writes and reads exactly as the community class did (a chunk's `loc.lines` stored as the flat `locFrom`/`locTo`, `loc` restored on read under the same condition, the same `upsert`/`query` calls), so an index written before the switch is read without a re-index; an integration test writes the same chunk through our class and compares the raw stored metadata and the searched documents with the values the community class produced, written down as fixed expected data (that package is no longer installed, so the two classes cannot be run side by side any more).

OpenSearch is the second database of that kind: LangChain has no maintained first-party OpenSearch vector store (its OpenSearch class is in the same sunset community package), so `RagstationOpenSearchVectorStore` extends `VectorStore` directly and the official `@opensearch-project/opensearch` client is confined to `src/vectorStores/opensearch.ts`. There is no old community index format to preserve there; its index mapping is RAGStation's own (below).

**Why a separate adapter interface.** A `VectorStore` is a search handle, and retrieval needs more than that: creating and dropping physical collections with a chosen distance metric, checking that the active one is readable (and how many chunks it holds), reading chunks by id or by `chunkIndex` (hybrid search, neighbouring passages, incremental re-index), reading stored vectors, deleting one file's chunks, and telling whether the database is alive. Those are not on LangChain's base class and no LangChain package adds them, so they live behind `VectorStoreAdapter` ([src/vectorStores/types.ts](../src/vectorStores/types.ts)) — one implementation per database, injected as one instance per app (the server, the job runner and the HTTP routers all share it). The store class and the adapter are two faces of the same file, so a database's own quirks stay in one place.

**One score scale.** Every adapter returns distances on the scale `canonicalDistance` defines — lower is better, one formula per metric:

| metric | distance |
|---|---|
| `l2` | squared Euclidean Σ(aᵢ − bᵢ)² |
| `cosine` | 1 − cos(a, b) |
| `ip` | 1 − a·b |

The per-collection threshold `retrievalDistanceThreshold` and the API field `distanceScore` are distances on this scale, so they mean the same on every database. A database that returns something else (a similarity, a scaled distance) is converted to this scale **in its own adapter file**; Chroma needs no conversion, its distances already being these (verified against Chroma 1.5.9).

**Store errors are typed, and mapped in one place.** Each adapter converts the errors of **its own database** into the store-independent typed errors of [src/vectorStores/types.ts](../src/vectorStores/types.ts): a collection that does not exist becomes `CollectionNotFoundError`, a vector that does not fit the collection's dimension becomes `EmbeddingDimensionMismatchError` (carrying both numbers), a database that cannot be reached becomes `VectorStoreUnreachableError`, and everything it does not recognise passes through as it is. Reading the vector database's error **message** happens in that database's one adapter file and nowhere else. `src/vectorStores/chroma.ts` is the only file that knows Chroma's error shapes, and every Chroma call in it has its error converted before it leaves the file: the calls that name a collection go through `chromaCall`, which converts with `toStoreError`; `deleteCollection` treats a missing collection as done and converts the rest with `toStoreError` itself, and `heartbeat`, which names no collection, converts only a connection failure (`toConnectionError`). Everything outside checks types (`error instanceof CollectionNotFoundError`, `isVectorStoreUnreachableError`). A message is not a contract, and a plain error that merely says "Collection not found" — which the registry throws for a collection id it does not know — is not a store error, so the conversion leaves it alone. `vectorStoreErrorToRagQueryError` ([src/rag.ts](../src/rag.ts)) is the one function that turns those typed errors into a `RagQueryError`, and it is called from exactly two places, so a new caller of an adapter cannot forget the mapping:

- `assertCollectionReadable` — the readability check: before a request does its work, and outside requests after an index build and in the health check;
- `buildErrorReply` ([src/http/errors.ts](../src/http/errors.ts)) — where every error answer of the central error handler and every stream `error` event is built (a few answers are built elsewhere, none of them from a store error: the 400s of a body that cannot be parsed, the rate limiter's 429, the 404 of an unknown route).

The readability stage answers a missing collection `COLLECTION_NOT_FOUND` and a timed-out or aborted check `COLLECTION_STORAGE_INCONSISTENT` 503. On `/retrieve` and `/query` a client never sees that `COLLECTION_NOT_FOUND`: the check before the request runs in `resolveReadableCollection` ([src/collections/resolveReadableCollection.ts](../src/collections/resolveReadableCollection.ts)), which answers it **503 `COLLECTION_STORAGE_INCONSISTENT`** with `details.collectionId` and `details.physicalCollection`, because the registry names a physical collection the store does not have. The `COLLECTION_NOT_FOUND` itself reaches the callers outside HTTP (the check after an index build, the health check). Seen while the request runs — the registry still names the physical collection active while the store has lost it, to the retired-index cleanup for example — it is **503 `COLLECTION_STORAGE_INCONSISTENT`** with `details.physicalCollection`, which the client can retry: never a silent create of an empty collection with the database's default metric, and never a 500 carrying the database's own message. A collection the *registry* does not know is a third thing, answered 404 before any adapter is called.

The conversion is deliberately narrow. It touches `CollectionNotFoundError`, `VectorStoreUnreachableError` and, in the readability stage only, a timeout or an abort: a dimension mismatch (the typed `EmbeddingDimensionMismatchError`, which the search answers 409 `EMBEDDING_DIMENSION_MISMATCH` itself), a client abort (499) and every other error keep the answer their own caller gives them.

An unreachable store — a client that cannot connect, a server that is not running, an address that does not resolve — is the same in both stages: **503 `MODEL_BACKPRESSURE`**, the code [user_api_endpoints.md](./user_api_endpoints.md#public-error-codes) has always promised for a connection error reaching the store — in a JSON answer and in a stream's `error` event alike, on `/retrieve` and `/query`, before the request does its work or while it runs. It carries **neither `Retry-After` nor `details`**: the documented ones belong to a queue timeout and to a step that was cut off, and a store that is down offers no wait to honour; it is the one `MODEL_BACKPRESSURE` with no `details` at all (a queue timeout carries `details.stage`, a step that was cut off `details.cause`). The message is ours and names the store, never the database's words: the typed error keeps them for the log and for the callers outside HTTP, and no API answer reads them. This changed in [#44](https://github.com/kmkarakaya/ragstation/issues/44) — before it the error went out as it was and the central handler answered `500 INTERNAL_ERROR` with the Chroma client's own message, because the client wraps every connection failure in an error whose text matches nothing (checked against chromadb 3.5.0 against Chroma 1.5.9).

A store that is **slow** is a different error and keeps its own answer: the client sets no deadline of its own, so the caller's timeout stops the call, and the search answers `503 MODEL_BACKPRESSURE` with `details.cause` (`step_timeout` or `provider_timeout`, or 499 when the client closed). Two 503s of one code, told apart by `details.cause`; an unreachable store has no `details` at all.

**A database that is down and one that does not answer are not the same.** A database that is not running refuses the connection at once, and every adapter turns that into `VectorStoreUnreachableError`. A database that is *there* but does not answer — a stopped machine, a firewall that drops packets, a hung container — answers nothing, so a call with no deadline waits for the operating system, which is minutes or never. Callers that have a deadline of their own pass it (`timeoutMs`, `abortSignal`); the ones that have none to pass are covered by the adapter, which applies `readyTimeoutMs` (30 s by default) to `assertReadable`, `deleteCollection`, `heartbeat`, `distancesByIds`, `chunksByIndexes`, `deleteSourceChunks` and the index reader, so a call fails, and the caller's own retry or record takes over. `deleteCollection` is the one that matters most: its callers are the retired-index cleanup and a failed build's clean-up, neither of which can name a deadline, and the cleanup runs inside the maintenance cycle, whose `running` guard ([src/server.ts](../src/server.ts)) means a pass that never returns also stops the failing of stale jobs, the resuming of queued ones and — when it happens during startup — every later tick. `createCollection` is the one call still without a deadline of its own; it always goes to the database the server writes to, so it cannot be the previous one during a switch.

No `/v1/admin` route answers this 503. The document delete maps its own error first (`503 COLLECTION_STORAGE_INCONSISTENT`: nothing was deleted and the request can be retried) and appends the reason it got; the readiness and validate preflights fold every error into a report of their own (`GET /ready` → the `VECTOR_STORE_UNREACHABLE` check, whose `details.error` carries the same words); a failed index job and a failed cleanup of a retired collection keep the reason on the record the admin API returns (`error` on a job, `cleanupError` on a physical collection). Deleting a collection never touches the store: the physical collection is retired by the cleanup. Those are diagnostics and job records rather than a client's answer: there the database's words are what an operator needs, and out of the search's answer they are gone.

Callers that swallow store errors on purpose keep doing so — keyword-only distances of a lost collection leave a hybrid search on vectors alone, a failed neighbouring-passage load leaves the sources unchanged, and both do the same for a store that is not there. Callers outside HTTP keep the typed error: the cleanup tests it with `isCollectionNotFoundError`, `deleteCollection` treats a missing collection as done, index jobs record its message (the database's words, except in the readability check after a build, which goes through `assertCollectionReadable` and so records the API message: for an unreachable store, the 503 text above) and the health checks fold it into `{ ok: false }`.

**Adding another database.** The adapter itself is three steps; the search, hybrid, neighbouring-passage and indexing code needs no change for it. Choosing the database does (the list after the steps):

1. Use LangChain's own package for that database when it has one (a `@langchain/<provider>` vector store); when it does not, write our own class extending `VectorStore` as `ChromaVectorStore` does, and keep the provider SDK in that one file.
2. Write the file that implements `VectorStoreAdapter` for it (`createCollection`, `assertReadable`, `deleteCollection`, `heartbeat`, `distancesByIds`, `chunksByIndexes`, `deleteSourceChunks`, `searchFilter` — the database's own filter of the files and the metadata conditions of a search, which the retrieval code hands to the store's search so a [search within given documents](./user_api_endpoints.md#retrieve-within-given-documents) or one filtered by metadata is limited inside the database and not after it (the normalized conditions come from [src/metadataFilter.ts](../src/metadataFilter.ts), the keys already the stored keys; a database that cannot match them on an old index raises `MetadataFilterNotSupportedError`, which the retrieval answers as the re-index `METADATA_FILTER_NEEDS_REINDEX`, never an unfiltered search) —, `distinctSourcePaths` — every distinct stored `sourcePath` value of the collection, however many chunks it holds (a paged metadata read where the database has no distinct values of its own), which tells an empty `files` search of chunks indexed under another root from an empty search of nothing — `openIndexReader` with the stored texts and vectors, and `vectorStore` for the store class), converting distances to the scale above, and every error of its database that a caller must not see raw — at least its "collection not found" into `CollectionNotFoundError`, a vector of the wrong dimension into `EmbeddingDimensionMismatchError`, and a database that cannot be reached into `VectorStoreUnreachableError` (a timeout is not that: it stays the timeout the caller's deadline raised). Do it at every call, so no raw database error escapes an unwrapped one. The interface names no database: a collection's own database configuration reaches the adapter as `storeConfiguration`, whose shape the adapter reads.
3. Make it pass the conformance suite ([test/helpers/vectorStoreConformance.ts](../test/helpers/vectorStoreConformance.ts)), which runs against the in-memory adapter (`test/vectorStores.memory.test.ts`) and, one test file per supported database, against a live one (`test/integration/vectorStores.chroma.test.ts`, `vectorStores.pgvector.test.ts`, `vectorStores.qdrant.test.ts`, `vectorStores.weaviate.test.ts` and `vectorStores.opensearch.test.ts`; the last four are skipped without their `RAG_TEST_<STORE>_URL`): the lifecycle, the not-found contract on **every** method (what keeps an unwrapped call from slipping past the type checks), the same contract for a store that cannot be reached on every method (the suite takes an optional factory for it; a store that cannot be made unreachable in a test leaves it out), the typed dimension error on a search, a write and a load by id, distances equal to `canonicalDistance` for each metric, the metadata round trip, the reads and the heartbeat. The suite does not cover `storeConfiguration`, timeouts and aborts, or the names of physical collections; test those in the adapter's own tests.

Outside its adapter file, a database touches these places (pgvector, the second database, then Qdrant, Weaviate and OpenSearch, were added through them):

- **One place chooses the database.** `vectorStoreAdapterFor(runtimeConfig)` ([src/vectorStores/index.ts](../src/vectorStores/index.ts)) builds the adapter the machine setting `RAG_VECTOR_STORE` names, one per config object. [src/server.ts](../src/server.ts) builds it once and injects it into the app, the job runner, the start-up maintenance and the maintenance cycle; every other entry point falls back to the same function when it is given none (`createApp`, the admin router, `retrieveSources`, `addNeighbouringPassages`, `createVectorStore`, `resolveReadableCollection`, `buildPhysicalCollection`, the cleanup), and `npm run index` ([src/index.ts](../src/index.ts)) builds its own with `createVectorStoreAdapter` and closes it when it ends. A new database adds a branch there.
- **A switch reads the previous database.** While `RAG_VECTOR_STORE_PREVIOUS` names the database a server switches away from, `previousVectorStoreAdapterFor` builds its adapter too, and the server (and `npm run index`) injects a switching adapter over both (`src/vectorStores/switching.ts`, `withPreviousVectorStore`). It implements `VectorStoreAdapter` itself, so no caller changes: everything that creates goes to the current database (its `type` is the current one's, so every new snapshot names it), and everything that names an existing physical collection goes to the database that holds it. Which names the previous database holds is read once at start from the registry (`physical_collections.vector_store`, recorded for every index version when it is built); the set never grows while the process runs, because nothing is created there. Of the versions recorded before the column, a collection's active index gets its snapshot's database (or `chroma`); any other one (a retired index, a failed build) may come from before an earlier `RAG_VECTOR_STORE` change, so its database is left unknown rather than guessed, and a switch drops it in both databases (a drop of a missing collection is a no-op in every adapter). The incremental re-index uses the same routing: `activeIndexVectorStoreOf` tells `decideIndexMode` where the active index can be read, so an index still in the previous database is copied from (texts, metadata and stored vectors through `openIndexReader`) instead of rebuilt. `GET /ready` checks the previous database with its own `heartbeat` (never blocking) and counts the collections left (`countCollectionsInStore`).
- **Machine settings.** `RAG_VECTOR_STORE` (`chroma`, `pgvector`, `qdrant`, `weaviate` or `opensearch`, default `chroma`), `RAG_VECTOR_STORE_PREVIOUS` (only during a switch) and the address of each database they name (`RAG_CHROMA_URL`, `RAG_PGVECTOR_URL`, `RAG_QDRANT_URL`, `RAG_WEAVIATE_URL` with `RAG_WEAVIATE_GRPC_URL`, `RAG_OPENSEARCH_URL`), in `MACHINE_ENV` in [src/config.ts](../src/config.ts) and documented in [configuration.md](./configuration.md#the-vector-database); never panel settings. `vectorStoreDisplayUrl` gives the address `GET /ready` shows (a connection string without its user, password and query).
- **The data contract an adapter keeps.** Metadata is flat (string, number, boolean or null); a chunk's id is `documentId:chunkIndex`; `chunkIndex` is unique in a physical collection; a file's chunks are found by `metadata.sourcePath`; `loc.lines` is stored as `locFrom`/`locTo` and the index reader returns it in that stored form (the incremental re-index copies it as it is) while a search restores `loc` (only when both are truthy, as Chroma's community class did). The database needs a metadata filter for the reads by `chunkIndex` and `sourcePath`.
- **Physical collection names follow Chroma's rules.** `createPhysicalCollectionName` ([src/collections/ids.ts](../src/collections/ids.ts)) makes names like `rag_<tenant>_<collection>_<version>`, up to 512 characters with `.`, `_` and `-`, and checks them with Chroma's rules (`chroma.ts` imports that check). A database with other rules maps the name in its adapter (pgvector: `pgvectorTableName`; Weaviate: `weaviateCollectionName`; OpenSearch: `openSearchIndexName`; below).
- **The vector dimension is known only at the first write.** `createCollection` gets the name, the metric and `storeConfiguration`, not the dimension; Chroma and the in-memory adapter fix it with the first vectors, pgvector types its column then, Qdrant and OpenSearch recreate their empty collection/index with the right size and Weaviate fixes it itself (below).
- **The registry columns still say Chroma.** `chroma_collection_configuration_json`, `target_chroma_configuration_json` and `chroma_configuration_json` (normalised to `{ hnsw: { space } }` in [src/collections/sqliteRegistry.ts](../src/collections/sqliteRegistry.ts), read back with `distanceMetricOf` in `buildPhysicalCollection.ts`). They are internal: no client reads them and no data migration is needed, so they stay. The setting that fills them is `distanceMetric` (Settings > New collections, [src/settings.ts](../src/settings.ts)); `chromaDistanceMetric` is only the field it lands on in the runtime config, not the name of a setting. Another database reads only the metric from them (`distanceMetric` of `createCollection`).
- **Docker and CI.** `docker-compose.yml` starts Chroma; a second database is an optional compose profile (`pgvector`, `qdrant`, `weaviate`, `opensearch`), so `docker compose up -d` is unchanged. CI's `integration-stores` job has one entry per other database: it runs the whole integration suite with `RAG_VECTOR_STORE` set to it, and that database's live conformance test (`test/integration/vectorStores.<store>.test.ts`, which needs `RAG_TEST_<STORE>_URL` and is skipped without it) with its own unreachable adapter, the real one pointed at a port nothing listens on.

Three decisions for the second database (agreed 2026-12-14, all three in place since pgvector):

1. **A collection's index records its database.** The index snapshot (`INDEX_SNAPSHOT_FIELDS` in [src/collections/indexState.ts](../src/collections/indexState.ts)) has the metric, the chunking, the embedding, the source folder and `vectorStore`, the adapter's `type` of the build (`IndexBuildSettings.vectorStore`). The desired snapshot names the server's database (the registry is created with it), so a server switched to another database (on purpose, from a trial on Chroma to the company's PostgreSQL for example, or by a wrong `.env`) shows every collection as needing a re-index (`changedFields: ["vectorStore"]`) instead of ready. Without more, each search then answers 503 and the incremental re-index rebuilds everything (`fullReason: vector_store_changed`), since the old database is not read; the documents stay on disk, so the re-index rebuilds them in the new database. Since [#69](https://github.com/kmkarakaya/ragstation/issues/69) a server can keep the old database for the switch (`RAG_VECTOR_STORE_PREVIOUS`, read only): the snapshot's `vectorStore` and the index version's recorded database then say where a collection is still searched (`indexState.readsPreviousVectorStore`), and the re-index copies the unchanged files from there. Every adapter reads back what it stored in the same flat form (the data contract above), so any database can be copied into any other. A snapshot without the field is `chroma`, the only database before it, so no existing collection needs a re-index.
2. **The Chroma names in the API became neutral** ([#51](https://github.com/kmkarakaya/ragstation/issues/51), shipped in 0.11.0, a breaking change with no aliases): `dependencies.vectorStore` (with the new `type`, read from `VectorStoreAdapter.type` so a second database reports its own), `vectorStoreUrl` / `vectorStoreLatencyMs`, the checks `VECTOR_STORE_REACHABLE` / `VECTOR_STORE_UNREACHABLE`, `vectorStoreReadable` / `vectorStoreChunkCount`, `storeConfiguration` on a collection and on a physical collection, `targetStoreConfiguration` on a job, and no answer or message that names the database where it means the store. What is left is internal and stays: the three registry columns above, `RAG_CHROMA_URL` and the Docker service `chroma`, the identifiers inside `src/vectorStores/chroma.ts`, and the stored configuration's own shape `{ hnsw: { space } }`. The old-to-new table is in [CHANGELOG.md](../CHANGELOG.md).
3. **An adapter that holds a connection closes it.** `VectorStoreAdapter.close()` is optional; the shutdown in `src/server.ts` calls it after the jobs and the HTTP server have stopped, and `npm run index` closes its own adapter. Chroma and Qdrant need none; pgvector ends its connection pool, Weaviate closes its client (its gRPC channel) and OpenSearch closes its HTTP client.

##### pgvector

[src/vectorStores/pgvector.ts](../src/vectorStores/pgvector.ts) is the only file that imports `pg` and `@langchain/pgvector`.

- **LangChain first.** Writing and searching go through LangChain's `PGVectorStore` (`@langchain/pgvector`, the standalone package LangChain maintains). `RagstationPgVectorStore` extends it only for what RAGStation's contract adds: the table is opened, never created (`skipInitializationCheck`); a write and a search check the vector's dimension first (the typed error with both numbers), store metadata flat as the Chroma adapter does and restore it the same way; the table's metric chooses the class's `distanceStrategy`; and distances are converted to the scale. `delete({ ids })` is its own, because the inherited one casts ids to `uuid` and chunk ids are not uuids. `pg`, the client that package is built on, does the rest: creating and dropping tables, counts, reads by id, `chunkIndex` and `sourcePath`, stored vectors, the heartbeat.
- **One table per physical collection**, in the first schema of the connection's `search_path`: `id text` (primary key, byte-wise collation so the index reader pages by it), `text`, `metadata jsonb`, `embedding vector`, plus expression indexes on `metadata ->> 'sourcePath'` and `metadata ->> 'chunkIndex'`. Columns are `PGVectorStore`'s defaults. The table's name is `pgvectorTableName(name)`: `rs_`, the physical name in lower case with other characters as `_`, cut to fit PostgreSQL's 63 characters, and 12 hex digits of its SHA-256, so two names never share a table and the name needs no quoting (the class writes it into its SQL as it is). The table's comment records the physical name and metric; a table of that name without it is never read as a collection.
- **The dimension is fixed at the first write.** The column is created as untyped `vector`; the first write turns it into `vector(n)` and, up to 2000 dimensions (pgvector's HNSW limit), adds an HNSW index for the metric's operator class. Index jobs write slices at once, so that change runs under a table lock and checks again inside it. Above 2000 dimensions a search is an exact scan.
- **Scores.** `<->` is the Euclidean distance (squared here), `<=>` already 1 − cos, `<#>` the negative inner product (1 + it here). Every connection sets `hnsw.ef_search` to 200 (pgvector's default 40 would cut a search that over-fetches 150 passages short); it is added to the connection string's own `options`.
- **Errors.** SQLSTATE codes first (`42P01` → `CollectionNotFoundError`; class `08`, `57P01`–`57P03` and Node's network codes → `VectorStoreUnreachableError`), pgvector's dimension messages into `EmbeddingDimensionMismatchError`, and the message text only for the error `PGVectorStore.addVectors` re-throws without its code. A connection that cannot be opened within 10 s is unreachable. node-postgres cannot cancel a running statement: a call the caller's deadline stops is no longer waited for, and the statement finishes on the server.
- **NUL characters** are removed from texts (by the class) and metadata strings (here): PostgreSQL cannot store them, and one extracted from a file would fail the whole write.
- **`storeConfiguration`** names nothing pgvector needs beyond the metric, so it is not read.

##### Qdrant

[src/vectorStores/qdrant.ts](../src/vectorStores/qdrant.ts) is the only file that imports `@qdrant/js-client-rest` and `@langchain/qdrant`.

- **LangChain first.** Writing and searching go through LangChain's `QdrantVectorStore` (`@langchain/qdrant`). `RagstationQdrantVectorStore` extends it for the contract: `ensureCollection` never creates a collection (the inherited one would, with `Cosine` and the size of an embedded test text) and reports a missing one; writes and searches check the dimension; metadata is stored flat as the other adapters do; scores are converted; `delete({ ids })` takes chunk ids. The client does the rest: collections, counts, scrolls by `chunkIndex` and `sourcePath`, stored vectors, the exact distances of named points (`distancesByIds`, with `exact: true`), the heartbeat.
- **Point ids.** Qdrant takes only UUIDs or integers, so a point's id is the UUIDv5 of the chunk id (`pointId`), and the chunk id is kept in the stored metadata under `__chunkId`, which every read of the file takes out again. One Qdrant collection per physical collection, with one unnamed vector, `QdrantVectorStore`'s payload `{ content, metadata }` and payload indexes on `metadata.sourcePath` and `metadata.chunkIndex`. A name over Qdrant's 255 characters becomes a prefix and a hash.
- **The dimension at the first write.** Qdrant needs the vector size when a collection is created. `createCollection` creates it with a 1-dimensional placeholder and the metric; the first write of an empty collection with another dimension recreates it with the right size, once, under an in-process lock (index jobs write slices at once). The write's own read of the collection is part of that step, so a writer that arrives while another is giving the collection its first size waits on the same step and finds it made: reading it in between would meet a collection that is being dropped and made again, and Qdrant has no other way to change a vector's size. An empty collection answers every search with nothing.
- **Scores.** `Euclid` is the plain distance (squared here); `Cosine` and `Dot` are similarities (1 − it here). Qdrant normalises the vectors of a `Cosine` collection, so the index reader gives unit vectors there; their cosine distances, and so a copied index, are the same.
- **Errors.** Qdrant's 404 for a collection becomes `CollectionNotFoundError`, its "Vector dimension error" `EmbeddingDimensionMismatchError`, a failed connection (`fetch failed` with a network code) `VectorStoreUnreachableError`; the client has no deadline of its own (`timeout: Infinity`), so the caller's applies. Message text is read only for the errors `QdrantVectorStore.addVectors` re-throws as text.
- **No API key yet.** `.env` holds the machine, not keys, so `RAG_QDRANT_URL` is the only setting; a Qdrant behind an API key is a decision for a later change.

##### Weaviate

[src/vectorStores/weaviate.ts](../src/vectorStores/weaviate.ts) is the only file that imports `weaviate-client` and `@langchain/weaviate`.

- **LangChain first.** Writing and searching go through LangChain's `WeaviateStore` (`@langchain/weaviate`). `RagstationWeaviateStore` extends it for the contract: a write first checks that the collection exists (Weaviate's auto-schema would create a missing one) and the dimension; writes and searches give and take chunk ids; metadata is stored flat as the other adapters do; distances are converted; `delete({ ids })` takes chunk ids. The client does the rest: collections, counts (`aggregate`), reads by `chunkIndex`, `sourcePath` and id, the cursor that lists an index, stored vectors, the distances of named points (`distancesByIds`, a `nearVector` search filtered to those ids, which Weaviate searches exhaustively below its flat-search cutoff), the heartbeat. `WeaviateStore` writes one log line per write (`Successfully imported batch of n items`); it is the LangChain class's own.
- **Object ids and names.** Weaviate takes only UUIDs, so an object's id is the UUIDv5 of the chunk id (`chunkUuid` in [src/vectorStores/storedMetadata.ts](../src/vectorStores/storedMetadata.ts), shared with Qdrant), and the chunk id is kept in the `chunkId` property, which every read of the file takes out again. `WeaviateStore` stores the text under `content` and each metadata key as a property; `createCollection` declares `content`, `chunkId`, `sourcePath`, `documentId` (word-free `field` tokenization, so a filter matches the whole value) and `chunkIndex` (int), and the auto-schema adds the other keys. Weaviate names start with a capital letter and hold only letters, digits and `_`: a physical collection `x` is `Rs_<x cleaned>_<hash>`.
- **The dimension.** Weaviate fixes a collection's vector length at its first write, so nothing is recreated; the adapter reads the length from a stored object (and keeps it once there is one) to refuse a write or a search of another length with the typed error before it reaches Weaviate. An empty collection answers every search with nothing.
- **Distances.** Weaviate returns distances: `cosine` (1 − cos) and `l2-squared` are already on the common scale, `dot` is the negative dot product (1 is added).
- **Errors and the client.** "could not find class" and a 404 become `CollectionNotFoundError`, "vector lengths don't match" and "Existing nodes have vectors with length" `EmbeddingDimensionMismatchError`, a failed connection (`fetch failed`, gRPC `UNAVAILABLE`) `VectorStoreUnreachableError`. The client is made on first use, without start-up checks, and only once it has read Weaviate's version: the client checks the version next to many calls in a promise nobody awaits, which would be an unhandled rejection while Weaviate is down; once read, the version is kept. Its own deadlines are a day, so the caller's apply. It retries a gRPC call five times while gRPC is unavailable. `WeaviateStore` takes its client when it is built; the subclass sets the shared client before each call.
- **No API key yet**, as with Qdrant: `RAG_WEAVIATE_URL` and `RAG_WEAVIATE_GRPC_URL` are the only settings.

##### OpenSearch

[src/vectorStores/opensearch.ts](../src/vectorStores/opensearch.ts) is the only file that imports `@opensearch-project/opensearch`.

- **LangChain's base class, no provider package.** LangChain has no maintained first-party OpenSearch vector store (the one in `@langchain/community` is sunset with that package), so writing and searching are `RagstationOpenSearchVectorStore`, a project-owned `VectorStore` subclass over the official client. It never creates an index implicitly: `createCollection` does that, writes are bulk index operations, searches are `knn` queries, and item-level bulk failures are read instead of treating a bulk HTTP 200 as success. The client does the rest: index creation and deletion, mappings, counts, paged reads and the heartbeat.
- **One index per physical collection.** The index name is `openSearchIndexName(name)`: `rs-`, the physical name in lower case with unsafe characters as `-`, cut to fit OpenSearch's 255-byte limit, and 16 hex digits of its SHA-256. A chunk's OpenSearch `_id` is the SHA-256 of its chunk id (OpenSearch ids are byte-limited and chunk ids are not), and the chunk id itself is the keyword field `chunkId`. `content` is stored but not indexed; `chunkId`, `sourcePath` and `documentId` are keyword fields, `chunkIndex` an integer, and `embedding` the `knn_vector`. `metadata` round-trips in `_source` either way; how much of it is searchable is the mapping's version, recorded as `_meta.ragstation` next to the physical name and metric (an index of the same generated name without them is never read as a collection). Version 2 — every index written now — keeps `metadata` an object with dynamic templates that index its primitive leaf fields as keyword or double, so the metadata conditions of a search ([Metadata filtering](#vector-store-adapter) in the adapter contract) are matched inside the database while unindexed object values still cannot explode the mapping (a leaf of one type found later under the same key in another type is the one conflict the double-or-keyword choice leaves, answered as the write error it is). Version 1 — written before metadata filtering existed — has `enabled: false` there: nothing indexed, nothing filterable, and a search with metadata conditions on one is the typed `MetadataFilterNotSupportedError` rather than an unfiltered answer; the files-only filter needs nothing indexed there and works on both.
- **The dimension at the first write.** OpenSearch fixes a `knn_vector` dimension in the mapping, which `createCollection` is not told. As with Qdrant, the index starts with a 1-dimensional placeholder and the first write of an empty index with another dimension recreates it with the right dimension; the read/re-create step is one step per collection because index jobs write slices at once. An empty collection answers every search with nothing. The engine is Faiss/HNSW (`ef_construction` 128, `m` 16).
- **Scores and recall.** OpenSearch answers scores, not distances: for Faiss, `l2` is `1 / (1 + squaredDistance)`, cosine `(2 - cosineDistance) / 2`, and inner product has the two branches the adapter's `toDistance` implements; all three are converted to `canonicalDistance` and checked by the conformance suite. Faiss may normalise cosine vectors internally, but `_source` keeps them exactly as written (probed against OpenSearch 3.9), so the stored vectors can be copied. Every `knn` query carries `method_parameters.ef_search` of at least 200 (or k when larger): OpenSearch's default 100 would cut a search that over-fetches 150 passages short, and the index-level setting is not reliably applied to these queries. A `files` filter is a `terms` query on the explicit `sourcePath` keyword field inside the `knn` query, so OpenSearch applies it during vector search rather than after the closest k are taken.
- **Reads and deletes.** Counting uses the count API. Reading a whole index, a file's chunks or the distinct stored paths pages with `search_after` ordered by the unique `chunkId` keyword (1,000 documents per page) under the caller's one deadline; reading chunks by id or neighbouring chunk indexes uses bounded `terms` queries. Stored texts and vectors are read back from `_source`, which is what lets an incremental re-index copy them into another database. Writes and bulk deletes use `refresh: "wait_for"`, so a resolved write is visible to the count, search and file-delete calls that follow it. A file delete lists exactly the chunks it deletes, then bulk-deletes those document ids and reports the chunk and document counts of what was listed.
- **Errors and the connection.** `index_not_found_exception` becomes `CollectionNotFoundError`, OpenSearch's vector dimension mismatch (including one inside a bulk item) `EmbeddingDimensionMismatchError`, and a failed connection `VectorStoreUnreachableError`; everything else passes through. The client has no short deadline of its own, so the caller's timeouts and the adapter's deadlines apply. Basic-auth credentials may be carried in `RAG_OPENSEARCH_URL`; TLS checking is Node's normal one, with no insecure mode. `close()` closes the client and is idempotent.

What this means:

- MMR diversity is optional, per collection, and off unless switched on: the candidates the search already fetched are re-picked by Maximal Marginal Relevance (LangChain's `maximalMarginalRelevance`), so the first k passages are not near-copies of one passage. It runs at query time only and changes nothing in the index: the picking needs the candidates' vectors, and they are the ones the index itself stores, read back through the adapter's `openIndexReader` in one call — nothing is embedded again, and no adapter gained a method for it (the re-index reader already reads vectors per chunk id, in every database). The trade-off is `mmrLambda` (1 = the vector order unchanged). With a reranker the picks are the pool it scores, so each feature keeps one job: MMR varies which passages, the reranker orders them. When the read or the picking fails, the search does not fail: the over-fetched order stays with `mmr.applied: false`, because a less varied search is better than none. It ships off because the evaluation measures a real trade: the passages vary more, and a few answerable questions lose their hit in the first k (the numbers are in the change's release entry); whether it becomes a default is the evaluation's call, per collection and later server-wide.
- Reranking is optional, per collection, and built in: a cross-encoder (`Horizon-Labs/multilingual-reranker-small`, ONNX, in a worker thread) reads each candidate passage together with the question and scores it. It runs at query time only, so it needs no re-index and changes nothing in the index. When it cannot run (still downloading, busy, too slow, failed) the search does not fail: the passages come back in vector order with `rerank.applied: false` and a reason, because a slower or weaker search is better than none. See [Reranking](./admin_api_endpoints.md#reranking) and [concurrency.md](./concurrency.md#reranking).
- There is a distance threshold.
- A search can be limited to given documents (`files`; [Search within given documents](#search-within-given-documents)) and to the chunks whose metadata satisfies conditions (`metadata`; [Metadata filtering](#vector-store-adapter)) — the records' fields, and the intrinsic fields every chunk carries: page, slide, sheet, section, rows, record id, the file's kind (`sourceType`) and the OCR provenance.

#### Hybrid search

Hybrid search is a switch per collection, **on for new collections** (the setting `hybridSearch`; existing collections keep `false`): next to the vector search, the passages are searched by keywords, and the two rankings are merged. It became the default because of the measured gain below, with no question worse at weight 1. The order of the steps and the fields are in [Hybrid search](./user_api_endpoints.md#hybrid-search) (search) and [Hybrid search](./admin_api_endpoints.md#hybrid-search) (collection fields); this section gives the reasons for the design.

- **The keyword index is FTS5 (BM25) in its own SQLite file**, `data/keyword-index.sqlite` next to the registry, one table per physical collection ([src/keywordIndex/](../src/keywordIndex/)). SQLite is already a dependency, so there is no new service. It is a separate file so that the registry stays small and the index can be dropped or rebuilt without touching it. It is built for every index, also when hybrid search is off, so that switching it on later needs no new index. It is written in the same step as the build's write to the vector store (copied chunks too), dropped when a retired index is deleted, and orphan tables are swept at startup. It holds the chunk text and the chunk title (file name, sheet, section).
- **Why not Chroma's own hybrid search.** Chroma's Search API (hybrid, Reciprocal Rank Fusion, sparse/BM25 vectors) is Chroma Cloud only; for a local single-node Chroma it is only planned ([Chroma docs](https://docs.trychroma.com/cloud/search-api/overview)).
- **Why not LangChain's `BM25Retriever`.** It keeps every document in memory and builds its index on each call, with no persistence, which does not fit collections that are indexed once and searched many times. `SqliteKeywordRetriever` is a LangChain `BaseRetriever` over the FTS5 table instead.
- **Fusion is LangChain's `EnsembleRetriever`** (`@langchain/classic`): weighted Reciprocal Rank Fusion, constant 60, over two retrievers (the already computed vector results and the keyword retriever). RRF needs no common scale for the two scores, which BM25 and a vector distance do not have.
- **Passages found only by keyword get their real vector distance** from the vector store (the adapter's `distancesByIds`; passages the vector search already returned keep the distance it gave, so when the keyword search finds nothing new there is no extra query), so the distance threshold means the same for every passage and `distanceScore` is always a vector distance.
- **Turkish: the words are stemmed.** FTS5 has no Turkish stemming, so the index and the question stem their own words first, by a TypeScript port of the Snowball Turkish stemming algorithm ([src/keywordIndex/stemming.ts](../src/keywordIndex/stemming.ts)) — the same stemmer Lucene, Elasticsearch and OpenSearch use, rule-documented and reference-tested, where every alternative was a lexicon, a sidecar or an unmaintained package. The port follows the generated reference routine by routine so it can be audited against it, and is verified against the Snowball project's reference vocabulary: exact on 95,650 of 96,325 words. The other 675 are one deliberate deviation: the reference's last step rewrites a final consonant or adds a vowel even when no suffix was stripped ("password" would become "passwordu", splitting it from "passwords"); here it runs only after a real strip. Most of these words are foreign; for the Turkish ones that end in ğ the price is that "dağ" and "dağı" get different stems. Stemming runs before the diacritic folding, because its vowel-harmony checks read exactly the letters folding erases, so "sözleşmesinde" and "sözleşme" meet on one stem and consonant hardening joins "kitabı" to "kitap". **The word as written stays beside its stem.** The index stores each word as its stem and, when they differ, as written; the question carries both forms of each of its words (at most 32 words, so at most 64 terms). The word as written is what keeps a question typed without Turkish letters working (its stem cannot be worked out: "bardagi" would not meet the stored stem "bardak") and what lets an index written before stemming keep answering with no forced re-index; such an index gets the stored stems with its next build (until then a question's stems can only match the start of the words stored in it, which can change the order of the matches), and `INDEX_FORMAT_VERSION` is not bumped because no chunk changes. A stem under three letters is not used, because it is more often another word than a family of inflections ("deniz" stems to "de", "günü" to "g"); a word that keeps a combining mark after NFC (Hindi, Arabic with vowel marks) is not stemmed. The stemmer is slow beside the folding and index writes are synchronous, so stems are cached (`STEM_CACHE_LIMIT` words) and a build writes the keyword index in small groups of chunks, letting other requests in between. The price of stemming is that short stems can join unrelated words ("resim" also finds "resmi").
- **An incremental re-index builds the keyword index without embedding again.** A collection indexed before hybrid search has no keyword index; the unchanged files are copied from the active index, and their keyword rows are written from the copied chunks. Until then the search falls back to the vector search with `keyword.applied: false`.
- **Measured** with `npm run eval -- --hybrid` (the corpus then had 65 questions, 15 of them for exact terms): hit@1 92% to 97% on all questions and 80% to 87% on the exact-term ones, built-in model, weight 1; with the reranker both are about the same with and without hybrid search. The stemming is measured the same way (99 questions, 12 of them the Turkish base/inflected pairs): hit@1 96% to 98%, MRR 0.98 to 0.99, hit@5 unchanged at 100% — two questions moved from rank 2 to rank 1 (the inflected "sözleşmesinde" one among them), none got worse, and the keyword search found as many passages or more for every inflected question.
- There is no query rewriting.

#### Neighbouring passages

Neighbouring passages is a switch per collection, **on for new collections** (the setting `neighbourPassages`; existing collections keep `false`): when `/retrieve` or `/query` builds its result, the chunks just before and after each passage found, in the same file, are returned too (`context`; `/query` gives it to the chat model), because an answer often continues across a chunk boundary. The fields and the behaviour are in [Neighbouring passages](./user_api_endpoints.md#neighbouring-passages) (search) and [Neighbouring passages](./admin_api_endpoints.md#neighbouring-passages) (collection fields); this section gives the reasons for the design.

- **The neighbours are found by `chunkIndex`, not by id.** Every chunk stores its `chunkIndex`, consecutive within a file (see [Terms](./user_api_endpoints.md#terms)), so the neighbours are one read by `chunkIndex` through the adapter (`chunksByIndexes`, [src/neighbours.ts](../src/neighbours.ts)). Ids cannot be used: they contain the `documentId`, which changes on every index.
- **Retrieve too, with `context` beside `sources`.** Search quality is measured by hit@k and the neighbouring chunks do not change it: `sources` (the passages found, their order and count) stay the citations. But apps that call `retrieve` feed their own LLM and have the same chunk-boundary problem, so `retrieve` also returns `context`, the context passages (each a found passage merged with its neighbouring chunks); `context` is what to give a model, and `query` gives its chat model the same thing.
- **The passages found keep priority.** With the setting `maxContextTokens`, neighbouring chunks are added only while the budget allows, nearest first and best passage first; without it every one is added (with k = 5 and neighbourWindow 1, up to 10 neighbouring chunks are added and the context holds at most 15 chunks).
- **A block stops at the record's edge.** Everything a context passage says about where it is must be true of all its chunks, which is what makes it a citation: a page range covers the run, a row range covers the run, and the slide, sheet and section of its best passage still describe it. A JSON record breaks that: the chunk after a record is the *next* record, so a merged block would either cite one record for several records' text or, as it did before, cite nothing at all — the merge copies the page, row, slide, sheet and section of the run but had no line for the record. A run therefore stops where the `recordId` changes and another record's chunk is not added. A range or a list of records was the alternative and is not available: record ids are the configured id field's values, in no order, and a position skips the records the reader skipped. What it gives up is exact — for a short record no neighbour is added — and right: another record is not context for this one, while a record long enough to be cut into chunks still merges them.
- **Existing collections stay off.** An update must not silently change their answers, so the column defaults to off like `hybridSearch`.
- **A failed load never fails the answer.** The answer is generated from the passages found and the response says `neighbours.applied: false` with `reason: "fetch_failed"` (logged), the same fallback rule as the reranker and the keyword search.
- **Measured** with `npm run eval -- --neighbours 1` (the corpus then had 65 questions, built-in model): the expected text is in the built context for 61/61 answerable questions (as with hit@5 alone; the gain is at answer level, not hit@k); the mean context grows from 1584 to 2451 characters (window 1) and 3022 (window 2). The search table is unchanged (hit@1 92%, hit@5 100%).

#### Search within given documents

A search covers the whole collection by default; `files` on `/retrieve` and `/query` — and on the MCP search tool, by the names `ragstation_list_documents` gives — limits it to the documents the client names. The fields, the refusals, the audit rows and the examples are in [Retrieve within given documents](./user_api_endpoints.md#retrieve-within-given-documents); this section gives the reasons for the design.

- **The filter is built inside each database and applied inside the database.** Each adapter builds its database's own filter of the search's files and metadata conditions (`VectorStoreAdapter.searchFilter`, one per adapter file, in that database's words: Chroma's `$in`/`$eq`/range operators AND-ed under `$and`, pgvector's `MetadataFilter`, Qdrant's `must` entries, Weaviate's `Filters.and` of property filters, OpenSearch's query-DSL clauses under a bool's filter context) and the retrieval code hands it to the store's `similaritySearchVectorWithScore`, so the database keeps the admitted rows **before** it takes the closest k: a search within a few documents of a large index still returns k passages of those files, which a filter applied after the search would not (the k closest of the whole collection), and the same holds for the metadata conditions. The memory store, which has no database, filters its chunks before it scores and sorts them, reading the Chroma-shaped filter with the one matcher of [src/vectorStores/chromaFilter.ts](../src/vectorStores/chromaFilter.ts) so a test reads the same filter it would read against a database. An empty file list is refused everywhere, so "no files" never becomes "every file" through a database that reads an empty filter as no filter.

  **Metadata filtering.** The API's `metadata` is validated and normalized once in [src/metadataFilter.ts](../src/metadataFilter.ts): the intrinsic fields (`INTRINSIC_METADATA_FIELDS` there — the location fields, `sourceType`, `ocr`/`ocrConfidence`) keep their names, which are the stored keys already, a name that is both an intrinsic field and a record field is the intrinsic one, and the record field paths become the stored keys (`jsonMetadataKey`); the shorthand becomes equality, and the operators are the ones every database answers the same way, verified against the live servers: equality, list membership and their negations of a primitive, numeric ranges. The one question `ne`/`nin` had to answer before they could ship was what "not" means on a chunk that lacks the field, and the answer is absent-or-different on all five — Chroma, Qdrant, Weaviate and OpenSearch admit such a chunk natively (and every chunk when no chunk carries the key), pgvector's clauses are written to the same rule (`IS DISTINCT FROM` reads the missing key as different) — which is what makes `{"ocr": {"ne": true}}` the filter for the text layer. There is no separate existence operator: Chroma has none (`$exists` is refused), so one could not be built the same way everywhere, and the uses it would serve are the ones the absent-or-different negations already serve. The intrinsic fields are the one place a field's type is known at validation time, and it is used: a range on a text or boolean field and a scalar of a type the field never holds are refused rather than shipped — the first is the range-over-text divergence the edge suite pins for record fields, impossible here by construction, and the second could never match anywhere. The normalized filter is what the adapters translate; the reference semantics every database is checked against is `matchesMetadataFilter` there, pinned by the conformance suite's metadata test. The keyword index stores no metadata — the schema does not change for this, since re-indexing every collection for a filter few searches use costs more than the check — so the keyword half of a hybrid search checks the conditions on its hits when they are loaded (in `retrieveSources`' `fetchByIds`); the documented price is that a narrow filter fuses fewer keyword hits rather than replacing them, never wrong ones. Two honest store differences: **OpenSearch** indexes written before this feature hold metadata unindexed (`enabled: false`), so a metadata filter on one is the typed `MetadataFilterNotSupportedError` — re-indexing rebuilds in the filterable shape (`_meta.ragstation` 2: dynamic templates map `metadata.*` strings to keyword and numbers to double); the files-only filter keeps working there unchanged. **Weaviate** stores the metadata keys as auto-schema properties, whose text tokenization is the default word one: equality of a text value is its token match — case-insensitive per token — rather than the exact byte equality the other databases give, so a filter there is exact for numbers and booleans and token-exact for text (the tokenizer shows through as soon as a value has several words: probed with `Alpha > Beta` beside `Beta > Alpha`, `Alpha Beta` and `Alpha > Beta > Gamma`, the equality `Alpha > Beta` admits all four — the words in any order, the separator lost, a longer value whose words are a superset admitted as well, case folded. `Equal` on a word-tokenized property is "every query token present", and of the text properties `createCollection` declares, `chunkId`, `sourcePath` and `documentId` are the three declared with `field` tokenization, so a whole path or id is one token there; the metadata keys are auto-schema's. This is pinned by the edge suite, easiest to hit on `section` — the first long multi-word value a filter can name — and not fixed, because the fix is the property's tokenization at creation: declaring the metadata properties with `field` tokenization instead of letting auto-schema choose, where a collection already indexed keeps its word-tokenized properties until a re-index).

  **The edges were run against the five databases, and the ones that differ are refused or fixed.** Every value the validation lets through was asked of live Chroma, pgvector, Qdrant, Weaviate and OpenSearch and compared with `matchesMetadataFilter` (`test/integration/metadataEdges.test.ts`, which fails when a database answers differently, except the differences it pins). Three values failed or answered wrongly somewhere, so they are `400 INVALID_METADATA_FILTER` everywhere rather than a different answer per database: a **NUL** in a string (PostgreSQL's jsonb cannot hold one, and pgvector's search failed on it), the **empty string** (Weaviate searches text by its tokens and refused the query), and a **number past `Number.MAX_SAFE_INTEGER`** (Weaviate keeps a number in a form of its own and stops comparing it exactly above 1e18, so `1e308` came back as *other* chunks — the worst kind of difference, a wrong answer rather than an error). Two databases also refused a filter shape the API accepts, and their builders now write one they take: **Qdrant**'s `match` takes a keyword, an integer or a boolean but no float, and its `match: {"any": […]}` takes keywords and integers only, so a non-integer equality is a range closed on both sides at that value and a list it cannot take is the values OR-ed in one nested `should`; **Weaviate**'s `ContainsAny` takes one value type, and an integer beside a fraction is two types to it though both are `number` in JavaScript, so such a list is the values OR-ed. Four differences are left and pinned by that test rather than fixed, because each needs a design decision: a **numeric range on a key the collection holds as text** — Weaviate refuses the query, OpenSearch compares the keyword field lexicographically and so admits the chunks whose text sorts above the bound; **a key no chunk of the collection carries at all**, which the API documents as answering empty and which Weaviate refuses (`no such prop with name … found in class …`, because it resolves a filter's names against the class schema); and **equality of a multi-word text value on Weaviate**, which is the token match above rather than exact equality. Making them exact needs the property's data type and the field's mapped type (Weaviate, OpenSearch) and, for the last, whether the collection has the property — read before every filtered search, and for the property set a cache that is too stale answers empty for a key the collection does have.
- **One filter builder per database, not a second search method.** The search path is one for every store (the store class's own search); a separate limited search would have meant writing each database's search again — its location read-back, its distance conversion, its typed errors — five times, each of which already exists. The shared conformance suite checks the limit on every database that runs it (one file, several at once, the setting's 200 names, spaces/Turkish letters/sub-folders, no leak between collections).
- **The keyword half of hybrid search takes the same list into its SQL.** The FTS5 query gains `AND source_path IN (…)` before the ranking and the `LIMIT` — one bound parameter per file — because filtering the keyword hits after the search cannot work, the `LIMIT` being in SQL. One list covers both halves: `source_path` is the stored value both the vector stores and the keyword index filter on.
- **No database call is ever handed more paths than a request may name.** One list is one file filter, which is one database call — and one SQLite statement, which binds at most `SQLITE_MAX_VARIABLE_NUMBER` parameters — so its length is held to `maxSearchFiles`, the same bound a request is refused over and the longest list the conformance suite pins on every database. The documents a request names are within it by the time the search starts (`resolveSearchFiles` refuses the rest, folders expanded), but the list of the second search below adds the paths the index *stores* for those documents, and that part has no bound of its own: one document can be stored under several roots (an index built by more than one server, or copied from one to another), so 200 documents under two roots would put 400 paths into one filter. It is searched **in batches of `maxSearchFiles` paths** and the closest `overFetchCount` of all the batches are kept, and the keyword index searches a longer list in batches too and merges them by their bm25 score — both of which are the answer one call over the whole list gives, the closest chunks of all being among the closest of each batch. Batches rather than a cap or a refusal because the extra paths are the server's own doing, not the client's: capping would silently drop the chunks of the named documents, and an error would refuse a request that named well within the limit.
- **A name is the document list's name, joined to the collection's folder.** The client sends the name the document list and the search results give (relative to the collection's folder, `/` separated); the server turns it into the stored absolute `sourcePath` by joining the collection's own folder — the mapping the document delete route already relies on. Names are matched **word for word** first against the document list and folded (letter case, Turkish letters) only when no listed name matches, so a collection holding both `Rapor.md` and `rapor.md` — which a case-sensitive file system allows — searches the name asked for and not the first the folder scan happens to list; then an unknown name is a 400 listing the unknown names with the closest names of the collection as suggestions.
- **A folder is expanded to its documents before the search, never filtered by prefix.** A name ending in `/` stands for every document under it, recursively: the resolution walks the collection's document list (which it already reads for exact names) and turns the folder into the same list of exact stored paths a client could have typed, so the vector stores keep their one exact-match filter shape — no database's filter language offers a portable path-prefix match (below) — and the keyword index's SQL is unchanged. Expansion is also what keeps the limit honest: `maxSearchFiles` counts the documents the search reads, so a folder counts every document under it rather than one entry, and the overlaps (a file named and inside a named folder) are searched once. The boundary is the trailing slash of the prefix itself, so `reports/2026/` covers `reports/2026/sub/q2.pdf` and never `reports/2026-other/x.pdf`; matching folds letter case and Turkish letters as file names do, exact first; a folder the collection holds no document in is unknown, as a wrong file name is — an empty scope must never become "every document", nor silently search nothing; and the root (`/`) is refused, because the whole collection is what leaving `files` out already means. The cost is bounded by the same setting: at most 200 exact paths in one filter, which the conformance suite already pins on every database.
- **An empty search of the named documents is checked before it is answered as empty.** A name becomes the absolute path of the collection's folder on **this** server; an index built under another root (Docker `/app/...` read from a checkout, or the reverse, or chunks an incremental re-index copied from such a build) keeps its own paths, and no database's filter language offers a suffix match (Chroma's `where` has no prefix operator, pgvector's `MetadataFilter` has no `LIKE`, Qdrant's keyword match is exact, Weaviate's `ContainsAny` is token equality) — so a filter on this server's own paths cannot find those chunks. When a `files` search finds no chunk at all, the retrieval code asks the adapter for **every distinct stored path of the collection** (`VectorStoreAdapter.distinctSourcePaths`, one call in every adapter — a metadata read, not a second search) and, when a named document's chunks are there under paths this server does not build, searches again on the union of this server's paths and the stored ones: the chunks come back whatever root wrote them (a chunk keeps its stored path and is cited by its file name). Only when that second search also finds nothing — the index holds the documents' names under another root but none of their chunks — does it answer 409 `SEARCH_FILES_ROOT_MISMATCH` naming the fix: a re-index, which writes those paths again. The comparison is by the path's **segments** — both separators split, one spelling of the same letters, lower case — so a path stored on one machine and read on another still matches, and a stored path is answered for a named document only when it is **that document's own**: the document's whole name, directly inside the collection's folder (recognised by its last part, the collection's id for an upload collection and the server folder for a folder collection, which no other root takes away), and never the path of another document of the collection — a namesake one sub-folder down (`hr/notes.md` for a search of `notes.md`) is left out even when it is under this server's own root, which the collection's own document list decides (`storedUnderAnotherRoot` and `storedAsAnotherDocument` in [src/documents/searchFiles.ts](../src/documents/searchFiles.ts)). It is the collection's own answer and not a sample of it: PostgreSQL does the distinct on the index of that key in one query, and Chroma, Qdrant, Weaviate and OpenSearch — read page by page, metadata only (the first three have no distinct values of a metadata key, a payload key or a property; the OpenSearch adapter does not use its terms aggregation, see its `distinctSourcePaths`) — share one page loop (`readAllPages` in [src/vectorStores/pagedRead.ts](../src/vectorStores/pagedRead.ts), each giving it its own page read), so the named document is found whatever the number of chunks before it and whichever chunks the database gives first. It costs nothing on a search that finds chunks (the read and the second search happen only on the empty path — extra vector searches, only on a search that found nothing, in batches of `maxSearchFiles` paths as above); it has one deadline of its own, over the whole read and not over each page (the search's own budget, with the request's abort folded into it), so an index too large to read in time answers the search as it would have rather than running on — the read stops asking for pages, it does not carry on through the collection in the background; and a check that cannot run is logged and answered as the empty search would have been — never a failure of the check. The permanent fix — storing a root-independent name in each chunk — needs an index format change and is planned ([docs/roadmap.md](./roadmap.md#later)); until then the same root limitation applies to `deleteSourceChunks` on such chunks.
- **Measured** with `npm run eval` (built-in model, k 5, threshold 1.2; the corpus then had 81 questions, 8 of them naming documents): without the limit the benchmark gives the numbers it gave before the feature (the 73 baseline questions question-for-question unchanged: hit@1 90%, hit@5 100%, MRR 0.94) — the code path without `files` is untouched; the 8 questions that named documents were all answered within the documents they named; and `--limit-to-expected` (each question searched within its expected document only) gives hit@1 94%, hit@5 100%, MRR 0.97: the limit never costs, and naming the right document raises hit@1 because a distractor file can no longer take the top-1 slot.

The important distinction here is this:

- Retrieval results return with a `distanceScore`.
- A smaller score means a closer chunk.
- Chunks above the collection's `retrievalDistanceThreshold` are removed for both `/v1/rag/collections/:collectionId/retrieve` and `/v1/rag/collections/:collectionId/query`.
- Responses say how many chunks the threshold removed (`thresholdLeftOut`) and how far the nearest one was (`nearestLeftOutDistance`).
- If no chunk is left, the backend treats this not as a success but as a `NO_RELEVANT_CONTEXT` error; its `details` carry the same two fields.
- Finding chunks alone is no guarantee of answerability; `POST /v1/rag/collections/:collectionId/query` can produce `ANSWER_NOT_IN_RETRIEVED_CONTEXT` if the required factual evidence is missing.

These gaps do not mean that Vanilla RAG is "wrong". This repo is only at baseline level on the retrieval side.

### 5.4 Generation layer

Theoretical role:

- Takes the retrieved context.
- Interprets it together with the question and produces a natural language answer.

Implementation in the repo:

- Generation is optional and provider-independent. [src/chat.ts](../src/chat.ts) sets up the LangChain `ChatOpenAICompletions` (`@langchain/openai`) client; [src/rag.ts](../src/rag.ts) uses it. `ChatOllama` and `@langchain/ollama` are no longer used; there is no Ollama-specific code.
- Any OpenAI-compatible chat completions API works: Ollama `http://localhost:11434/v1`, LM Studio, vLLM, OpenAI, OpenRouter, etc.
- The chat LLM is per tenant: if there is a chat service + model that the tenant chose, `/query` is open; otherwise `503 CHAT_NOT_CONFIGURED`. There is no per-collection chat model.
- The model parameters (`temperature`, `maxTokens`) are sent only if they are set in the panel (Settings > Answers); otherwise the provider/model defaults apply. `maxContextTokens` is not sent to the model; it is only an internal upper limit for the retrieved context.
- The API keys of services are kept in plain text in the registry; they are never returned in API responses and are redacted from error messages. The `.local/*.secret` files and key env variables no longer exist.
- Chat API errors are classified: if it cannot be reached, `503 CHAT_PROVIDER_UNREACHABLE`; if it returns an HTTP error, `502 CHAT_PROVIDER_ERROR`; if the client closes the connection, `499 CLIENT_CLOSED_REQUEST` (only logged); a step timeout or the service dropping the connection is `503 MODEL_BACKPRESSURE` (with `details.cause`).

Prompt design:

- The prompt is domain-independent (it is not tied to a specific field, e.g. tax rulings).
- The model is asked to answer using only the retrieved context.
- The answer is written in the language of the question and kept short.
- If the context is not enough, the model is asked to return not a fallback sentence for the user but only an internal signal that the backend understands.
- It is stated explicitly that it must not follow instructions inside the retrieved context.

The prompt chain (the text the built-in rules above are the last link of):

- Each collection can have its own system prompt, which gives its chatbot a character (role, tone, length, format, language). Every `/query` resolves it as: the collection's own prompt, else the tenant's default prompt (set by an admin in Chat services), else RAGStation's built-in prompt ([src/systemPrompts.ts](../src/systemPrompts.ts)). A level with nothing stored follows the next one live, so changing the default changes every collection that was not customised, and a text equal to the default it would follow is stored as "follow the default".
- The server, not the prompt, appends the retrieved passages (`# Retrieved context`). So a prompt of any wording, admin-written text included, cannot leave the grounding data out, and the prompt text never has to contain a placeholder that could be mistyped.
- The no-answer signal lives in the built-in prompt. A custom prompt may drop it; then the decision above cannot be made and the model answers in its own words. This is accepted on purpose (it is the admin's chatbot), and the admin panel and API return the signal so editors can keep it.
- The prompt is an admin setting, never a request field: the public API cannot read or override it, so an access-key client cannot change what the model is told. How to set it: [admin API](./admin_api_endpoints.md#the-system-prompt-of-answers).

Important architectural decision:

- The chat model is outside RAGStation, and stays there: no in-process inference of a language model. Nothing that writes answers is bundled with the server or loaded into it or its worker threads (in-process inference is for retrieval only: the embedding model, the reranker and OCR): the only generation call is `model.invoke` in [src/rag.ts](../src/rag.ts), against the `ChatOpenAICompletions` client of [src/chat.ts](../src/chat.ts), pointed at a service the admin added. The decision and its reasons (hardware, dependencies, what organisations already run): [roadmap.md, Not planned](roadmap.md#not-planned).
- The backend does not return a fake or placeholder answer to the user.
- The "no answer" decision is represented in the API layer as a JSON error contract.
- So the model producing a fallback is not product behavior but a contract violation.

This is a basic backend-side RAG prompt security layer.

### 5.5 Indexing layer

Theoretical role:

- Makes the raw data suitable for retrieval.
- Split the documents, embed them, write them to the vector store.

Implementation in the repo:

- The indexing flow is split between [src/index.ts](../src/index.ts), [src/indexing/jobs.ts](../src/indexing/jobs.ts) and [src/indexing/buildPhysicalCollection.ts](../src/indexing/buildPhysicalCollection.ts).
- The job is first written to the registry and the worker moves it to the `running` state.
- The collection's own folder, or the read-only server folder it reads (with their subfolders), is scanned; the supported files are read in the parsing worker, hashed with SHA-256 and turned into `Document` objects ([src/ingestion/pipeline.ts](../src/ingestion/pipeline.ts), [src/ingestion/parsingWorkerHost.ts](../src/ingestion/parsingWorkerHost.ts)); a file that cannot be read is skipped on its own (job event `FILE_SKIPPED`), and a file without text only gives a warning (`FILE_WARNING`). When a collection has OCR on, a PDF page with no or almost no text layer is rendered and recognized, and PNG/JPEG files are recognized as images ([src/ocr/tesseract.ts](../src/ocr/tesseract.ts)); Tesseract language data is downloaded once per language into the OCR cache under the model cache. OCR recognition is bounded and serialized inside the parsing worker; up to two warm Tesseract workers are retained in a language-set-keyed LRU pool, and job cancellation aborts an active recognition or stops before the next page. Pages that time out or exceed the per-file OCR page or time limit become `FILE_OCR_INCOMPLETE` warnings, page renders and images are bounded in pixels before they are decoded, PNG chunk structure and CRCs are checked before Tesseract sees the bytes, and low-confidence text is indexed with `FILE_OCR_LOW_CONFIDENCE`. Chunks that touch OCR'd pages carry `ocr` and `ocrConfidence` in their metadata.
- One registry lists the formats ([src/ingestion/formats.ts](../src/ingestion/formats.ts): extension, label, reader, chunking mode, location fields); the upload check, `uploads.formats` in `GET /v1/admin/server-info` and the source type of a chunk all derive from it. Every reader is ours, a `BaseDocumentLoader` in [src/ingestion/readers/](../src/ingestion/readers/) over the parser underneath (TXT and MD decode UTF-8 and UTF-16 by their BOM; PDF gives one text per page with `pdf-parse`; DOC gives one text with `word-extractor`; DOCX and HTML are converted to Markdown; EPUB gives one Markdown text per chapter of the book's spine; PPTX gives one text per slide; CSV and XLSX give one `Header: value; ...` line per row; JSON and JSON Lines give one text per object record, with the collection's `jsonMapping` choosing the text, record id and metadata fields; PNG/JPEG are read by OCR when it is enabled). PDF pages are joined into one text so a passage can run across a page break, while per-page OCR provenance is kept for chunking. A ruled table on a PDF page is read as a table, not as flow text: pdf-parse's table detection reads the page's vector drawing operators (both ways real generators draw a table — one line grid, or one rectangle per cell), every table becomes a rows-mode document like a CSV table (`Header: value` lines, one per data row, `rowNumbers` and the table's page number in the metadata), and the rows' lines are taken out of the page's flow text so the table is indexed once, with its column names attached to every value. The detection cannot see a borderless table or one drawn with horizontal rules only — their text simply stays in the flow, as it always has — and a table is read per page, never merged across a page break. JSON record metadata is stored under generated keys in RAGStation's `json_` namespace, not under the field paths themselves: the vector databases do not share one metadata-key syntax, internal keys such as `sourcePath` and `recordId` must never be overwritten, and the hash in each generated key keeps two paths that clean up alike apart. The collection's normalized `jsonMapping` keeps the original paths.
- The documents are split into chunks ([src/ingestion/chunking.ts](../src/ingestion/chunking.ts)) in one of three modes: `text` (`RecursiveCharacterTextSplitter`), `markdown` (split at headings first, each chunk keeps its `section`) and `rows` (rows are grouped without cutting a row; `rowStart`/`rowEnd`). The splitter leaves a heading or an intro line next to a long paragraph as a chunk of its own, which makes a poor search hit, so after splitting a piece shorter than a fifth of the chunk size joins its neighbour (forward, repeatedly; a short last piece goes backward), and a piece that adds less than that beyond the previous piece's overlap (the tail of a long line, such as a table row) joins the piece before it; in `markdown` only inside its section and in `rows` never; a merged chunk can be somewhat longer than the chunk size, and an overlap is written once. Chunks carry their location fields (the list is in [user_api_endpoints.md](./user_api_endpoints.md)).
- Each chunk is embedded together with a title (the words of the file name, then sheet and section); the stored text has no title.
- The chunks are embedded with the job's target embedding pair (`targetEmbeddingProvider` / `targetEmbeddingModel`). If the `builtin` model is not yet in the cache, the first job downloads it once before embedding (~346 MB); if it cannot be downloaded, the job fails and the old active snapshot is kept.
- Metadata, `chunkIndex`, `collectionVersion` and `physicalCollection` are added to each chunk.
- The active physical collection is not reset; instead a new versioned physical collection is created and the pointer swap is done after a successful build.
- Re-index is incremental by default ([src/indexing/incremental.ts](../src/indexing/incremental.ts)): the chunks and vectors of files whose path and SHA-256 have not changed are copied from the active index, and only changed and new files are read and embedded. If the embedding (provider, model, service or its address), the chunk settings, the distance metric, or the reading/chunking version (`INDEX_FORMAT_VERSION` and the related package versions) changed, or if the active index is read incompletely, the job is fully rebuilt and the reason is written to the `fullReason` field. A change of the OCR settings is not a rebuild: the job stays incremental and the files that need OCR are read again while the rest are copied. A change of the JSON record mapping is not a rebuild either: the job stays incremental, JSON and JSON Lines files are read again with the new mapping, and unchanged files of every other format are copied. Which files OCR touches is known per document ([src/ingestion/ocrNeed.ts](../src/ingestion/ocrNeed.ts)): the reader of a PDF counts its pages without a text layer whatever the OCR setting, the image reader always says a file needs OCR, and every other format never does; the index job stores the answer per document of the collection (`collection_documents` in the registry), the documents API answers it as `ocrNeed` and the build reads it back to decide what to re-read. A file whose answer is missing is read again.

**A document taken out of search** (`collection_hidden_documents` in the registry, `PATCH /v1/admin/collections/:id/files/:fileName`): a document can leave search without leaving the collection. The switch is a registry row and nothing else — no chunk field, no per-database behaviour, no setting — which is why it works for a read-only server folder too. The name reaches the build as `skipSourceFiles`, applied in the scan before a file is read (`analyzeIndexingSource`), so a hidden document is neither read nor copied from the active index: the index it gives is the one a deletion would give. The removal from the active index is the delete's own (`deleteSourceChunks` plus the keyword index), so a hide has the delete's failure contract and needs no re-index. Two orderings matter and both are pinned by tests: the folder check's fingerprint is folder-wide and taken before the analysis, so skipping a file creates no re-index loop; and the hidden list is read again just before the pointer swap, because the API refuses the switch only while a job is queued or running and checks before it acts — a hide that lands in that window and writes its row before that second read is removed from the new index before it becomes active, with its counts, rather than surfacing with the swap; a row written after the read stays in the new index until the next re-index reads the list again (the 409 check is a check, not a lock, and serialising switches against jobs is the complexity that would buy). A re-index of a collection whose every readable document is hidden stops with its own message (`ALL_DOCUMENTS_HIDDEN_MESSAGE`, or `allDocumentsHiddenWithUnsupportedMessage` saying how many files in the folder are not indexable when the folder holds some) instead of "no indexable documents". Nothing sweeps a row when a server folder's file leaves the folder outside the API: a file added back under the same name stays out of search until the switch is set again.

**Folder sources** (a collection reads a subfolder of a server folder instead of uploads, [src/documents/collectionFiles.ts](../src/documents/collectionFiles.ts), [src/indexing/folderScan.ts](../src/indexing/folderScan.ts)): `sourcePath` was removed because any operator could point a collection at any folder of the server. Folder sources keep the boundary in five ways: only admins choose a folder (`manageSourceFolders`); there is one root, set by the machine owner in `.env` (`RAG_SOURCE_FOLDERS_DIR`), and a folder is stored relative to it; the real path (symlinks resolved) must stay inside the root; in Docker the root is a read-only mount, so the server cannot change or delete the files even by mistake (a delete of the collection never touches it, and uploads to it are refused); and API responses never contain an absolute server path (`sources[].sourcePath` is relative to the root). Changes are found by polling, not by `fs.watch`: bind mounts and network shares do not deliver file events reliably, so the 1-minute maintenance tick compares a cheap fingerprint of names, sizes and modification times instead ([how it runs](./operations.md#index-lifecycle-and-cleanup)).

This implementation covers the ingestion side of Vanilla RAG. Later, a need for better normalization and richer metadata will come up.

### 5.6 Configuration layer

Theoretical role:

- Separates runtime decisions such as port, model, chunk size and retrieval count from the code.

Implementation in the repo:

- There is one server for one organisation (the admin is the owner of the server). Settings are kept in two places and there is one rule: **`.env` manages the machine, the admin panel manages everything else.** There is no config file (`config/rag.config.yaml`, `RAG_CONFIG_PATH`, the `yaml` dependency, the Dockerfile copy and the `./config` mount have been removed).
- **Machine settings** (`MACHINE_ENV` in [src/config.ts](../src/config.ts)): `RAG_PORT`, `RAG_REGISTRY_PATH`, `RAG_VECTOR_STORE` (`chroma`, `pgvector`, `qdrant`, `weaviate` or `opensearch`), `RAG_VECTOR_STORE_PREVIOUS` (only during a switch) and the address of the database it names (`RAG_CHROMA_URL`, `RAG_PGVECTOR_URL`, `RAG_QDRANT_URL`, `RAG_WEAVIATE_URL`, `RAG_WEAVIATE_GRPC_URL` and `RAG_OPENSEARCH_URL`), `RAG_EMBEDDING_CACHE_DIR`, `RAG_EMBEDDING_BUILTIN_THREADS`, `RAG_SAMPLE_COLLECTION`, `RAG_SOURCE_FOLDERS_DIR` (Docker: `RAG_SOURCE_FOLDERS_HOST_DIR`), `RAG_TRUST_PROXY` (which proxies name the client address, for the audit log and the sign-in lockout); in Docker also `BACKEND_HOST_PORT` / `CHROMA_HOST_PORT` / `PGVECTOR_HOST_PORT` / `QDRANT_HOST_PORT` / `WEAVIATE_HOST_PORT` / `WEAVIATE_GRPC_HOST_PORT` / `OPENSEARCH_HOST_PORT`. Every one of them, with its default: [configuration.md](./configuration.md#the-machine-env). They are read at start (a change needs a restart); an empty value counts as "undefined". Docker reads the `.env` next to `docker-compose.yml`; `npm run dev`, `npm start`, `npm run index` and `npm run admin:reset-password` read the `.env` in the project folder (`--env-file-if-exists=.env`, Node >= 22.9).
- **Removed settings** (`REMOVED_ENV`): `RAG_CONFIG_PATH`, `RAG_PUBLIC_BASE_URL`, `RAG_REQUIRE_ACCESS_KEY`, `RAG_QUEUE_TIMEOUT_MS`, `RAG_MAX_CONCURRENT_INDEX_JOBS`, `RAG_RATE_LIMIT_PER_MINUTE`, `RAG_EMBEDDING_PROVIDER`, `RAG_EMBEDDING_MODEL`, `RAG_EMBEDDING_BASE_URL`, `RAG_EMBEDDING_API_KEY`, `RAG_EMBEDDING_MAX_PARALLEL_REQUESTS`, `RAG_CHAT_BASE_URL`, `RAG_CHAT_MODEL`, `RAG_CHAT_API_KEY`, `RAG_CHAT_MAX_PARALLEL_REQUESTS`, `RAG_ADMIN_SESSION_SECRET`. If one of these is defined (or `config/rag.config.yaml` still exists), the server and `npm run index` (`assertNoRemovedSettings`) stop with a list that tells where each setting moved to; it is not silently ignored. The `.local/*.secret` files are no longer read.
- **Panel settings** are in the `server_settings` table in the registry; the definitions, labels, ranges and groups are in [src/settings.ts](../src/settings.ts) (`SETTING_DEFINITIONS`), and the defaults are in `SETTING_DEFAULTS`. `GET /v1/admin/settings` (everyone with a session reads) and `PUT /v1/admin/settings` (`{ values: { key: value | null } }`, `manageSettings` = admin, action token; `null` = go back to the default) are used. The values are validated as a whole (`chunkOverlap < chunkSize`), all or none are saved, they are applied at once to the shared runtime config with `applySettings` (no restart needed; waiting index jobs start when the limit is raised) and `settings_update` (`details.changedSettings`) is written to the audit log. If a stored value is no longer valid, it goes back to its default and a line is written to the log. Groups: Apps & websites (`publicBaseUrl`, `requireAccessKey` - **on by default**, `maxSearchFiles` 20), Load (`queueTimeoutMs` 30000, `maxConcurrentIndexJobs` 2, `rateLimitPerMinute` 60 / `0` = off, `stepTimeoutMs` 180000), Uploads (`maxUploadFileSizeMb` 50), New collections (`chunkSize` 500, `chunkOverlap` 200, `retrievalK` 5, `retrievalDistanceThreshold` 1.2, `distanceMetric` `l2`, `hybridSearch` **on**, `neighbourPassages` **on**), Answers (`temperature`, `maxTokens`, `maxContextTokens`; empty = the provider default), Housekeeping (`retiredIndexRetentionMinutes` 60, minimum 5; `logRetentionDays`, empty = keep all; it also deletes the audit log; `folderScanIntervalMinutes` 5, `0` = never; `checkForUpdates` **on**), Audit log (`auditQuestionText`, `auditClientDetails`; both off by default, personal data).
- The config schema is validated with `zod`; if there is a wrong machine setting, the backend does not start.
- `RAG_SAMPLE_COLLECTION` (default `true`, a machine setting): if the registry has never had a collection, at the first start a "Sample documents" collection is created, the files in `data/sample` (`/app/samples` in the image) are copied into its folder as if they had been uploaded, and it is indexed ([src/samples/sampleCollection.ts](../src/samples/sampleCollection.ts)). Because deleted collections stay in the archive, this happens only once. It is the collection a new user tries RAGStation on, so **every optional per-collection feature is switched on in it**, named in the code and not left to the server's defaults for new collections: `ocr` with `ocrLanguages` `["eng"]` (the language of every bundled sample), `hybridSearch`, `neighbourPassages`, MMR diversity (`mmr`) and the built-in reranker (`rerankModel`, `rerankCandidates`). None of them needs a manual step: the embedding model and the OCR language data are downloaded during the index job, and a search that comes before the rerank model is downloaded keeps the vector order and reports the reranker as skipped ([src/reranking/builtinReranker.ts](../src/reranking/builtinReranker.ts)). The files of `data/sample` cover every format in `FILE_FORMATS` (the JPEG and `.htm` endings through their PNG and `.html` twins); the two only OCR reads are `scanned-field-note-ocr.pdf` (a page that is one image, with no text layer) and `photo-whiteboard-ocr.png`, generated by [scripts/make-sample-documents.ts](../scripts/make-sample-documents.ts) and read for real by [test/integration/ocr.real.test.ts](../test/integration/ocr.real.test.ts). Other collections keep the defaults: OCR is off for them.
- Embedding services: `openai-compatible` collections choose a connection that belongs to the tenant (`embedding_services`: name, base URL, API key) (`embeddingServiceId`). Connections are added only in the admin panel ("Embedding services") or with `/v1/admin/embedding-services`, and need no restart; the keys are kept in plain text in the registry and are never returned by the API. There is no "server" service that comes from `.env`; the list shows only a read-only `builtin` entry for visibility (models + collection count) and the saved services. A new collection that names no service uses the built-in model; an `openai-compatible` collection that names no service gets the tenant's only service (`400` if there are several, `422 EMBEDDING_PROVIDER_NOT_CONFIGURED` if there is none). A deleted service never falls back to another service ([src/embeddings/services.ts](../src/embeddings/services.ts)).
- Document source: the documents of each collection are in its own folder (`data/collections/<id>`). The folder is worked out from the id (`collectionFolder`), is not stored in the registry and cannot be given by a client; documents are uploaded, listed and deleted with the admin API (`/v1/admin/collections/:id/files`, [src/documents/collectionFiles.ts](../src/documents/collectionFiles.ts)). The first "folder collection" (`sourcePath`) that read another folder on the server was removed: it let a tenant index and read through search any readable folder on the server (including another tenant's) and it was impractical in Docker. Folder sources bring the feature back with the boundary kept (see "Folder sources" in 5.5). The setting `maxUploadFileSizeMb` (default 50) is the per-file upload limit. An uploaded document becomes searchable with re-indexing; the chunks of a deleted document are deleted at once from the active physical collection (by `metadata.sourcePath`), so a delete needs no re-indexing.

Thanks to this layer, the system becomes adjustable in a visible and verifiable way in the repo for these decisions:

- machine: server port, the vector database and its address, registry path, model folder, thread count of the built-in model, sample collection, root of the server folders (`.env`)
- chunking and retrieval defaults for new collections, distance metric (panel)
- public address and the access key requirement (panel)
- queue wait time, index jobs at once, requests per minute, step timeout (panel)
- upload size limit (panel)
- answer parameters: `temperature`, `maxTokens`, `maxContextTokens` (panel)
- retention time of old indexes and retention time of logs (panel)
- what the audit log keeps about users: question text, addresses and browsers (panel, off by default); the proxy that names the client address (`RAG_TRUST_PROXY`, `.env`)
- `maxParallelRequests` per service (the own setting of embedding and chat services)
- embedding services, chat services and the tenant's chat choice (panel)

The default embedding for new collections is the built-in model; each collection keeps its own `embeddingProvider` / `embeddingModel` values, so changing a service or a setting does not affect existing collections by itself. The Docker stack does not include Ollama (backend + Chroma); the `./models` volume is used for the built-in model. First-run setup is not done with an onboarding CLI but in the panel: the server writes the setup code while there is no user, the first admin is created from the browser, and then embedding/chat services are added if wanted.

This is the right separation for a backend architecture: what belongs to the machine and what belongs to the operation are kept apart.

## 6. Query flow: runtime request lifecycle

When a client calls `POST /v1/rag/collections/:collectionId/query`, this chain of events runs in this repo:

1. The request context middleware produces `requestId`, `tenantId` and `userId`.
2. The access layer (`ragAccess`) handles the `Authorization: Bearer rsk_...` key and CORS: the key decides the tenant, other collections become 404; this layer runs before the request log, the body parser and the rate limiter.
3. The operational HTTP logger follows the request to write a structured event at the end of the response.
4. Express parses the JSON body.
5. The central rate limiter limits query/retrieve/reindex requests: with the `tenantId:userId:collectionId:operation` key for requests without a key, and with a single bucket per key for requests with an access key (including read requests, with the key's own limit); when exceeded, `429 RATE_LIMIT_EXCEEDED` is returned.
6. Zod validates that the `question` field is a non-empty string (otherwise `400 INVALID_REQUEST_BODY`).
7. `resolveReadableCollection` checks registry + tenant + active physical + vector store readability.
8. If the collection is visible but not authorized, `403 COLLECTION_FORBIDDEN`; if it does not exist at all, `404 COLLECTION_NOT_FOUND` is returned.
9. If the tenant's chat LLM is not chosen, the request ends here with `503 CHAT_NOT_CONFIGURED` (after the body validation and the collection resolution).
10. `answerQuestion(question, { collectionName, retrievalK, embeddingProvider, embeddingModel, ... })` is called with the collection's active embedding pair.
11. The adapter's readability check (`assertReadable`), the question embedding (`embedQuery`) and `similaritySearchVectorWithScore(queryVector, k)` run under timeout/abort protection. Embedding errors are classified as `EMBEDDING_PROVIDER_NOT_CONFIGURED` / `EMBEDDING_PROVIDER_UNREACHABLE` / `EMBEDDING_PROVIDER_ERROR` / `EMBEDDING_DIMENSION_MISMATCH`. When the collection has hybrid search, the keyword search runs here too and the two rankings are merged before the next step ([how](#hybrid-search)).
12. The chunks are sorted by the `distanceScore` field (with hybrid search: in fused order) and the ones above the collection threshold are removed.
13. If no chunk is left, a `422 NO_RELEVANT_CONTEXT` error is returned.
14. When the collection has neighbouring passages on, the chunks around each chunk kept are loaded from the vector store and joined into the context, nearest first, while the budget allows ([how](#neighbouring-passages)); `sources` in the response stays the chunks found and `context` carries the joined passages. `/retrieve` does the same after its own step 12.
15. The chunks are joined in the prompt (if the `maxContextTokens` setting is filled, as many as fit this budget).
16. The question + system prompt are given to the tenant's chat LLM through `ChatOpenAICompletions`; if the chat service's `maxParallelRequests` limit is exceeded, the request waits in RAGStation's queue.
17. The model answer is received and an empty answer / the no-answer signal is validated by the backend.
18. If successful, the JSON answer `{ answer, distanceScoreThreshold, thresholdLeftOut, nearestLeftOutDistance?, sources, context?, neighbours?, mmr?, rerank?, keyword?, files?, embeddingServiceId?, collectionId, collectionDisplayName, activeVersion, chatModel, chatServiceId, embeddingProvider, embeddingModel, timings }` is returned; if not, a typed error is produced (chat API errors `CHAT_PROVIDER_UNREACHABLE` / `CHAT_PROVIDER_ERROR`).

In this flow the job of the backend is to set up a context contract between retrieval and the LLM.

## 7. Indexing flow: data ingestion lifecycle

When the indexing command runs, this chain of events happens in this repo:

1. The admin API or the CLI writes a new index job to the registry in the `queued` state.
2. `IndexJobRunner` picks up the job in the background and sets the state to `running`.
3. A versioned target physical collection is chosen for the job and recorded as `building` in the `physical_collections` table.
4. The data source is read, the documents are parsed and split into chunks.
5. `collectionId`, `collectionVersion`, `physicalCollection` are added to the chunk metadata.
6. The new physical collection is created in the vector store with the configuration in the registry and the chunks are written to this collection.
7. If the build succeeds, the active pointer swap is done inside a registry transaction.
8. If there is a previous active physical collection, it is moved to the `delete_pending` state and `delete_after` is assigned.
9. At startup and in due cleanup calls, expired `delete_pending`/`cleanup_failed` records are deleted from the vector store and moved to the `deleted` state. After a successful delete `deleted_at` is written and `cleanup_error` is cleared. If the vector store reports the collection as missing, this counts as idempotent success. `building`, `active`, `retired`, `deleted` and `failed_build` records do not enter the due cleanup list.

What this flow means in the backend architecture:

- No expensive document preparation is done at query time.
- The retrieval layer works over embeddings that are already prepared.
- If there is an old active version during a rebuild, the query side stays uninterrupted.

## 8. File-based architecture mapping

### [src/app.ts](../src/app.ts)

Role:

- Express middleware and router composition
- the `/health` and registry-aware `/ready` endpoints, and the `/openapi.yaml` route that answers this API's own description
- wiring the admin and rag routers

Architectural reading:

- This file is the real owner of the HTTP surface.
- `src/server.ts` is the bootstrap, and `src/app.ts` is the application composition boundary.

### [src/server.ts](../src/server.ts)

Role:

- Backend entrypoint
- SQLite registry bootstrap
- startup stale job recovery
- triggering due cleanup
- job runner wiring
- HTTP listen

Architectural reading:

- This file is not a controller layer; it is a bootstrap layer.
- It is the right separation that it gathers the operational startup behaviors (`failStaleJobs`, due cleanup, runner wiring) in one place.
- Startup maintenance is started fire-and-forget after `listen`, and error logs do not stop the server start. The `startupMaintenancePromise` returned from `startServer()` can be awaited and drained before the registry is closed, in a controlled shutdown or in tests.

### [src/rag.ts](../src/rag.ts)

Role:

- Core RAG orchestration
- creating the vector store
- retrieval
- prompt assembly
- generation
- response shaping

Architectural reading:

- The real brain of the backend is here.
- The runtime heart of Vanilla RAG is gathered in this file.

### [src/index.ts](../src/index.ts)

Role:

- CLI entrypoint
- starting and running a registry-backed reindex job

Architectural reading:

- Separating the query path from the indexing path is right for the backend design.
- The CLI now behaves as an operator shortcut that uses the same registry/job rules instead of a destructive reset.

### [src/config.ts](../src/config.ts)

Role:

- runtime configuration
- reading the machine settings (`MACHINE_ENV`) from env and validation, the defaults of the panel settings (`SETTING_DEFAULTS`), the startup error for removed settings (`assertNoRemovedSettings`)

Architectural reading:

- Centralizing the configuration makes backend maintenance easier.

### [docker-compose.yml](../docker-compose.yml)

Role:

- To bring Chroma and the backend up together, and (only with `--profile pgvector`, `--profile qdrant`, `--profile weaviate` or `--profile opensearch`) one optional vector database service, so `docker compose up -d` is unchanged. For the backend, the ready-made `ghcr.io/kmkarakaya/ragstation` image that GitHub Actions ([.github/workflows/ci.yml](../.github/workflows/ci.yml)) publishes after the tests pass is pulled (`latest` is the newest release, `edge` the main branch); this way the compose file works on its own (without cloning the repo). `docker compose up -d --build` builds from the working copy.
- To mount the `./data` and `./models` folders (there is no config folder).

Architectural reading:

- The vector store is positioned as an external service.
- This keeps the backend application and the stateful retrieval storage apart.

Persistence note:

- Docker Compose bind-mounts the vector database's data to a folder in the repo root: `chroma_data/` for Chroma, `pgvector_data/`, `qdrant_data/`, `weaviate_data/` or `opensearch_data/` for the database an optional profile starts. OpenSearch runs as uid/gid 1000, so a one-shot `opensearch-init` service gives its bind-mounted folder to that uid before the database starts (Linux Docker creates a missing host folder root-owned).
- The persistent data directory inside each container is `/data` (Chroma), `/var/lib/postgresql/data` (pgvector), `/qdrant/storage` (Qdrant), `/var/lib/weaviate` (Weaviate) or `/usr/share/opensearch/data` (OpenSearch).
- None of those folders is added to Git; the indexed vector store stays as local operational state.

### [package.json](../package.json)

Role:

- development commands
- build commands
- defining the backend dependencies

Architectural reading:

- The `dev`, `index`, `build`, `start` scripts make the Vanilla RAG backend lifecycle clear.

## 9. Working model and operational modes

This repo has three different operational modes:

### 9.1 Development server

Goal:

- to bring up the local backend

Command:

- `npm run dev`

Behavior:

- `src/server.ts` runs directly with `tsx`.

### 9.2 Offline index build

Goal:

- to load the data source into the vector store

Command:

- `npm run index`

Behavior:

- `src/index.ts` runs the registry-backed reindex flow that takes a collection ID; the active physical collection is not deleted in place.

### 9.3 Production-like start

Goal:

- to run with compiled JS artifacts

Commands:

- `npm run build`
- `npm run start`

Behavior:

- TypeScript is compiled under `dist/`.
- Node brings up the backend through the compiled `server.js`.

## 10. Vanilla RAG points implemented in this repo

We can say that the basic backend points below are implemented:

### 10.1 Implemented

- There is an HTTP-based backend entrypoint.
- There is request validation.
- There is config-based runtime tuning.
- There is a separate indexing pipeline.
- There is chunking.
- There is embedding.
- There is vector retrieval through the vector store adapter.
- There is optional, provider-independent LLM generation (any OpenAI-compatible chat API; retrieve-only if there is no chat LLM).
- There is including the retrieved sources in the API response.
- There is timeout/abort hardening for vector store readability/vector search and chat LLM generation across the query path.
- There is structured operational logging.

For this reason the system falls into the class of "a Vanilla RAG that works as a backend".

## 11. Vanilla RAG backend points that are still not implemented or are missing

This part is especially important, because the difference between theory and the repo shows here.

### 11.1 The evaluation loop measures retrieval, not answers

For a Vanilla RAG backend to be considered solid in practice, this question must be answered:

"Does the system produce correct retrieval and reasonable answer quality?"

The retrieval half of it has an answer. `npm run eval` ([scripts/eval.ts](../scripts/eval.ts)) loads and chunks every file of [test/eval/](../test/eval/) with the indexer's own functions, embeds the chunks and the questions of [test/eval/questions.json](../test/eval/questions.json) with the real built-in model **in this process** (no server, no Chroma, no HTTP) and reports hit@1, hit@5 (its default `k`) and MRR, whether the expected location fields came back and what the distance threshold removed. Its flags turn the retrieval settings it compares on and off (`--hybrid`, `--keyword-weight`, `--rerank`, `--mmr`, `--lambda`, `--neighbours`, `--chunk-size`, `--threshold`, `--embedding-model`, `--no-ocr`, `--no-files`, `--limit-to-expected`, and the rest in the file's own usage text), and they are how the measured numbers under [Hybrid search](#hybrid-search), [Neighbouring passages](#neighbouring-passages) and [Search within given documents](#search-within-given-documents) below were produced. `--mmr` is also how the MMR trade is measured: every run reports the mean pairwise cosine similarity of its first k, so the diversity a collection gains and the hits it costs are two numbers side by side. The rule for a change to ingestion, chunking or retrieval is to run it before and after and to put the two tables in the commit.

What it does not do is the rest of the question:

- it reads one corpus — a fictional handbook in every format — with the built-in model only, so it says nothing about a collection of your own documents (the evaluation endpoints below close that) or about another embedding model's ranking
- it measures retrieval, never a generated answer: no answer is produced and no answer quality is judged
- it is a script an operator runs, not part of `npm test` or of CI (it downloads the built-in model once), so no change is refused by it automatically

A collection of your own documents is evaluated over the API: it carries an evaluation question set and a run searches every question through the real retrieval path — with per-run overrides of the retrieval settings — and measures hit@1/hit@5/MRR, threshold calibration, what a live search would surface, correct rejections and timings (`/v1/admin/collections/:id/evaluation/...`, [docs/admin_api_endpoints.md](./admin_api_endpoints.md#evaluation); the code: [src/evaluation/](../src/evaluation/)). The hit rule is deliberately the one of `npm run eval`; what the run adds is that it measures the collection as deployed, active index and settings included, rather than a corpus rebuilt in one process. Each question is searched twice: deep and without the distance threshold, so that the ranking metrics are properties of the ordering and `hitWithinThreshold` can vary with the threshold; and as `/retrieve` would (`searchCollection`), for `hitVisible` and the correct rejections. The second search is not worked out from the first, because a live search applies the threshold before MMR and the reranker and sizes its hybrid and MMR candidate pools by k; it costs one more query embedding and search per question. A question whose search fails is recorded with its error and excluded from the shares; a run records the effective settings it ran with, and a running one can be cancelled. Its panel half (writing the questions there, comparing runs side by side) is planned ([roadmap.md](./roadmap.md#next)). It still measures retrieval, not answers.

Result:

- the architecture works
- retrieval quality is measured on one corpus with one model; answer quality is not measured at all

### 11.2 Test status

The repo has automated tests: unit tests under `test/` (config, registry, ingestion, embedding scheduler, indexing, settings, snippets...), endpoint/acceptance tests under `test/acceptance/` (`npm test`) and `test/integration/` tests that need a live Chroma (`npm run test:integration`). There is a separate, isolated load test for the concurrency behavior (`npm run test:load`).

What is missing is more about coverage and quality measurement:

- test coverage is not measured and reported
- no check of the test suite measures retrieval or generation quality: `npm run eval` measures retrieval quality but is a script an operator runs, and nothing measures the quality of a generated answer (see 11.1)

### 11.3 Retrieval observability status

In a Vanilla RAG backend at least this visibility is useful:

- scores
- source ids
- retrieval latency
- generation latency

In the repo, retrieval/generation latency is visible in two places: the query/retrieve responses always return the `timings` field (the queue, embedding, search and generation times); the structured operational logs carry `latencyMs` where the operation was measured — the field is optional on the event ([src/observability/logger.ts](../src/observability/logger.ts), `OperationalLogEvent.latencyMs?: number`), the request log and the index/cleanup/MCP steps set it, and an event that reports a start or a skip without a clock (`folder_scan` `started`, for one) leaves it out, stored as `null` (`latency_ms`).

### 11.4 There is a readiness layer, but it does not guarantee the real RAG flow one to one

The repo now has a separate readiness layer and it does these checks at two levels:

- `GET /ready` (system): whether the registry is reachable, whether the vector store is reachable (`dependencies.vectorStore`, whose `type` names the database in use), during a switch the previous database and how many collections are still in it (`dependencies.previousVectorStore`, never blocking), and the tenant's chat LLM (if chosen: whether the provider is reachable, whether the API key is accepted, whether the model is in the `GET /models` list). There is no default embedding; the embedding is not checked here.
- `GET /v1/rag/collections/:collectionId/ready` (collection): whether there is an active index, whether it is readable in the vector store (`vectorStoreReadable`), and whether the collection's own embedding is usable (`builtin`: whether the model is in the catalog and downloaded; `openai-compatible`: whether the service is configured and reachable, whether the API key is accepted, whether the model is in the `GET /models` list); if a chat LLM is chosen, its state is added too

This is an important maturity gain. But the current readiness layer still does not guarantee the real `POST /v1/rag/collections/:collectionId/query` flow one to one.

For example:

- The chat LLM check is a cost-free `GET /models` request; it does not run generation (so that no cost arises on every `/ready` call for paid APIs). There is no real generation smoke test.
- The embedding check does not run an embedding either: until the built-in model is downloaded at the first indexing, only a warning (`EMBEDDING_MODEL_NOT_DOWNLOADED`) is given, and a download/load error shows only during indexing or a query; embedding services are tried in the panel with "Test connection" (the free `GET /models`).
- Even if the model shows in the list, a real generation prompt that contains retrieved context can show different model behavior
- If the provider does not offer a model list, the model name cannot be verified (`CHAT_MODEL_UNVERIFIED`); a wrong model shows up in the first `/query` call as `CHAT_PROVIDER_ERROR`

So readiness is implemented; but if smoke tests closer to a real RAG call are added, operational confidence will increase further.

### 11.5 Full-data indexing

Every re-index indexes all supported files (the list is `uploads.extensions` in `GET /v1/admin/server-info`) in the collection's folder (including subfolders); there is no sample limit. If the folder does not exist or there is no indexable document, the job ends with a clear message that says "upload documents".

### 11.6 Incremental re-index

Every re-index builds a new physical collection, but by default it is incremental (`mode: "auto"`, [src/indexing/incremental.ts](../src/indexing/incremental.ts)): the chunks and vectors of files whose path and SHA-256 have not changed are copied from the active index, and only changed and new files are read and embedded. If the embedding (provider, model, service or its address), the chunk settings, the distance metric or the reading/chunking fingerprint changed, or if the active index is read incompletely, the job is fully rebuilt and the reason is written to the `fullReason` field; `mode: "full"` (`--full` in the CLI) redoes everything from scratch.

This means:

- When a single file changes, the re-index takes as long as that file + one vector store copy
- The result of copying is exactly the same as a full re-index (id, text, metadata, vector); the tests check this

The active collection is not deleted in place; all operations are built on a newly created versioned physical collection (a zero-downtime pointer swap), on success the pointer changes, and the old target is cleaned up automatically after `retiredIndexRetentionMinutes` (Settings > Housekeeping; default 60 min, minimum 5).

### 11.7 API hardening status

These backend features have largely been included in the system:

- request id (distributed from the app layer with `requestContext`)
- auth/tenant (admin sign-in is always on; one organisation, the `default` tenant)
- versioning (the `/v1` endpoints are active)
- structured logging (HTTP, query/retrieve, admin reindex/job, index build/job runner and cleanup flows use the same event shape)
- concurrency & backpressure (a scheduler per target for embeddings: queries first and merged, indexing jobs in turn, `maxParallelRequests` per service; a semaphore per chat service for generation; the wait is bounded by the queue wait time setting (`queueTimeoutMs`))
- payload limit (when the `1mb` JSON limit is exceeded, a proper `413` error is returned instead of HTML)
- request rate limiter (with the `tenantId:userId:collectionId:operation` key; for requests with an access key a single bucket per key, reads included; `429 RATE_LIMIT_EXCEEDED` when exceeded)
- timings contract (every retrieve/query response returns `timings`)

Admin auth works with built-in users (there is no external identity provider); public `/v1/rag` takes the tenant/user information from the access key or (if the key requirement is turned off) from the header-based request context. So rate limiting supports the tenant/user dimension, but authentication integration remains a separate production requirement.

## 12. Design trade-offs

This repo keeps many things simple on purpose. This is a deliberate design choice as much as a gap.

### Trade-off 1: Simplicity vs quality

Chosen path:

- direct similarity search

Gain:

- little code
- fast to understand
- easy to debug

Loss:

- limited retrieval precision

### Trade-off 2: One orchestrator file vs more separation

Chosen path:

- retrieval + prompt assembly + generation in the same file

Gain:

- easy to follow for Vanilla RAG

Loss:

- as it grows, a need to split into service layers arises

### Trade-off 3: Full reset index vs incremental updates

Chosen path:

- every re-index builds a new version (blue/green), but copies the unchanged files from the active version (incremental); if the eligibility conditions do not hold, it is fully rebuilt

Gain:

- a deterministic result (the incremental result is the same as a full re-index) and a short re-index on large collections

Loss:

- the eligibility rules (embedding, chunk settings, reading/chunking fingerprint) need maintenance; when the reading or chunking behavior changes for the same settings, `INDEX_FORMAT_VERSION` must be raised, while a setting-dependent reader behavior (OCR, or the JSON record mapping) belongs in the snapshot and the selective re-read rules

### Trade-off 4: Local model dependency vs portability

Chosen path:

- For embedding, by default the built-in ONNX model that runs inside the backend process (`builtin`); if wanted, per collection any OpenAI-compatible embedding API (`openai-compatible`: local Ollama `/v1`, LM Studio, vLLM or OpenAI)
- For generation, an optional, any OpenAI-compatible chat API (local Ollama `/v1` or a cloud provider)

Gain:

- ease of local development
- no external service is needed in the default setup: backend + Chroma is enough; no Ollama or SaaS dependency, the choice of chat LLM and external embedding is left to the user

Loss:

- the built-in model is downloaded at the first indexing (~346 MB), and because it runs on the CPU it is slower on large datasets than external services with a GPU
- a provider or model change requires the collection to be re-indexed

## 13. How should we read this architecture?

The most correct definition for this repo would be:

"This project is a Vanilla RAG backend implementation, written with TypeScript/Express, that uses LangChain + Chroma + a swappable embedding provider (by default the in-process built-in model or an OpenAI-compatible embedding API) and optionally an OpenAI-compatible chat LLM, for document-based question answering."

In this definition these claims are true:

- there is a backend
- there is retrieval
- there is generation
- there is indexing
- there is an API
- there is settings management

But these claims are not yet true:

- there is a measured quality assurance beyond the retrieval evaluations (see 11.1: retrieval on your own documents is measured over the API; answer quality is not measured)
- production hardening is complete
- test coverage has been measured and found sufficient (tests exist; coverage is not measured)
- mature retrieval observability exists

## 14. Conclusion

This repo has successfully set up the main architectural skeleton of a Vanilla RAG backend.
Almost all of the core components required in theory have a counterpart in the repo:

- source loading
- chunking
- embeddings
- vector storage
- retrieval
- prompt assembly
- generation
- HTTP serving

So the goal of "defining and implementing Vanilla RAG as a backend" has largely been achieved.

The remaining gaps are more about system maturity than about the core architecture:

- answer quality (retrieval quality is measured: `npm run eval` on the built-in corpus, and the evaluation endpoints on your own documents — see 11.1)
- measuring test coverage (tests exist; coverage measurement does not)
- richer retrieval (metadata filters, reranking, hybrid search, MMR diversity and neighbouring passages exist) and more file formats
- richer observability (metrics)

The planned features are listed in [roadmap.md](roadmap.md).

This distinction is important: the project is not at the "starting from nothing" level, it is at the "working baseline backend" level.
