# Public RAG API Reference

This file documents the endpoints that third-party user-facing frontends will usually call.

## Base Rules

- All current API routes are versioned.
- Public RAG routes live under `/v1/rag`.
- Health and root introspection routes live at `/`, `/health`, and `/ready`.
- Legacy `/rag/query` and `/rag/retrieve` endpoints intentionally return `404`.

## Request Headers

| Header | Required | Default if omitted | Purpose |
| --- | --- | --- | --- |
| `Authorization` | Yes by default (Settings: *Public API needs an access key*) | none | `Bearer <collection access key>`; then the key decides the tenant and the collection, see [Access keys](#access-keys-websites-and-cors) |
| `x-tenant-id` | No | `default` | Tenant scoping; used only while the server does not require an access key (ignored with a key) |
| `x-user-id` | No | `local-dev` | Per-user tracking and rate limiting; used only while the server does not require an access key (with a key the user is `access-key`, with an admin session it is the username, and the header is ignored) |
| `x-request-id` | No | Generated UUID | Traceability in logs and error responses; every response returns it in the `X-Request-Id` header |

## Access Keys, Websites And CORS

An app or a website uses a collection with a **collection access key**, created by an admin (admin panel: the collection's **Use in your app** tab, or `POST /v1/admin/collections/:collectionId/access-keys`). The same tab gives ready-to-use code (chat widget, JavaScript, curl, PowerShell, Python) from `GET /v1/admin/collections/:collectionId/snippets`.

Send the key as a bearer token (another `Authorization` scheme, such as a proxy's Basic auth, is not an access key and is ignored here):

```http
Authorization: Bearer rsk_...
```

- **Scope.** A key reads one collection: `GET /v1/rag/collections` lists only it, its detail, `ready`, `retrieve` and `query` work, and any other collection id is `404 COLLECTION_NOT_FOUND` (its existence is not revealed). The key decides the tenant; `x-tenant-id` and `x-user-id` are ignored.
- **Short readiness.** With a key, `GET /v1/rag/collections/:collectionId/ready` returns only `{ id, status, activeVersion, capabilities }`: enough to enable an app's buttons, without the model and service details.
- **No service details.** With a key, `retrieve` and `query` responses leave out `activeVersion`, `embeddingProvider`, `embeddingModel`, `embeddingServiceId`, `chatModel` and `chatServiceId` (anyone who opens a page that uses the key can read its answers). The answer, `sources`, `timings`, `collectionId` and `collectionDisplayName` stay. Requests without a key (the tenant's own clients) get every field.
- **Limit.** A key has its own request limit per minute (`maxRequestsPerMinute`), shared by everyone who uses it, for every route (reads included). Over it: `429 RATE_LIMIT_EXCEEDED` with `Retry-After`.
- **Publishable.** A web page that uses a key shows it to its visitors; this is expected. What protects the collection is the key's scope: one collection, read only, the websites allowed for it, its own limit. Deleting the key stops it at once.

**Web pages of other websites (CORS).** Browsers send an `Origin` header; the server compares it with its own address (the request's `Host`, or the *Public address* setting, `publicBaseUrl`, Settings > Apps & websites):

| Request | Result |
| --- | --- |
| A page of this server itself (admin panel, test frontend) | Works as before, no CORS headers needed |
| No `Origin` (curl, Python, server-side apps) | Only the key (if any) is checked |
| Another website, with a key whose `allowedOrigins` contain it (or `*`) | Allowed: `Access-Control-Allow-Origin` and `Access-Control-Expose-Headers` (`X-Request-Id`, `Retry-After`, `X-RateLimit-*`) are sent, also on errors such as `400` and `429` |
| Another website, with a key that does not allow it | `403 ACCESS_KEY_ORIGIN_NOT_ALLOWED` (readable by the page) |
| Another website, without a key | `403 ACCESS_KEY_REQUIRED` |

A preflight (`OPTIONS`) is answered with CORS headers only when it asks for the `Authorization` header. `Access-Control-Allow-Credentials` is never sent: cookies never cross websites. A file opened from disk has the origin `null`, which only `*` allows.

**Requiring a key.** By default (admin panel: Settings > Apps & websites > *Public API needs an access key*, on) every `/v1/rag` request needs a key or an admin session (the admin panel's Playground uses the session), else `401 ACCESS_KEY_REQUIRED`. `GET /ready` then returns only `{ status, ready, message }` without an admin session. With the setting off, requests without a key work with the `x-tenant-id` header, so anyone who can reach the server reads every collection; keep it on before a server is reachable from the internet. A change applies at once.

## System Endpoints

### `GET /`

Use this only for service introspection or local debugging.

Example response:

```json
{
  "name": "RAGStation",
  "version": "0.2.0",
  "status": "ok",
  "message": "Use the versioned multi-collection API under /v1/rag/collections.",
  "endpoints": {
    "health": "/health",
    "ready": "/ready",
    "adminCollections": "/v1/admin/collections",
    "collections": "/v1/rag/collections",
    "query": "/v1/rag/collections/:collectionId/query",
    "retrieve": "/v1/rag/collections/:collectionId/retrieve",
    "testFrontend": "/test-frontend/"
  }
}
```

### `GET /health`

Liveness probe. It does not validate downstream dependencies. `version` is the running RAGStation version (also on `GET /`).

Example response:

```json
{
  "status": "ok",
  "alive": true,
  "version": "0.2.0",
  "port": 3010,
  "uptimeSec": 123.45,
  "timestamp": "2026-06-27T20:00:00.000Z"
}
```

### `GET /ready`

Readiness probe and high-level dependency summary.

Query params:

- `details=true`
  Return the full readiness payload with checks, blockers, warnings, dependency detail, and aggregate operations diagnostics.
- `strict=true`
  Return `503` instead of `200` when the system is not fully ready.

Default summary response shape:

```json
{
  "status": "ok",
  "ready": true,
  "systemReadyFor": "query-and-index",
  "overallSummary": "System is ready to serve RAG queries and to index uploaded documents.",
  "retrieveReady": true,
  "queryEnabled": true,
  "queryReady": true,
  "indexReady": true,
  "retrieveSummary": "Ready to retrieve evidence.",
  "querySummary": "Ready to serve RAG queries.",
  "indexSummary": "Ready to index uploaded documents.",
  "blockerCodes": [],
  "warningCodes": [],
  "recommendedActions": [],
  "blockers": [],
  "warnings": [],
  "dependencies": {
    "registry": { "ok": true },
    "chroma": { "ok": true },
    "chat": { "ok": true, "configured": true }
  },
  "vectorStores": [
    { "id": "chroma", "kind": "chroma", "label": "Chroma", "reachable": true, "latencyMs": 3, "url": "http://127.0.0.1:8000", "activeCollections": 2 }
  ],
  "config": {
    "port": 3010,
    "chatModel": "gemma3:4b",
    "chatServiceId": "ollama-4f2a9c1b7e",
    "chatSource": "tenant",
    "chromaUrl": "http://127.0.0.1:8000"
  },
  "diagnostics": {
    "full": "GET /ready?details=true",
    "strictHttpStatus": "GET /ready?strict=true",
    "fullStrict": "GET /ready?details=true&strict=true"
  },
  "operations": {
    "observedAt": "2026-06-30T12:00:00.000Z",
    "collections": {
      "total": 7,
      "creating": 1,
      "indexing": 2,
      "ready": 2,
      "failed": 1,
      "archived": 1
    },
    "jobs": {
      "total": 5,
      "active": 2,
      "queued": 1,
      "running": 1,
      "terminal": 3,
      "succeeded": 1,
      "failed": 1,
      "cancelled": 1,
      "oldestActiveUpdatedAt": "2026-06-30T11:55:00.000Z",
      "oldestActiveAgeSec": 300,
      "newestFailureAt": "2026-06-30T11:59:30.000Z"
    },
    "physicalCollections": {
      "total": 6,
      "building": 1,
      "active": 1,
      "failedBuild": 1,
      "deletePending": 1,
      "cleanupFailed": 1,
      "deleted": 1,
      "cleanupBacklog": 2,
      "oldestDueDeleteAt": "2026-06-30T11:00:00.000Z"
    },
    "runtime": {
      "rateLimit": {
        "maxRequestsPerMinute": 60
      },
      "concurrency": {
        "queueTimeoutMs": 30000,
        "maxConcurrentIndexJobs": 2
      },
      "timeouts": {
        "readinessMs": 30000,
        "ragMs": 180000
      }
    }
  },
  "operationalAlerts": [
    {
      "code": "FAILED_JOBS_PRESENT",
      "severity": "warn",
      "message": "1 jobs have failed. Latest failure was observed at 2026-06-30T11:59:30.000Z."
    }
  ]
}
```

The example above has the optional chat LLM configured. The chat part of `/ready` is per tenant, because each tenant can choose its chat LLM (`PUT /v1/admin/chat-settings`). Which tenant depends on [requiring a key](#access-keys-websites-and-cors): while the setting is off, the `x-tenant-id` header decides (`default` when it is missing); with the default (on), an anonymous caller gets only `{ status, ready, message }` for the tenant `default`, and with an admin session the session's tenant is used. For that tenant, `config.chatSource` is `tenant` (its choice) or `none` (no choice), and `config.chatServiceId` / `config.chatModel` name the chat LLM that answers `/query`. If the tenant chose a chat service that no longer exists, `queryEnabled` is `true`, `queryReady` is `false` and the blocker is `CHAT_SERVICE_NOT_FOUND`.

Answer generation is optional: without a chat LLM (the shipped default) the backend is retrieve-only, and `/ready` reports it like this:

- `queryEnabled: false`, `queryReady: false`, `dependencies.chat: { "ok": false, "configured": false }`, `config.chatModel: null`, `config.chatServiceId: null`, `config.chatSource: "none"`.
- `querySummary` explains that `/query` is disabled because no chat LLM is configured.
- `systemReadyFor` is `retrieve-and-index` and `ready` is still `true`: `ready = retrieveReady && indexReady && (!queryEnabled || queryReady)`.
- The `CHAT_NOT_CONFIGURED` check in `GET /ready?details=true` has status `skip` and is non-blocking, so it appears in neither `blockerCodes` nor `warningCodes`.

`systemReadyFor` values: `query-and-index`, `retrieve-and-index`, `query`, `retrieve`, `index`, `neither`. `/ready` has no check of a default embedding: every collection has its own embedding, checked by `GET /v1/rag/collections/:collectionId/ready`, so a failing embedding service never changes the system report. With a chat LLM chosen but unreachable or misconfigured, `systemReadyFor` is `retrieve-and-index`, `queryReady` is `false`, and `ready` is `false`.

The chat LLM check is a free, cached (30 s per service) `GET {baseUrl}/models` request to the tenant's chat service, never a generation. Its readiness codes (capability `query` only) are listed under [collection readiness](#get-v1ragcollectionscollectionidready), plus `CHAT_NOT_CONFIGURED` as `skip` and `CHAT_MODEL_AVAILABLE` as `pass`. `GET /ready?details=true` returns `capabilities: { retrieve: { ready, message }, query: { enabled, ready, message }, index: { ready, message } }` and `dependencies.chat: { configured, baseUrl, model, reachable, authOk, modelListed, ok, latencyMs, httpStatus?, availableModels?, error? }` (`modelListed` is `true`, `false`, or `"unknown"`; the API key is never returned).

**Vector databases.** Every installed store (`RAG_VECTOR_STORES`, [configuration](./configuration.md#vector-databases)) is checked and listed in `vectorStores`: `id`, `kind`, `label`, `reachable`, `latencyMs`, `url` (its address with passwords and keys replaced by `***`; `null` when it has none) and `activeCollections` (the tenant's collections whose active index is in it). The Chroma store keeps the check codes `CHROMA_REACHABLE` / `CHROMA_UNREACHABLE` and the fields `config.chromaUrl` (summary), `chromaUrl`, `chromaLatencyMs` and `dependencies.chroma` (details); when Chroma is not installed, `chromaUrl` and `chromaLatencyMs` are `null` and `dependencies.chroma` is absent. Every other store reports `VECTOR_STORE_REACHABLE` / `VECTOR_STORE_UNREACHABLE` with `details.vectorStoreId`; the details payload also has `dependencies.vectorStores` (`[{ id, ok, latencyMs }]`). A store that cannot be reached is a **blocker** (retrieve, query and index) only when it holds active indexes of the tenant, or when it is the only store; otherwise it is a **warning**. Active indexes of the tenant in a store that is not installed (any more) are the blocker `VECTOR_STORE_NOT_INSTALLED` (retrieve and query) with `details.vectorStoreId` and `details.activeCollections`. On a new install without a database the list is empty, nothing is ready and the blocker is `NO_VECTOR_STORE`.

Embeddings are not part of `/ready` (there is no default embedding to check); each collection's embedding is checked by its collection `/ready` (`modelAvailability`; the check and its codes are described there; a passing check is `EMBEDDING_MODEL_READY`). The API key is never returned.

Use `/ready` for deployment, operations, and environment diagnostics (more in [operations.md](./operations.md#health-and-readiness)). `blockers` and `warnings` describe capability readiness, while `operationalAlerts` and `operations` provide aggregate queue, cleanup, and runtime context. For collection-specific frontend state, use `GET /v1/rag/collections/:collectionId/ready`.

## Public Collection DTO

Public collection list and detail responses use a sanitized DTO:

```json
{
  "id": "col_123",
  "displayName": "Tax Rulings 2026",
  "description": "Indexed rulings for user-facing search",
  "status": "ready",
  "indexedFileCount": 40,
  "chunkCount": 1200,
  "activeVersion": "v-2026-06-27",
  "vectorStoreId": "chroma",
  "activeVectorStoreId": "chroma",
  "updatedAt": "2026-06-27T20:00:00.000Z",
  "indexState": {
    "status": "synced",
    "reindexRequired": false,
    "activeSnapshot": {
      "distanceMetric": "cosine",
      "chunkSize": 1000,
      "chunkOverlap": 200,
      "embeddingProvider": "builtin",
      "embeddingModel": "onnx-community/embeddinggemma-2-ONNX",
      "embeddingServiceId": null,
      "vectorStoreId": "chroma",
      "embeddingDimensions": 768
    },
    "desiredSnapshot": {
      "distanceMetric": "cosine",
      "chunkSize": 1000,
      "chunkOverlap": 200,
      "embeddingProvider": "builtin",
      "embeddingModel": "onnx-community/embeddinggemma-2-ONNX",
      "embeddingServiceId": null,
      "vectorStoreId": "chroma"
    },
    "changedFields": [],
    "documentsChanged": false,
    "note": "The index matches the saved settings."
  },
  "readyUrl": "/v1/rag/collections/col_123/ready",
  "queryUrl": "/v1/rag/collections/col_123/query",
  "retrieveUrl": "/v1/rag/collections/col_123/retrieve"
}
```

Notes:

- Public DTOs do not expose top-level `tenantId`, `embeddingProvider`, `embeddingModel`, `activePhysicalCollection`, `activeEmbeddingProvider`, or `activeEmbeddingModel`.
- `indexState` snapshots include `embeddingProvider`, `embeddingModel` and `embeddingServiceId` (`null` for the built-in model): changing any of them in the admin configuration makes `indexState.status` `reindex_required` until a reindex completes. `indexState.documentsChanged` is `true` when documents were uploaded since the last successful index (this also makes the status `reindex_required`). `indexState.reasons` says why in machine-readable form: `no_active_index`, `settings_changed`, `documents_changed`, and `reading_improved` (this server version reads or splits documents better than the one that built the active index; re-index to use it, searches keep using the active index until then). It is empty when the collection is in sync.
- Collections have no chat model of their own: the optional chat LLM used by `/query` is chosen per tenant (see `GET /ready` and the admin chat settings).
- `vectorStoreId` is the vector database the next re-index builds in, `activeVectorStoreId` the one the searchable index is in (`null` before the first index); they differ after an admin moved the collection to another store, until the re-index that copies its vectors over.
- `description`, `indexedFileCount`, `chunkCount`, `activeVersion`, and `indexState` may be `null`.
- `indexedFileCount` is the number of files whose content is searchable (unsupported or unreadable files are not counted); it is `null` before the first index and for indexes built before the field existed, until the next reindex.
- `status` can be `creating`, `indexing`, `ready`, `failed`, or `archived`.
- If a collection has a real active indexed snapshot, `indexState.activeSnapshot` is typically present and should not be assumed to be `null`.

## Public Endpoints

### `GET /v1/rag/collections`

Returns all collections visible to the current tenant.

Example response:

```json
{
  "collections": [
    {
      "id": "col_123",
      "displayName": "Tax Rulings 2026",
      "description": "Indexed rulings for user-facing search",
      "status": "ready",
      "indexedFileCount": 40,
      "chunkCount": 1200,
      "activeVersion": "v-2026-06-27",
      "updatedAt": "2026-06-27T20:00:00.000Z",
      "indexState": {
        "status": "synced",
        "reindexRequired": false,
        "activeSnapshot": {
          "distanceMetric": "cosine",
          "chunkSize": 1000,
          "chunkOverlap": 200,
          "embeddingProvider": "builtin",
          "embeddingModel": "onnx-community/embeddinggemma-2-ONNX",
          "embeddingServiceId": null
        },
        "desiredSnapshot": {
          "distanceMetric": "cosine",
          "chunkSize": 1000,
          "chunkOverlap": 200,
          "embeddingProvider": "builtin",
          "embeddingModel": "onnx-community/embeddinggemma-2-ONNX",
          "embeddingServiceId": null
        },
        "changedFields": [],
        "documentsChanged": false,
        "note": "The index matches the saved settings."
      },
      "readyUrl": "/v1/rag/collections/col_123/ready",
      "queryUrl": "/v1/rag/collections/col_123/query",
      "retrieveUrl": "/v1/rag/collections/col_123/retrieve"
    }
  ]
}
```

### `GET /v1/rag/collections/:collectionId`

Returns the same public DTO for a single collection, wrapped in a `collection` field:

```json
{
  "collection": {
    "id": "col_123",
    "displayName": "..."
  }
}
```

Read the DTO from `body.collection`, not the top level. (The list endpoint uses `body.collections[]`.)

Use this when you already know the collection ID and want a point lookup.

### `GET /v1/rag/collections/:collectionId/ready`

This is the most important endpoint for frontend behavior. It tells the client whether the selected collection can currently:

- answer questions,
- retrieve source chunks,
- accept a reindex request.

Important:

- This endpoint can return `200 OK` even when `query` and `retrieve` are blocked.
- Use `capabilities`, `blockers`, and `warnings`, not the HTTP status, to decide which UI actions to enable.
- The public payload intentionally does not expose `activePhysicalCollection`.

Example: collection has no active physical collection yet, but a job is queued:

```json
{
  "id": "col_123",
  "status": "indexing",
  "hasActivePhysicalCollection": false,
  "activeVersion": null,
  "activeJob": {
    "id": "job_001",
    "status": "queued"
  },
  "vectorStore": null,
  "desiredVectorStoreId": "chroma",
  "chromaReadable": false,
  "chromaCount": null,
  "modelAvailability": {
    "embeddingProvider": "builtin",
    "embeddingModel": "onnx-community/embeddinggemma-2-ONNX",
    "embeddingModelAvailable": true,
    "chatModel": "gemma3:4b",
    "chatServiceId": "ollama-4f2a9c1b7e",
    "chatModelAvailable": true
  },
  "capabilities": {
    "query": false,
    "retrieve": false,
    "reindex": true
  },
  "blockers": [
    {
      "code": "COLLECTION_NO_ACTIVE_PHYSICAL_COLLECTION",
      "message": "No active physical collection exists yet. Index job job_001 is building the first one.",
      "recommendedAction": "Wait for the current indexing job to finish before changing settings or starting another re-index."
    }
  ],
  "warnings": [
    {
      "code": "COLLECTION_INDEX_JOB_ACTIVE",
      "message": "Index job job_001 is queued.",
      "recommendedAction": "Wait for the current indexing job to finish before changing settings or starting another re-index."
    }
  ],
  "recommendedActions": [
    "Wait for the current indexing job to finish before changing settings or starting another re-index."
  ]
}
```

Example: collection is rebuilding, but the previous active snapshot is still readable:

```json
{
  "id": "col_123",
  "status": "indexing",
  "hasActivePhysicalCollection": true,
  "activeVersion": "v-active-1",
  "activeJob": {
    "id": "job_001",
    "status": "queued"
  },
  "vectorStore": { "id": "chroma", "kind": "chroma", "label": "Chroma", "installed": true, "readable": true, "count": 42 },
  "desiredVectorStoreId": "chroma",
  "chromaReadable": true,
  "chromaCount": 42,
  "modelAvailability": {
    "embeddingProvider": "openai-compatible",
    "embeddingModel": "embed-collection-specific",
    "embeddingServiceId": "ollama-9a1c3e5d7b",
    "embeddingModelAvailable": true,
    "chatModel": "gemma3:4b",
    "chatServiceId": "ollama-4f2a9c1b7e",
    "chatModelAvailable": true,
    "desiredEmbeddingProvider": "builtin",
    "desiredEmbeddingModel": "onnx-community/embeddinggemma-2-ONNX"
  },
  "capabilities": {
    "query": true,
    "retrieve": true,
    "reindex": true
  },
  "blockers": [],
  "warnings": [
    {
      "code": "COLLECTION_INDEX_JOB_ACTIVE",
      "message": "Index job job_001 is queued.",
      "recommendedAction": "Wait for the current indexing job to finish before changing settings or starting another re-index."
    }
  ],
  "recommendedActions": [
    "Wait for the current indexing job to finish before changing settings or starting another re-index."
  ]
}
```

Embedding model nuance:

- `modelAvailability.embeddingProvider` / `modelAvailability.embeddingModel` (and, for an `openai-compatible` embedding, `modelAvailability.embeddingServiceId`, the embedding service connection; absent for the built-in model) are the embedding the active index was built with, which is what live reads use right now. A new collection that names no embedding starts on the default for new collections (the built-in model unless an admin chose another one); nothing changes an existing collection's embedding by itself.
- If `modelAvailability.desiredEmbeddingProvider` / `desiredEmbeddingModel` appear, the admin configuration was changed and a reindex is still needed before live reads switch to that future embedding. Both fields appear together whenever the saved provider, model or embedding service differs from the active one (so also when only the service differs). `modelAvailability.desiredEmbeddingServiceId` accompanies them when the saved configuration names an embedding service.
- This matters after an admin updates `embeddingProvider` or `embeddingModel` but before reindex completes.
- `embeddingModelAvailable` comes from a cheap check of the active pair that never runs an embedding: the built-in model catalog and whether the model is already in the `RAG_EMBEDDING_CACHE_DIR` folder for `builtin` (a not-yet-downloaded built-in model still counts as available; it downloads on first use), or the service's free, cached `GET {baseUrl}/models` for `openai-compatible`.

Vector store nuance:

- `vectorStore` is the store of the active index (`id`, `kind`, `label`, `installed`, `readable`, `count` chunks); `null` without an active index. `chromaReadable` and `chromaCount` are the same values under their old names (any store, not only Chroma).
- `desiredVectorStoreId` is the store the next re-index builds in. It differs from `vectorStore.id` after an admin moved the collection, until that re-index copies the stored vectors over; searches keep using `vectorStore` until then.

Chat model nuance:

- `modelAvailability.chatModel` / `chatServiceId` are the tenant's chat LLM (its choice), or `null` when there is none (retrieve-only). `chatModelAvailable` comes from the chat service check (`GET {baseUrl}/models`).
- `capabilities.query` is `true` only when `capabilities.retrieve` is `true`, a chat LLM is configured, and the provider check is ok. `capabilities.retrieve` never depends on the chat LLM.

Possible readiness codes (inside the `200 OK` payload — these are distinct from the HTTP error codes below):

- Blockers: `COLLECTION_NO_ACTIVE_PHYSICAL_COLLECTION`, `COLLECTION_ACTIVE_PHYSICAL_UNREADABLE`, `EMBEDDING_MODEL_UNSUPPORTED`, `EMBEDDING_PROVIDER_NOT_CONFIGURED`, `EMBEDDING_PROVIDER_UNREACHABLE`, `EMBEDDING_PROVIDER_AUTH_FAILED`, `EMBEDDING_MODEL_MISSING`, `CHAT_PROVIDER_UNREACHABLE`, `CHAT_PROVIDER_AUTH_FAILED`, `CHAT_MODEL_MISSING`, `CHAT_SERVICE_NOT_FOUND` (the chosen chat service is gone; the `CHAT_*` blockers only block `query`; `retrieve` stays available), `VECTOR_STORE_NOT_INSTALLED` (the active index, or the store the next re-index builds in, is in a vector store that is not installed on this server; for the latter `capabilities.reindex` is `false`).
- Warnings: `COLLECTION_INDEX_JOB_ACTIVE`, `EMBEDDING_MODEL_NOT_DOWNLOADED` (non-blocking: the built-in model is downloaded once on the first indexing), `EMBEDDING_MODEL_UNVERIFIED` (the embedding service does not list its models), `CHAT_NOT_CONFIGURED` (retrieve-only; `/query` is disabled), `CHAT_MODEL_UNVERIFIED` (the provider does not list its models).
Frontend rule:

- use `capabilities.query` and `capabilities.retrieve`,
- render `blockers`, `warnings`, and `recommendedActions`,
- do not guess based only on `status`.

### `POST /v1/rag/collections/:collectionId/retrieve`

Use this when the frontend should show raw retrieved evidence without generating an answer.

Request body:

```json
{
  "question": "Which rulings mention withholding tax?",
  "k": 5
}
```

Response body:

```json
{
  "question": "Which rulings mention withholding tax?",
  "k": 5,
  "sourceCount": 2,
  "distanceScoreThreshold": 0.42,
  "thresholdLeftOut": 3,
  "nearestLeftOutDistance": 0.47,
  "sources": [
    {
      "documentId": "doc-17",
      "sourcePath": "data/collections/history-1a2b3c4d5e/Canakkale.txt",
      "sourceType": "text",
      "chunkIndex": 0,
      "distanceScore": 0.18,
      "content": "Retrieved chunk text..."
    },
    {
      "documentId": "file:5c1d0e9a77b2:0",
      "sourcePath": "data/collections/history-1a2b3c4d5e/handbook.pdf",
      "sourceType": "pdf",
      "chunkIndex": 14,
      "distanceScore": 0.31,
      "content": "Retrieved chunk text...",
      "pageNumber": 2,
      "pageEnd": 3
    }
  ],
  "embeddingProvider": "builtin",
  "embeddingModel": "onnx-community/embeddinggemma-2-ONNX",
  "collectionId": "col_123",
  "collectionDisplayName": "Tax Rulings 2026",
  "activeVersion": "v-2026-06-27",
  "timings": { "queueMs": 0, "embeddingMs": 41, "searchMs": 12, "totalMs": 60 }
}
```

Notes:

- `timings` says where the time went; with `Accept: text/event-stream` the request reports its stages while it runs. See [Request stages and timings](#request-stages-and-timings).
- `k` is optional (1-50) and defaults to the collection's configured `retrievalK` (also at most 50). A larger value is `400 INVALID_REQUEST_BODY`.
- `sourceCount` equals `sources.length`.
- **What the distance threshold removed.** `thresholdLeftOut` (always present, in `retrieve` and `query`) counts the passages that would have been in the result but were farther than `distanceScoreThreshold`. That means the passages within the first `k`, or, when the collection has a reranker, within its candidate pool. With [hybrid search](#hybrid-search) "would have been in the result" is in fused order. Repeated texts are not counted. `0` means the threshold removed nothing. When it is above 0, `nearestLeftOutDistance` is the distance of the nearest passage that was left out: a threshold of at least this value brings one more passage back. A client can use these to tell "the threshold is too strict" from "the documents have nothing on this".
- **Neighbouring passages.** When the collection has them on, see [Neighbouring passages](#neighbouring-passages): the response also carries `context` (each passage found merged with the passages around it; give this to your own LLM when present) and `neighbours`; `sources` do not change.
- `retrieve.sources` is the threshold-filtered retrieval result set returned by the backend for evidence browsing. A passage whose text repeats a better-ranked one (for example the same document uploaded twice) is left out, and the next one takes its place, so the `k` results are not copies of each other.
- **Where a passage is in its file.** A source carries the location fields its format has, and no others:

  | Format | Fields |
  |---|---|
  | PDF | `pageNumber`, and `pageEnd` when the passage runs onto a later page |
  | PPTX | `slideNumber` (slide text and speaker notes), and `section`: the slide's title |
  | Markdown, DOCX, HTML | `section`: the headings above the passage, outermost first, joined with ` > ` (left out under no heading) |
  | CSV, XLSX | `rowStart`, `rowEnd` (1 = the first row after the header row); XLSX also `sheet` |
  | TXT, DOC | none |

  `GET /v1/admin/server-info` lists the formats and their location fields (`uploads.formats`). An index built by an earlier version has no location fields until the collection is re-indexed (its `indexState.reasons` then contains `reading_improved`).
- `sources[].sourcePath` of a collection that reads a server folder is relative to the server folders root (for example `hr/policies/leave.pdf`) and never an absolute path of the server; for uploaded documents it is the path under `data/collections/<id>`.
- `retrieve.embeddingProvider` / `retrieve.embeddingModel` are the effective embedding used for the retrieval request: always the pair the collection's active index was built with, never a default of the server.

### `POST /v1/rag/collections/:collectionId/query`

Use this when the frontend should return a grounded answer plus the supporting sources.

Answer generation is optional. It needs a chat LLM (any OpenAI-compatible chat completions API: Ollama `/v1`, LM Studio, vLLM, OpenAI, OpenRouter, ...): the tenant's choice (`PUT /v1/admin/chat-settings`, see the [admin API](./admin_api_endpoints.md#chat-services-and-the-chat-choice)). When there is none (the default), this endpoint returns `503 CHAT_NOT_CONFIGURED`; use `/retrieve` instead. The check comes after the body and the collection: a bad body (`400`) and collection errors (`403`, `404`, `503`) are reported first. Check `GET /ready` (`queryEnabled`) or `capabilities.query` in collection readiness before enabling a Query action.

Request body:

```json
{
  "question": "What is the withholding tax treatment in this case?"
}
```

Response body:

```json
{
  "answer": "The ruling states that withholding tax applies under the cited conditions.",
  "distanceScoreThreshold": 0.42,
  "thresholdLeftOut": 0,
  "sources": [
    {
      "documentId": "doc-17",
      "sourcePath": "data/collections/history-1a2b3c4d5e/Canakkale.txt",
      "sourceType": "text",
      "chunkIndex": 0,
      "distanceScore": 0.18,
      "content": "Retrieved chunk text..."
    }
  ],
  "embeddingProvider": "builtin",
  "embeddingModel": "onnx-community/embeddinggemma-2-ONNX",
  "chatModel": "gemma3:4b",
  "chatServiceId": "ollama-4f2a9c1b7e",
  "collectionId": "col_123",
  "collectionDisplayName": "Tax Rulings 2026",
  "activeVersion": "v-2026-06-27",
  "timings": { "queueMs": 0, "embeddingMs": 38, "searchMs": 11, "generationQueueMs": 0, "generationMs": 2310, "totalMs": 2372 }
}
```

Notes:

- `query` internally performs retrieval first.
- `query.sources` may be a subset of the broader retrieval result set because the backend trims context to fit generation limits. They carry the same location fields as retrieve sources, and the chat model sees each passage labelled with its file and location (page, slide, section, sheet and rows), so an answer can cite them.
- `query.embeddingProvider` / `query.embeddingModel` are the effective embedding (the collection's active pair) used to retrieve the grounding context.
- **Reranking.** When the collection has a reranker, see [Reranking](#reranking): each source may carry `rerankScore` and the response carries `rerank`.
- **Hybrid search.** When the collection has hybrid search, see [Hybrid search](#hybrid-search): each source may carry `keywordRank` and the response carries `keyword`. The chat model never sees them; it only gets the passages.
- **Neighbouring passages.** When the collection has them on, see [Neighbouring passages](#neighbouring-passages): the response carries `context` (what the chat model got: each passage found with the passages around it) and `neighbours`.
- `query.chatModel` / `query.chatServiceId` are the chat LLM that generated the answer.
- The answer is grounded only in the retrieved context. Its character (tone, length, format, language; by default the language of the question) follows the collection's **system prompt**, set by admins (collection default, else the tenant's default, else the built-in prompt). This API neither shows nor changes it, and there is no per-request prompt. A custom prompt that drops the no-answer signal makes a "no answer" undetectable: the model then answers in its own words instead of the `422` below. See [The system prompt of answers](./admin_api_endpoints.md#the-system-prompt-of-answers).
- The backend may return `422` even when the request is syntactically valid, because the model could not produce a grounded answer.

### Reranking

An admin can turn on a built-in reranker per collection ([Reranking](./admin_api_endpoints.md#reranking)). Then `retrieve` and `query` (JSON and `text/event-stream`) behave as follows; a collection without a reranker is unchanged and has none of these fields.

- How a search runs, for example with `k` 5 and `rerankCandidates` 10:
  1. The search fetches the 30 closest chunks (three times the larger of `k` and `rerankCandidates`, at most 150).
  2. Chunks beyond the distance threshold and repeated texts are left out.
  3. The first 10 of what is left go to the reranker. It reads each one together with the question and scores it from 0 to 1 (1 = best).
  4. They are sorted by that score, those under `rerankMinScore` (if set) are left out, and the best 5 are returned.

  So a passage the vector search ranked 6th to 10th can reach the top 5, but the reranker never sees a passage outside the first 10 or one the distance threshold removed. More candidates are slower (10 took about 0.6 s per search on a CPU). `rerankCandidates` below `k` counts as `k`. Each scored source carries `rerankScore` beside `distanceScore`; `query` gives the returned passages to the chat LLM as usual.
- The response carries `rerank`: `{ "model": "...", "applied": true, "candidates": 10 }`. When the reranker could not run, the search does **not** fail: the passages come back in vector order and `applied` is `false` with a `reason`: `model_loading` (downloading or loading), `busy` (waiting for the model longer than the setting `queueTimeoutMs`), `timeout` (scoring longer than the step timeout) or `failed` (the model raised an error). A client can show or ignore this.
- If the collection's `rerankMinScore` leaves no passage, the result is treated like a distance threshold that removes everything: no sources, and `query` answers with the no-answer `422`.
- `timings.rerankMs` and the `reranking` stage appear only for such collections.

### Hybrid search

Hybrid search is a switch per collection ([Hybrid search](./admin_api_endpoints.md#hybrid-search)): next to the vector search, the passages are also searched by keywords. **New collections have it on** unless the admin chose otherwise (the setting *Hybrid search*, New collections); collections created before it existed keep it off until an admin switches it on. With hybrid search on, `retrieve` and `query` (JSON and `text/event-stream`) behave as follows; a collection without hybrid search is unchanged and has none of these fields. A client that reads the response strictly should accept `keyword` and `keywordRank`.

- How a search runs, in order:
  1. The vector search finds the closest chunks and the keyword search (BM25 over the collection's keyword index) finds the chunks with any of the question's words, the best first. Both fetch the same number of candidates: three times `k` (or `rerankCandidates` with a reranker), at most 150.
  2. The two rankings are merged by weighted Reciprocal Rank Fusion (constant 60); the collection's `keywordWeight` says how much the keyword ranking counts (1 = as much as the vector ranking). A passage found by both rises.
  3. Repeated texts are left out.
  4. The distance threshold is applied to every passage, also those found only by keyword: each passage keeps its real vector distance (a passage the vector search already returned has it; only the ones found just by keyword are fetched from the vector store).
  5. The reranker, if the collection has one, scores the first `rerankCandidates` of what is left, as for [reranking](#reranking); "first" is in fused order here, and so is "vector order" when the reranker could not run.
  6. The best `k` are returned.
- The keyword search matches words without regard to case or accents (Turkish letters too: `ı` and `i`, `ş` and `s`, `ç` and `c`, `ğ` and `g`, `ö` and `o`, `ü` and `u`) and by prefix (words of 3 letters or digits or more), so "çalışan" finds "çalışanları". Words of one character are ignored, and at most 32 different words of a question are used. It searches each passage's text and its title, the same title the vector search sees (file name, sheet, section). It helps when a question contains an exact term such as a product code, an article number, a name or an abbreviation.
- The response carries `keyword`: `{ "applied": true, "matches": 12, "weight": 1 }`. `matches` is the number of passages the keyword search found among its candidates, before the merge (it fetches at most as many as the vector search, so this is not the number of all matching passages); `weight` is the effective `keywordWeight`. A source that was among the keyword matches carries `keywordRank` (1 = best keyword match) beside `distanceScore`.
- When the keyword search could not run, the search does **not** fail: the passages come back from the vector search alone and `applied` is `false` (with `matches` 0) and a `reason`: `keyword_index_missing` (the active index has no keyword index, for example because it was built before hybrid search; an incremental re-index builds it without embedding anything again), `no_terms` (the question had no word of 2 or more letters or digits) or `failed` (the keyword search hit an error; it is logged). A client can show or ignore this.
- `query` gives the returned passages to the chat LLM as usual: the chat model never sees `keyword` or `keywordRank`.
- `timings.keywordSearchMs` gives the keyword part (the keyword search, loading the passages only it found, the merge), next to `searchMs` for the vector search; it is there whenever hybrid search is on, also when the keyword search did not apply. There is no new stage in `text/event-stream` (`searching` covers both).

### Neighbouring passages

Neighbouring passages are a switch per collection ([Neighbouring passages](./admin_api_endpoints.md#neighbouring-passages)): each passage found is also returned together with the chunks just before and after it, in the same file, because an answer often continues across a chunk boundary. **New collections have it on** unless the admin chose otherwise (the setting *Neighbouring passages*, New collections); collections created before it existed keep it off until an admin switches it on. It applies at once, with no re-index. Both `retrieve` and `query` do this: `query` gives the result to the chat LLM, and an app that calls `retrieve` and uses its own LLM has the same chunk-boundary problem.

#### Terms

The response uses four terms:

- **chunk**: the raw unit a file is cut into when it is indexed, and what the vector store holds. Its `chunkIndex` is its position in the current index; one file's chunks are consecutive, but the numbers can change after a re-index, so do not store them as permanent ids.
- **passage found**: one entry of `sources` — a chunk as a search result, with its scores (`distanceScore`, and `keywordRank` / `rerankScore` when they apply).
- **neighbouring chunks**: the chunks within `neighbourWindow` before and after a passage found, in the same file. They are not search results: they get no scores, are not filtered by the distance threshold and do not count towards `k`.
- **context passage**: one entry of `context`: one or more passages found, merged with their neighbouring chunks into a run of consecutive chunks of one file (the overlapping text written once). It has no score and no `chunkIndex`; it has `chunkStart` and `chunkEnd` instead.

- `sources` do not change: they list the passages found, in the same order and number, and stay the citations. The result of neighbouring passages is the extra field `context`; **an app that gives passages to its own LLM should give it `context` (not `sources`) whenever the response has it.** In `query`, `context` is exactly what the chat model got.
- How it works: it is the last step. The search, the distance threshold, the reranker and `k` pick the passages found as before; neighbouring chunks do not count towards `k`, get no distance or rerank score and pass no threshold, they are only added around passages that passed every filter (in `query`, those left after the context cap). Then, for each passage found, the chunks up to `neighbourWindow` before and after it in the same file (default 1) are loaded from the vector store and added, nearest first and best passage first. Consecutive chunks are merged into one context passage, written without their overlap.
- `context` is an array, in the order of the best passage found in each, one item per context passage. An item has `sourcePath`, `sourceType`, `documentId`, `content` (the merged text), `chunkStart` and `chunkEnd` (the first and last `chunkIndex` of the context passage; equal when no neighbouring chunk was added; both absent for a source without `chunkIndex`), and the location fields of the format (for example `pageNumber` and `pageEnd`, see [where a passage is in its file](#post-v1ragcollectionscollectionidretrieve)). A merged block takes its page range and its row range from the chunks it covers (the first chunk's `pageNumber`/`rowStart`, the last one's `pageEnd`/`rowEnd`), and its `slideNumber`, `sheet` and `section` from its best passage found. `chunkIndex` 180 found with 179 and 181 added:

  ```json
  {
    "sourcePath": "data/collections/history-1a2b3c4d5e/handbook.pdf",
    "sourceType": "pdf",
    "documentId": "file:5c1d0e9a77b2:0",
    "chunkStart": 179,
    "chunkEnd": 181,
    "content": "The merged text of chunks 179, 180 and 181...",
    "pageNumber": 3,
    "pageEnd": 4
  }
  ```
- To see which context passage holds a source, a source whose passage was merged with others carries `contextChunkStart` and `contextChunkEnd`: the `chunkIndex` range of that context passage (the same as `chunkStart` and `chunkEnd` of its `context` item). They are absent when the passage stayed alone, and when the collection has neighbouring passages off or loading them failed.
- In `query` with the setting `maxContextTokens` the passages found come first: a neighbouring chunk is only added while there is room. Otherwise (and always in `retrieve`, which has no chat model) every neighbouring chunk is added: with k = 5 and neighbourWindow 1, up to 10 neighbouring chunks are added and the context holds at most 15 chunks.
- The response carries `neighbours`: `{ "applied": true, "window": 1, "added": 4 }` (`added` counts neighbouring chunks), only for a collection with neighbouring passages on. If loading them fails, the request does not fail: `retrieve` returns the passages found and `query` answers from them, there is no `context`, and `applied` is `false` with `reason: "fetch_failed"` (logged). A client can show or ignore this.
- `timings.neighboursMs` gives the loading time. There is no new stage in `text/event-stream`.
- A client that reads responses strictly should accept `context`, `neighbours` and `contextChunkStart`/`contextChunkEnd`.
- Benefit and cost: fewer "no answer" replies when an answer runs across a chunk boundary; a longer `context` (and, in `query`, a longer prompt: more tokens, slightly slower answers).

### Request stages and timings

Every `retrieve` and `query` response has `timings` (milliseconds), so a client can see where the time went:

| Field | Meaning |
| --- | --- |
| `queueMs` | Waiting before the query embedding started: the built-in model loading, or the model's queue (an indexing batch or other searches ahead) |
| `embeddingMs` | Embedding the question |
| `searchMs` | The vector search in Chroma |
| `keywordSearchMs` | The keyword search, loading the passages only it found and merging the two rankings; only when the collection has hybrid search ([Hybrid search](#hybrid-search)) |
| `rerankMs` | Scoring the passages with the reranker; only when the collection has one |
| `neighboursMs` | Loading the neighbouring passages; only when the collection has them on ([Neighbouring passages](#neighbouring-passages)) |
| `generationQueueMs` | `query` only: waiting in RAGStation's queue for the chat service (more requests than its `maxParallelRequests`) |
| `generationMs` | `query` only: generating the answer, as long as the LLM server takes (including any wait inside it) |
| `totalMs` | The whole request, from its arrival: the collection and readiness checks before these stages included |

The same `timings` are written to the operational log (`details.timings`).

**Stage stream.** Send `Accept: text/event-stream` to follow a request while it runs. The response is then Server-Sent Events (status `200`). It is the response of a POST with a JSON body, so a browser reads it with `fetch` and the response body's reader; `EventSource` cannot be used (it only sends GET, without a body):

```text
event: stage
data: {"stage":"queued","waitingFor":"indexing"}

event: stage
data: {"stage":"embedding"}

event: stage
data: {"stage":"searching"}

event: result
data: { ...the same body as the JSON response... }
```

- `stage` is `queued` (waiting before the query embedding starts), `embedding`, `searching`, `reranking` (scoring the passages; only when the collection has a reranker), `neighbours` (loading the neighbouring passages; only when the collection has them on), `generation_queued` (waiting for a chat LLM slot, `query` only) or `generating` (`query` only). Stages arrive in this order and only when they happen: a request that does not wait gets no `queued` event.
- `waitingFor` is only on `queued` / `generation_queued`: `indexing` (the embedding model is busy with an index job's batch), `other_requests` (other searches or answers hold the slots) or `model_loading` (the built-in model is loading; on its very first use it is also downloaded). It never names other collections or tenants.
- A client that disconnects, or a search that times out, leaves the queue: its search is never embedded (how searches are queued and merged: [concurrency.md](./concurrency.md#what-you-can-rely-on)).
- The last event is exactly one `result` (the JSON response body) or one `error` (the same error envelope as in JSON mode; its `status` field is the HTTP status the JSON mode would have used).
- Errors found before the work starts (invalid body, unknown or forbidden collection, collection not ready, `CHAT_NOT_CONFIGURED`) are normal HTTP errors in both modes.
- While a request waits, a comment line (`: keep-alive`) is sent every 15 s.
- Without the header nothing changes: one JSON response.

**Answers and the LLM.** Answer generation (`query`) runs on the LLM server you connect, which decides how many answers are generated at once and how fast. RAGStation queues the answers beyond the chat service's `maxParallelRequests` and reports that wait (`generation_queued`, `generationQueueMs`); waiting inside the LLM server counts as `generationMs`. The full statement is in [concurrency.md](./concurrency.md#query-and-the-llm); `GET /v1/admin/server-info` → `generation.note` returns it for clients to show.

**Queue timeout.** A request that waits longer than *Longest wait in a queue* in the embedding model's queue or for its chat service gets `503 MODEL_BACKPRESSURE` (see [Public Error Codes](#public-error-codes); the setting is in [configuration.md](./configuration.md#everything-else-the-admin-panel), what happens in a queue in [concurrency.md](./concurrency.md#what-you-can-rely-on) and [operations.md](./operations.md#concurrency-model)).

## Public Error Codes

| Code | HTTP status | Meaning |
| --- | --- | --- |
| `INVALID_REQUEST_BODY` | `400` or `413` | Bad JSON, payload too large, or schema mismatch |
| `COLLECTION_FORBIDDEN` | `403` | Collection exists but is not visible to the current tenant |
| `COLLECTION_NOT_FOUND` | `404` | Collection does not exist |
| `COLLECTION_NOT_READY` | `404` | Collection exists but has no active indexed version and is not indexing |
| `COLLECTION_INDEXING` | `503` | Collection is still indexing and has no active indexed version yet. `details`: `collectionId`, `jobStatus` (`queued` = waiting for a free index slot, or `running`) and `queuePosition` (`1` = next to start; `null` unless queued) |
| `NO_RELEVANT_CONTEXT` | `422` | Retrieval did not find acceptable chunks. `details` includes `thresholdLeftOut` and, when it is above 0, `nearestLeftOutDistance`; the message then names the nearest distance ("... The nearest passage was 1.34 away."), so a threshold that is too strict can be told from an empty topic |
| `ANSWER_NOT_IN_RETRIEVED_CONTEXT` | `422` | Chunks were retrieved but cannot support a grounded answer. `details` also carries `thresholdLeftOut` (and `nearestLeftOutDistance` when above 0) |
| `EMPTY_MODEL_RESPONSE` | `502` | Model returned an empty answer |
| `MODEL_BACKPRESSURE` | `503` | Timeout, overload, or a network/connection error reaching Chroma. After a queue timeout (a request waited longer than *Longest wait in a queue*, Settings > Load, default 30 s) it has a `Retry-After` header (seconds) and `details: { stage, waitedMs, retryAfterSeconds }` (`stage` is `queued` or `generation_queued`; `Retry-After` and `retryAfterSeconds` are the same value, 3 with the default 30 s). When a step stopped before it finished, `details.cause` says why: `step_timeout` (longer than Settings > Load > *Step timeout*) or `provider_timeout` (the model's service stopped it: its own timeout, or it closed the connection) |
| `CLIENT_CLOSED_REQUEST` | `499` | The client closed the connection before the answer was ready (a browser, proxy or tunnel gave up), `details.cause: "client_closed"`. Nothing reaches the client; it is what the log and the audit log record, so a slow model behind a proxy with a short timeout is easy to tell from a timeout of RAGStation's own |
| `EMBEDDING_PROVIDER_NOT_CONFIGURED` | `503` | The collection was indexed with the `openai-compatible` embedding provider, but its embedding service no longer exists |
| `EMBEDDING_PROVIDER_UNREACHABLE` | `503` | The embedding service could not be reached, or the built-in embedding model could not be downloaded or loaded |
| `EMBEDDING_PROVIDER_ERROR` | `502` | The embedding service returned an HTTP error (for example 401 bad API key, 404 unknown model, 429, 5xx). `details` includes `upstreamStatus`, `providerMessage` (API key redacted), `embeddingProvider`, `embeddingModel` |
| `EMBEDDING_DIMENSION_MISMATCH` | `409` | The query embedding has a different vector size than the collection's index. `details` includes `expectedDimensions` and `gotDimensions`; reindex the collection. When the index recorded its vector length, this is checked before the vector store is called |
| `CHAT_NOT_CONFIGURED` | `503` | `/query` only: the tenant has no chat LLM (retrieve-only), or the chat service it chose no longer exists (the message says which). No `Retry-After` header: this is a configuration state, not a transient error |
| `CHAT_PROVIDER_UNREACHABLE` | `503` | `/query` only: the chat LLM API could not be reached |
| `CHAT_PROVIDER_ERROR` | `502` | `/query` only: the chat LLM API returned an HTTP error (for example 401 bad API key, 404 unknown model, 429, 5xx). `details` includes `upstreamStatus`, `providerMessage` (API key redacted), `chatModel`, `embeddingModel` |
| `COLLECTION_STORAGE_INCONSISTENT` | `503` | Metadata and physical storage disagree |
| `VECTOR_STORE_NOT_INSTALLED` | `503` | The collection's active index is in a vector store that is not installed on this server any more (`details.vectorStoreId`); an operator adds it back to `RAG_VECTOR_STORES`, or moves the collection to an installed store and re-indexes it |
| `RATE_LIMIT_EXCEEDED` | `429` | Operation-specific rate limit hit, or the access key's own limit |
| `ACCESS_KEY_INVALID` | `401` | The `Authorization` header is not `Bearer <key>`, or the key does not exist (it may have been deleted) |
| `ACCESS_KEY_REQUIRED` | `401` / `403` | `401`: the server requires an access key (the default; Settings > Apps & websites) and the request has none (and no admin session). `403`: a page of another website sent no key. `details.origin` names the website |
| `ACCESS_KEY_ORIGIN_NOT_ALLOWED` | `403` | The key's `allowedOrigins` do not include the page's website. `details.origin` names it |
| `ROUTE_NOT_FOUND` | `404` | Wrong URL or legacy endpoint |
| `INTERNAL_ERROR` | `500` | Required backend dependency is missing or another internal failure occurred |

Example error envelope (`status` is the HTTP status, also inside a stream's `error` event):

```json
{
  "error": "Request failed",
  "code": "COLLECTION_FORBIDDEN",
  "message": "Collection access forbidden",
  "status": 403,
  "requestId": "req_123",
  "details": {
    "collectionId": "col_123"
  }
}
```

## Rate Limiting And Body Limits

- Successful and rejected query, retrieve, and reindex responses emit `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`. With an access key, every `/v1/rag` response does, against the key's own limit.
- When rate-limited, the backend returns `429 RATE_LIMIT_EXCEEDED` and a `Retry-After` header. What is counted and the setting that sets the limit: [operations.md](./operations.md#limits).
- JSON bodies larger than `1mb` are rejected with `413` and `code: INVALID_REQUEST_BODY`.

## Structured Validation Errors

- Error responses may include `requestId`. Preserve and log it.
- Schema-validation failures commonly include `details.issues`, especially on `INVALID_REQUEST_BODY`.
- Query/retrieve failures may also include the effective `embeddingProvider` / `embeddingModel` and (for query) the `chatModel` / `chatServiceId` in `details` for troubleshooting. The chat and embedding API keys are never included.
