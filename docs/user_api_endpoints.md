# Public RAG API Reference

This file documents the endpoints that third-party user-facing frontends will usually call.

## Base Rules

- All current API routes are versioned.
- Public RAG routes live under `/v1/rag`.
- Health and root introspection routes live at `/`, `/health`, `/ready`, and `/openapi.yaml`.
- Legacy `/rag/query` and `/rag/retrieve` endpoints intentionally return `404`.

## Request Headers

| Header | Required | Default if omitted | Purpose |
| --- | --- | --- | --- |
| `Authorization` | Yes by default (Settings: *Public API needs an access key*); always for the [MCP server](#mcp-server-post-v1ragmcp) | none | `Bearer <collection access key>`; then the key decides the tenant and the collection, see [Access keys](#access-keys-websites-and-cors) |
| `x-tenant-id` | No | `default` | Tenant scoping; used only while the server does not require an access key (ignored with a key) |
| `x-user-id` | No | `local-dev` | Per-user tracking and rate limiting; used only while the server does not require an access key (with a key the user is `access-key`, with an admin session it is the username, and the header is ignored) |
| `x-request-id` | No | Generated UUID | Traceability in logs and error responses; every response returns it in the `X-Request-Id` header |

## Access Keys, Websites And CORS

An app or a website uses a collection with a **collection access key**, created by an admin (admin panel: the collection's **Access keys** tab, or `POST /v1/admin/collections/:collectionId/access-keys`). Ready-to-use code (chat widget, JavaScript, curl, PowerShell, Python, and the setup of an AI assistant for the [MCP server](#mcp-server-post-v1ragmcp)) comes from `GET /v1/admin/collections/:collectionId/snippets`, in the collection's **Code samples** and **MCP** tabs.

Send the key as a bearer token (another `Authorization` scheme, such as a proxy's Basic auth, is not an access key and is ignored here):

```http
Authorization: Bearer rsk_...
```

- **A key reads whole documents.** With `ragstation_read_document_part` of the [MCP server](#mcp-server-post-v1ragmcp), the holder of a key can read every document of the collection that is in search from beginning to end, not only the passages a search finds. Give a key to a collection only when its holders may read all of it.
- **Scope.** A key reads one collection: `GET /v1/rag/collections` lists only it, its detail, `ready`, `retrieve`, `query` and the [MCP server](#mcp-server-post-v1ragmcp) work, and any other collection id is `404 COLLECTION_NOT_FOUND` (its existence is not revealed). The key decides the tenant; `x-tenant-id` and `x-user-id` are ignored.
- **Short readiness.** With a key, `GET /v1/rag/collections/:collectionId/ready` returns only `{ id, status, activeVersion, capabilities }`: enough to enable an app's buttons, without the model and service details.
- **No service details.** With a key, `retrieve` and `query` responses leave out `activeVersion`, `embeddingProvider`, `embeddingModel`, `embeddingServiceId`, `chatModel` and `chatServiceId` (anyone who opens a page that uses the key can read its answers). The answer, `sources`, `timings`, `collectionId` and `collectionDisplayName` stay. Requests without a key (the tenant's own clients) get every field.
- **Limit.** A key has its own request limit per minute (`maxRequestsPerMinute`), shared by everyone who uses it, for every route (reads included). Over it: `429 RATE_LIMIT_EXCEEDED` with `Retry-After`.
- **Publishable.** A web page that uses a key shows it to its visitors; this is expected. What protects the collection is the key's scope: one collection, read only, the websites allowed for it, its own limit. Deleting the key stops it at once.

**Web pages of other websites (CORS).** Browsers send an `Origin` header; the server compares it with its own address (the request's `Host`, or the *Public address* setting, `publicBaseUrl`, Settings > Apps & websites):

| Request | Result |
| --- | --- |
| A page of this server itself (the admin panel) | Works as before, no CORS headers needed |
| No `Origin` (curl, Python, server-side apps) | Only the key (if any) is checked |
| Another website, with a key whose `allowedOrigins` contain it (or `*`) | Allowed: `Access-Control-Allow-Origin` and `Access-Control-Expose-Headers` (`X-Request-Id`, `Retry-After`, `X-RateLimit-*`) are sent, also on errors such as `400` and `429` |
| Another website, with a key that does not allow it | `403 ACCESS_KEY_ORIGIN_NOT_ALLOWED` (readable by the page) |
| Another website, without a key | `403 ACCESS_KEY_REQUIRED` |

A preflight (`OPTIONS`) is answered with CORS headers only when it asks for the `Authorization` header. `Access-Control-Allow-Credentials` is never sent: cookies never cross websites. A file opened from disk has the origin `null`, which only `*` allows.

**Requiring a key.** By default (admin panel: Settings > Apps & websites > *Public API needs an access key*, on) every `/v1/rag` request needs a key or an admin session (the admin panel's Try it tab uses the session), else `401 ACCESS_KEY_REQUIRED`. `GET /ready` then returns only `{ status, ready, message }` without an admin session. With the setting off, requests without a key work with the `x-tenant-id` header, so anyone who can reach the server reads every collection; keep it on before a server is reachable from the internet. A change applies at once.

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
    "openapi": "/openapi.yaml",
    "adminCollections": "/v1/admin/collections",
    "collections": "/v1/rag/collections",
    "query": "/v1/rag/collections/:collectionId/query",
    "retrieve": "/v1/rag/collections/:collectionId/retrieve"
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
    "vectorStore": { "type": "chroma", "ok": true },
    "chat": { "ok": true, "configured": true }
  },
  "config": {
    "port": 3010,
    "chatModel": "gemma3:4b",
    "chatServiceId": "ollama-4f2a9c1b7e",
    "chatSource": "tenant",
    "vectorStoreUrl": "http://127.0.0.1:8000"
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

While the server switches vector databases (the machine setting `RAG_VECTOR_STORE_PREVIOUS`, [configuration.md](./configuration.md#switching-a-server-to-another-database)), `dependencies` also has `previousVectorStore: { type, ok, collectionsRemaining }` (with `?details=true` also its `url`, without a password, and `latencyMs` / `error`): the database switched from, which the collections not yet re-indexed are still searched in, and how many those are (0 = the switch is done). Its check is never blocking (`PREVIOUS_VECTOR_STORE_REACHABLE`, or the warnings `PREVIOUS_VECTOR_STORE_UNREACHABLE` and `PREVIOUS_VECTOR_STORE_UNUSED`). Without a switch the field is absent (`null` with `?details=true`). A collection still in the previous database answers `/retrieve` and `/query` as usual.

`systemReadyFor` values: `query-and-index`, `retrieve-and-index`, `query`, `retrieve`, `index`, `neither`. `/ready` has no check of a default embedding: every collection has its own embedding, checked by `GET /v1/rag/collections/:collectionId/ready`, so a failing embedding service never changes the system report. With a chat LLM chosen but unreachable or misconfigured, `systemReadyFor` is `retrieve-and-index`, `queryReady` is `false`, and `ready` is `false`.

The chat LLM check is a free, cached (30 s per service) `GET {baseUrl}/models` request to the tenant's chat service, never a generation. Its readiness codes (capability `query` only) are listed under [collection readiness](#get-v1ragcollectionscollectionidready), plus `CHAT_NOT_CONFIGURED` as `skip` and `CHAT_MODEL_AVAILABLE` as `pass`. `GET /ready?details=true` returns `capabilities: { retrieve: { ready, message }, query: { enabled, ready, message }, index: { ready, message } }` and `dependencies.chat: { configured, baseUrl, model, reachable, authOk, modelListed, ok, latencyMs, httpStatus?, availableModels?, error? }` (`modelListed` is `true`, `false`, or `"unknown"`; the API key is never returned).

Embeddings are not part of `/ready` (there is no default embedding to check); each collection's embedding is checked by its collection `/ready` (`modelAvailability`; the check and its codes are described there; a passing check is `EMBEDDING_MODEL_READY`). The API key is never returned.

Use `/ready` for deployment, operations, and environment diagnostics (more in [operations.md](./operations.md#health-and-readiness)). `blockers` and `warnings` describe capability readiness, while `operationalAlerts` and `operations` provide aggregate queue, cleanup, and runtime context. For collection-specific frontend state, use `GET /v1/rag/collections/:collectionId/ready`.

### `GET /openapi.yaml`

The OpenAPI description of this server's own API, as `application/yaml`. It is the `docs/openapi.yaml` that ships with the code — the same file [openapi.yaml](./openapi.yaml) in the repository, read from next to the server's code, so it is there the same way whether the server runs with `npm run dev`, with `npm start` after `npm run build`, or in the Docker image — and it is the file the route-coverage test keeps in step with the routes the code registers, so what it describes is what this server answers.

It is public, like `GET /`, `GET /health` and `GET /ready`: no access key and no admin session, whatever the *Public API needs an access key* setting says; the file discloses nothing the public repository does not. It is not rate limited and leaves no audit-log row, as those three do not. Like them it sends no CORS headers, so a page on another origin reads it through its own origin rather than straight from the server.

The file ships with the code, so its absence means a broken deployment; the route then answers `500 INTERNAL_ERROR`, without naming a path of the machine.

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
      "ocr": false,
      "ocrLanguages": null,
      "jsonMapping": {
        "textField": "text",
        "idField": "id",
        "metadataFields": null
      },
      "sourceFolder": null,
      "vectorStore": "chroma"
    },
    "desiredSnapshot": {
      "distanceMetric": "cosine",
      "chunkSize": 1000,
      "chunkOverlap": 200,
      "embeddingProvider": "builtin",
      "embeddingModel": "onnx-community/embeddinggemma-2-ONNX",
      "embeddingServiceId": null,
      "ocr": false,
      "ocrLanguages": null,
      "jsonMapping": {
        "textField": "text",
        "idField": "id",
        "metadataFields": null
      },
      "sourceFolder": null,
      "vectorStore": "chroma"
    },
    "changedFields": [],
    "documentsChanged": false,
    "reasons": [],
    "note": "The index matches the saved settings."
  },
  "readyUrl": "/v1/rag/collections/col_123/ready",
  "queryUrl": "/v1/rag/collections/col_123/query",
  "retrieveUrl": "/v1/rag/collections/col_123/retrieve"
}
```

Notes:

- Public DTOs do not expose top-level `tenantId`, `embeddingProvider`, `embeddingModel`, `activePhysicalCollection`, `activeEmbeddingProvider`, `activeEmbeddingModel`, or `jsonMapping`.
- `indexState` snapshots include `embeddingProvider`, `embeddingModel`, `embeddingServiceId` (`null` for the built-in model) and the other index-shaping settings such as `jsonMapping`: changing one of them in the admin configuration makes `indexState.status` `reindex_required` until a reindex completes. `indexState.documentsChanged` is `true` when documents were uploaded since the last successful index (this also makes the status `reindex_required`). `indexState.reasons` says why in machine-readable form: `no_active_index`, `settings_changed`, `documents_changed`, and `reading_improved` (this server version reads or splits documents better than the one that built the active index; re-index to use it, searches keep using the active index until then). It is empty when the collection is in sync. During a switch of vector databases `indexState.readsPreviousVectorStore` is present: `true` while the collection is still searched in the previous database (its `reasons` contain `settings_changed`, its `changedFields` `vectorStore`), `false` once it is in the server's own.
- Collections have no chat model of their own: the optional chat LLM used by `/query` is chosen per tenant (see `GET /ready` and the admin chat settings).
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
          "embeddingServiceId": null,
          "ocr": false,
          "ocrLanguages": null,
          "jsonMapping": {
            "textField": "text",
            "idField": "id",
            "metadataFields": null
          },
          "sourceFolder": null,
          "vectorStore": "chroma"
        },
        "desiredSnapshot": {
          "distanceMetric": "cosine",
          "chunkSize": 1000,
          "chunkOverlap": 200,
          "embeddingProvider": "builtin",
          "embeddingModel": "onnx-community/embeddinggemma-2-ONNX",
          "embeddingServiceId": null,
          "ocr": false,
          "ocrLanguages": null,
          "jsonMapping": {
            "textField": "text",
            "idField": "id",
            "metadataFields": null
          },
          "sourceFolder": null,
          "vectorStore": "chroma"
        },
        "changedFields": [],
        "documentsChanged": false,
        "reasons": [],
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
  "vectorStoreReadable": false,
  "vectorStoreChunkCount": null,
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
  "vectorStoreReadable": true,
  "vectorStoreChunkCount": 42,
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

- `modelAvailability.embeddingProvider` / `modelAvailability.embeddingModel` (and, for an `openai-compatible` embedding, `modelAvailability.embeddingServiceId`, the embedding service connection; absent for the built-in model) are the embedding the active index was built with, which is what live reads use right now. A new collection starts on the built-in model unless it names an embedding service; nothing changes an existing collection's embedding by itself.
- If `modelAvailability.desiredEmbeddingProvider` / `desiredEmbeddingModel` appear, the admin configuration was changed and a reindex is still needed before live reads switch to that future embedding. Both fields appear together whenever the saved provider, model or embedding service differs from the active one (so also when only the service differs). `modelAvailability.desiredEmbeddingServiceId` accompanies them when the saved configuration names an embedding service.
- This matters after an admin updates `embeddingProvider` or `embeddingModel` but before reindex completes.
- `embeddingModelAvailable` comes from a cheap check of the active pair that never runs an embedding: the built-in model catalog and whether the model is already in the `RAG_EMBEDDING_CACHE_DIR` folder for `builtin` (a not-yet-downloaded built-in model still counts as available; it downloads on first use), or the service's free, cached `GET {baseUrl}/models` for `openai-compatible`.

Chat model nuance:

- `modelAvailability.chatModel` / `chatServiceId` are the tenant's chat LLM (its choice), or `null` when there is none (retrieve-only). `chatModelAvailable` comes from the chat service check (`GET {baseUrl}/models`).
- `capabilities.query` is `true` only when `capabilities.retrieve` is `true`, a chat LLM is configured, and the provider check is ok. `capabilities.retrieve` never depends on the chat LLM.

Possible readiness codes (inside the `200 OK` payload — these are distinct from the HTTP error codes below):

- Blockers: `COLLECTION_NO_ACTIVE_PHYSICAL_COLLECTION`, `COLLECTION_ACTIVE_PHYSICAL_UNREADABLE`, `EMBEDDING_MODEL_UNSUPPORTED`, `EMBEDDING_PROVIDER_NOT_CONFIGURED`, `EMBEDDING_PROVIDER_UNREACHABLE`, `EMBEDDING_PROVIDER_AUTH_FAILED`, `EMBEDDING_MODEL_MISSING`, `CHAT_PROVIDER_UNREACHABLE`, `CHAT_PROVIDER_AUTH_FAILED`, `CHAT_MODEL_MISSING`, `CHAT_SERVICE_NOT_FOUND` (the chosen chat service is gone; the `CHAT_*` blockers only block `query`; `retrieve` stays available).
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
  | Markdown, DOCX, HTML, EPUB | `section`: the headings above the passage, outermost first, joined with ` > ` (left out under no heading) |
  | CSV, XLSX | `rowStart`, `rowEnd` (1 = the first row after the header row); XLSX also `sheet` |
  | JSON, JSON Lines | `recordId`: the record's configured id, or its 1-based array position / line number as a string when the record has none |
  | TXT, DOC, PNG, JPEG | none |

  `GET /v1/admin/server-info` lists the formats and their location fields (`uploads.formats`). An index built by an earlier version has no location fields until the collection is re-indexed (its `indexState.reasons` then contains `reading_improved`).
- **OCR provenance.** A passage read by OCR carries `ocr: true` and, when Tesseract reported it, `ocrConfidence` (0-100). In neighbouring-passage context a merged passage has them when any of its chunks came from OCR; the confidence is the lowest it carries.
- `sources[].sourcePath` of a collection that reads a server folder is relative to the server folders root (for example `hr/policies/leave.pdf`) and never an absolute path of the server; for uploaded documents it is the path under `data/collections/<id>`.
- `retrieve.embeddingProvider` / `retrieve.embeddingModel` are the effective embedding used for the retrieval request: always the pair the collection's active index was built with, never a default of the server.
- **Only some documents?** Send `files`: see [Retrieve within given documents](#retrieve-within-given-documents). The response then echoes the names it searched.
- **Only some of what the index stores?** Send `metadata` — by the records' fields, the place in the file, the file's kind or OCR: see [Retrieve by metadata](#retrieve-by-metadata).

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
- `query.sources` may be a subset of the broader retrieval result set because the backend trims context to fit generation limits. They carry the same location fields as retrieve sources, and the chat model sees each passage labelled with its file and location (page, slide, section, sheet and rows, or record id), so an answer can cite them.
- `query.embeddingProvider` / `query.embeddingModel` are the effective embedding (the collection's active pair) used to retrieve the grounding context.
- **Reranking.** When the collection has a reranker, see [Reranking](#reranking): each source may carry `rerankScore` and the response carries `rerank`.
- **Hybrid search.** When the collection has hybrid search, see [Hybrid search](#hybrid-search): each source may carry `keywordRank` and the response carries `keyword`. The chat model never sees them; it only gets the passages.
- **Neighbouring passages.** When the collection has them on, see [Neighbouring passages](#neighbouring-passages): the response carries `context` (what the chat model got: each passage found with the passages around it) and `neighbours`.
- `query.chatModel` / `query.chatServiceId` are the chat LLM that generated the answer.
- **Only some documents?** Send `files`: see [Retrieve within given documents](#retrieve-within-given-documents). The response then echoes the names the answer was grounded in.
- **Only some of what the index stores?** Send `metadata` — by the records' fields, the place in the file, the file's kind or OCR: see [Retrieve by metadata](#retrieve-by-metadata).
- The answer is grounded only in the retrieved context. Its character (tone, length, format, language; by default the language of the question) follows the collection's **system prompt**, set by admins (collection default, else the tenant's default, else the built-in prompt). This API neither shows nor changes it, and there is no per-request prompt. A custom prompt that drops the no-answer signal makes a "no answer" undetectable: the model then answers in its own words instead of the `422` below. See [The system prompt of answers](./admin_api_endpoints.md#the-system-prompt-of-answers).
- The backend may return `422` even when the request is syntactically valid, because the model could not produce a grounded answer.

### Retrieve within given documents

`POST /v1/rag/collections/:collectionId/retrieve` and `.../query` both take an optional `files` list: the search
reads only those documents. Without it the whole collection is searched, as before.

```json
{
  "question": "How many days of paid leave does the policy give?",
  "k": 5,
  "files": ["hr/policies/leave.pdf", "contract.pdf"]
}
```

A name ending in `/` is a folder: it stands for every document under it, recursively. Files and folders mix
freely:

```json
{
  "question": "What changed in the 2026 reports?",
  "k": 5,
  "files": ["reports/2026/", "contract.pdf"]
}
```

The answer echoes the names it searched (`"files": ["reports/2026/", "contract.pdf"]` — the entries as the
request gave them, not the documents a folder expanded to); the field is absent when the request named none. The
audit log's row of the request records them too (`details.files`), so an operator can tell a search of some
documents from a search of the whole collection.

- **A name is the one the collection's document list gives**: the name relative to the collection's own folder with
  `/` separators — just the file's name for an uploaded document, `hr/policies/leave.pdf` for a file in a sub-folder
  of a server folder. Admins read it from the collection's documents (`GET /v1/admin/collections/:id/files`, the
  panel's Documents tab); an AI assistant reads it from the `ragstation_list_documents` tool. The name of an
  uploaded document is also the last part of a search result's `sources[].sourcePath`.
- **A folder is every document under it, at any depth.** `reports/2026/` covers `reports/2026/q1.pdf` and
  `reports/2026/sub/q2.pdf`, and never `reports/2026-other/x.pdf` — the trailing slash is the boundary. Without
  the slash the same string is a file name, exactly as before. Files and folders overlap as you expect: a document
  named twice, or named and inside a named folder, is searched once. A folder the collection holds no document in
  (a wrong path, or a folder that is empty) is unknown, like a wrong file name — an empty scope must never become
  "every document". The root (`/`) is not a folder you can name: the whole collection is what leaving `files`
  out already means, so it is `400 INVALID_REQUEST_BODY`.
- **`k`, the distance threshold, the neighbouring passages, MMR diversity, the reranker and hybrid search behave as they do over
  the whole collection.** The limit is applied inside the vector database before the closest passages are taken
  (and in the keyword index of hybrid search), so `k` passages of the named documents come back, not `k` of the
  collection of which a few happen to be from the named documents.
- **At most `maxSearchFiles` documents** (admin panel: Apps & websites; default 20, at most 200). The limit counts
  the documents the search reads, not the entries typed: a folder counts every document under it, so a folder of
  more documents than the setting cannot be searched (raise the setting, or name fewer). More entries than the
  setting is `400 SEARCH_FILES_TOO_MANY` with `details: { maxSearchFiles, given }`; entries within it whose folders
  expand beyond it is the same code with `details: { maxSearchFiles, documents }` (the count they expand to). An
  empty list is `400 INVALID_REQUEST_BODY`: "these documents, none of them" is not "every document".
- **A name that is not in the collection is `400 SEARCH_FILES_NOT_FOUND`**, before the search runs, in JSON and
  streamed answers alike. `details.files` lists every unknown name with up to 3 similar names of the collection:

  ```json
  {
    "code": "SEARCH_FILES_NOT_FOUND",
    "message": "2 of the names in this request are not documents or folders of this collection. The closest names of the collection are in details.files.",
    "status": 400,
    "details": {
      "files": [
        { "name": "contarct.pdf", "suggestions": ["contract.pdf"] },
        { "name": "leave.pdf", "suggestions": ["hr/policies/leave.pdf"] }
      ]
    }
  }
  ```

  A suggestion is a small spelling difference, the same name in another letter case or with Turkish letters, a
  name whose sub-folder or extension was left out, or the folder the name belongs to with its trailing slash.
  When nothing in the collection is close, that name's `suggestions` is an empty list and the message points at
  the document list.
- **Chunks the index holds under another root are found, not answered with silence or an error.**
  A name is turned into a path of the collection's folder on this server; an index built under another root —
  Docker's `/app/...` read from a checkout or the reverse, a data folder that moved or whose parent folders were renamed, a data folder reached
  through a symlink — keeps the paths of the root it was built in, so this server's own filter finds none of those
  chunks. When a search of the named documents comes back empty, the server reads every distinct path the index does
  store — every one of them, however many chunks the index holds — and searches again on the union of this server's
  paths and the stored ones, so the named documents' chunks come back whatever root wrote them. A chunk found that
  way keeps the path the index stores for it and is cited by its file name (`contract.pdf`), not by a server path.
  A stored path is answered for a named document only when it is **that document's own**: its whole name, sitting
  directly inside the collection's folder (the collection's id for an upload collection, the server folder for a
  folder collection), under the part of the path that names the collection. So a collection that holds both
  `notes.md` and `hr/notes.md` is never answered for a search of `notes.md` with `hr/notes.md`'s passages — not
  under another root, and not under this server's own — and a search whose named documents have no chunk of their
  own comes back empty. Only when the index holds the documents' names under another root but none of their chunks
  is the answer:

  ```json
  {
    "code": "SEARCH_FILES_ROOT_MISMATCH",
    "message": "This collection's index holds the chunks of \"hr/policies/leave.pdf\" under the paths of the root the index was built in — another server, container or checkout of the same documents — which this server does not have, so a search here finds none of them. Re-index the collection: it writes those paths again.",
    "status": 409,
    "details": { "documents": 1, "files": ["hr/policies/leave.pdf"] }
  }
  ```

  `details.documents` counts all of them and `details.files` lists up to 20 names. The remedy is a re-index of the
  collection (a rebuild rewrites the paths). **A search that comes back empty for another reason** — nothing
  within the collection's distance threshold, for example — **is answered as it always was**; the read of stored
  paths and the second search happen only on an empty result, so a search that finds chunks never pays for it (the
  second search reads the union in batches of at most *Files per search* paths, so no database is ever handed a
  longer filter than a request may name). The read has the search's own time budget and no
  more: on an index too large to read that long the request keeps the empty answer it would have had, and it never
  fails because the check could not finish. The same root limitation still applies to deleting a document of such an
  index; the permanent fix (a root-independent name stored in each chunk) is planned in
  [the roadmap](./roadmap.md#later).

### Retrieve by metadata

`POST /v1/rag/collections/:collectionId/retrieve` and `.../query` both take an optional `metadata` object: the
search reads only the chunks whose metadata satisfies it. Two kinds of fields can be named:

- the **intrinsic fields** — what every chunk already carries about its place in its file, its file's kind and its
  OCR provenance, on every collection whatever its files are (the table below);
- the **record fields** of **JSON or JSON Lines files** — their records' primitive fields are copied into the
  chunks' metadata (the collection's JSON mapping says which ones).

Without `metadata` the whole collection is searched, as before. It combines freely with `files`: both apply, AND-ed. The MCP search tool's `metadata` argument is this same filter, with the same validation and the same errors ([MCP server](#mcp-server-post-v1ragmcp)).

```json
{
  "question": "What did Smith write about inflation?",
  "k": 5,
  "metadata": {
    "author": "Smith",
    "year": { "gte": 2020, "lt": 2024 },
    "kind": { "in": ["article", "paper"] }
  }
}
```

```json
{
  "question": "What does the manual say about calibration?",
  "k": 5,
  "metadata": {
    "sourceType": "pdf",
    "pageNumber": { "gte": 10, "lte": 20 }
  }
}
```

```json
{
  "question": "What do the current policies say about remote work?",
  "k": 5,
  "metadata": {
    "status": { "ne": "draft" },
    "kind": { "nin": ["archived", "superseded"] },
    "ocr": { "ne": true }
  }
}
```

The negations read as written: everything that is not a draft (including records with no `status` at all), none of
the archived kinds, and only passages no OCR touched.

#### The intrinsic fields

Every collection can be filtered by these, with no re-index — the fields are already stored with every chunk. A
field the collection's files do not produce matches nothing: `pageNumber` in a collection of plain text files, say
(**Weaviate** is the exception below — there a field no chunk of the collection carries fails the search instead of
answering empty, and with these fields that is easy to reach: `sheet` on a collection of PDFs). The type of each is
fixed, and a condition of the wrong type is refused (`400 INVALID_METADATA_FILTER`) rather than answered wrongly: a
range on a field that is not a number (the databases do not compare text or a boolean the same way) and a scalar of
a type the field never holds (`"pageNumber": "5"` — a number is never the text of one). A value of the right type
that the field can never hold is not refused: `"ocr": false` is accepted and matches nothing, as explained below.

| field | type | carried by | notes |
|---|---|---|---|
| `pageNumber` | number | PDF | the chunk's first page, 1-based |
| `pageEnd` | number | PDF | only on a chunk that spans a page break |
| `slideNumber` | number | PPTX | 1-based, in presentation order |
| `section` | string | Markdown, DOCX, PPTX, HTML, EPUB | the heading path, outermost first, joined with ` > ` — equality is of the whole path, there is no "contains" |
| `sheet` | string | XLSX | the sheet's name |
| `rowStart`, `rowEnd` | number | CSV, XLSX | the first and last data row of the chunk, 1 = the row after the header |
| `recordId` | string | JSON, JSON Lines | the record's id, or its position when it has none |
| `sourceType` | string | every chunk | `text`, `markdown`, `pdf`, `image`, `doc`, `docx`, `pptx`, `html`, `epub`, `csv`, `xlsx`, `json`, `jsonl` |
| `ocr` | boolean | chunks read by OCR | only ever stored as `true` — see below |
| `ocrConfidence` | number (0-100) | chunks read by OCR | the lowest confidence of the OCR'd pages the chunk touches |

Two honest limits of the OCR fields. `ocr` and `ocrConfidence` exist **only** on chunks that were read by OCR — a
chunk of a text layer carries neither — and `ocr` is only ever `true`, so `"ocr": false` is accepted but matches
nothing anywhere. "Only the passages that need no OCR" is the negation instead: because `ne` admits a chunk that
does not carry the field (see the operators below), `"ocr": { "ne": true }` reads exactly the chunks no OCR
touched. What else can be said: `"ocrConfidence": { "gte": 80 }` reads only well-recognised scans, and
`"ocr": true` only OCR'd passages. A collection with OCR switched off stores neither field at all, so the positive
forms match nothing there — and `"ocr": { "ne": true }` matches everything, which is the truth of that collection:
none of it was read by OCR.

A range on `pageNumber` is over each chunk's **first** page: `"only pages 10 to 20"` (`{"gte": 10, "lte": 20}`)
admits a chunk starting on page 20 and running onto 21, and not one starting on 9 and ending on 11 — chunks are
small, so the edge is a passage, not a chapter.

**A name that is both** — a JSON record with a field called `pageNumber` or `sourceType`, say: the intrinsic field
wins. The record's own field is still indexed under its hashed key, but no request can name it; rename it in the
records if it should be filterable.

- **A key is an intrinsic field's name or a field path of the records** — `pageNumber`, `sourceType`, or `author`,
  `year`, a nested field `author.name` — exactly as the table above and the JSON mapping name them; the hashed keys
  the record fields are stored under are the server's translation, never yours. A key that no chunk carries is not
  an error: it matches nothing, so the search answers empty (and a negation of one matches everything, since every
  chunk is absent-or-different). **One database differs:**
  on **Weaviate** a key that *no chunk of the collection* carries makes the search fail rather than answer empty,
  because Weaviate resolves a filter's names against the collection's schema and a name no document ever wrote is
  not in it. A key some chunk carries, filtered to a value none holds, answers empty there as everywhere.
- **A scalar is the equality shorthand** (`"author": "Smith"`); an object holds operators. `ne` is the negation of
  one scalar (`{"ne": "draft"}`). `in` takes a non-empty list of scalars — the stored value is one of them; `nin`
  is its negation. `gt`, `gte`, `lt`, `lte` are a numeric range, one bound or several (`{"gte": 2020, "lt": 2024}`),
  never mixed with the others in one condition. Values are strings, numbers or booleans and compare as what they
  are: the number `2022` does not match the text `"2022"`. **The negations are absent-or-different**: a chunk that
  does not carry the field satisfies `ne`/`nin` (everything is "not a draft" that was never marked one), while the
  positive operators ask for the field to be there. This is the one rule the five databases had to agree on before
  "not" could ship, and they do: Chroma, Qdrant, Weaviate and OpenSearch admit such a chunk on their own, pgvector's
  clauses are written to the same rule, and a shared test checks the rule against all five live databases. There is
  no separate existence test, on purpose: Chroma has no such operator, so one could not work the same everywhere —
  and the uses it would serve are exactly what the absent-or-different negations already serve.
- **A numeric range is exact where the collection holds the field as numbers, and not on two databases where it
  holds that field as text.** This is a record-field case: the intrinsic text fields refuse a range at validation,
  so it cannot arise there. `{"year": {"gte": 2020}}` on a field some records hold as `"2020"`: **Weaviate** refuses
  the query, so the search fails, and **OpenSearch** compares the values as text, so it also admits the chunks whose
  text sorts above `"2020"` — extra passages rather than an error. Chroma, Qdrant, pgvector and the in-memory store
  compare the value's type and admit nothing. Both differences are known and held by an integration test that fails
  if a database starts answering exactly; neither is fixed, because making them exact means reading the field's type
  before every filtered search.
- **Equality of a text value of several words is exact on four databases and a word match on Weaviate.** Chroma,
  pgvector, Qdrant and OpenSearch compare the value as it is. Weaviate indexes a text field by its words — case
  folded, order and separators lost — and equality there is "the value has every word of the filter's": probing
  `{"section": "Alpha > Beta"}` against a collection holding both that path and `Beta > Alpha` admits both, and a
  longer path such as `Alpha > Beta > Gamma` as well. A single-word value compares exactly there except for case, which Weaviate folds;
  numbers and booleans are exact on all five. Pinned by the same integration test; making it exact means
  re-indexing the collection into properties declared with whole-value tokenization, which is a design decision
  not yet taken.
- **A field held as numbers in some records and text in others is compared type-exactly on four databases and is
  a storage-model answer on the other two.** Records of one collection mixing types under one key (`{"m": 5}` in
  one, `{"m": "5"}` in another): Chroma, Qdrant, pgvector and the in-memory store keep every value as written and
  compare type-exactly, so `{"m": 5}` admits only the numeric rows. **OpenSearch** types the field once per
  collection, from the first document written: the text `"5"` then coerces to the number on the way in (both rows
  answer both equality probes), text that does not coerce fails its write, and an `in` list of the wrong type
  fails the search. **Weaviate** types the property likewise and refuses the minority-type writes at import, yet
  coerces a cross-type equality literal at query time, and errors a mixed-type `in` list. None of this is fixed:
  the type-exact stores are exact, the schema-typed stores are honestly strict, and records that mix types under
  one key are themselves the smell — the matrix is pinned by the same integration test so a silent change in any
  database surfaces. Lists as values are a separate matter: the filter's operators are scalar, and no database
  answers a scalar condition by list membership the same way — the filter is not for them.
- **The keys are AND-ed** — every condition must hold. At most 8 keys, at most 32 values in one
  `in` or `nin` list, string values of 1 to 512 characters and none holding a NUL, and numbers of no greater
  magnitude than 9007199254740991 (`Number.MAX_SAFE_INTEGER`); anything beyond, or a malformed condition, is
  `400 INVALID_METADATA_FILTER` whose message names the key and the reason. The bounds are not round numbers picked
  for tidiness: each one is a value the supported databases do not all answer the same way for — one of them fails
  the search on PostgreSQL, another on Weaviate, and a third is answered by Weaviate with *other* chunks — so the
  API refuses them. Everything the bounds leave is asked of live Chroma, pgvector, Qdrant, Weaviate and OpenSearch
  and compared with the reference matcher, and what is still answered differently is what the bullets above name —
  a numeric range over a text field, a multi-word text value on Weaviate, and one key held as numbers in some
  records and text in others — and a key no chunk carries, where Weaviate fails the search (see above). A refused value is refused wherever it can sit: as the
  shorthand, in an `in` or `nin` list and as a range bound alike.
- **`k`, the distance threshold, MMR diversity, the reranker and hybrid search behave as they do over the whole collection.** The
  conditions narrow the candidates inside the vector database before the closest passages are taken — exactly like
  `files` — so the result is the best `k` of the chunks that satisfy them, not the best `k` of the collection
  filtered afterwards. One honest edge: the keyword half of a hybrid search keeps no metadata in its own index, so
  its hits are checked when they are loaded — a narrow filter can then fuse *fewer* keyword hits than the limit
  rather than replacing them, never wrong ones.
- **A collection indexed before metadata filtering existed** (an OpenSearch one; the other vector databases filter
  what they already hold) answers `409 METADATA_FILTER_NEEDS_REINDEX` — re-index it and the filter works. The audit
  log's row of the request records the filter (`details.metadataFilter`), as it does `files`.

### MMR diversity

An operator or an admin can turn on MMR diversity per collection ([MMR diversity](./admin_api_endpoints.md#mmr-diversity)). The vector search often finds the best passage several times in near-identical chunks (overlapping neighbours, repeated paragraphs), and then the first `k` passages say little more than the first one. Maximal Marginal Relevance re-picks the candidates the search already fetched, so the first `k` are not near-copies of one passage. Both `retrieve` and `query` do it. It applies at once, with no re-index; a collection without it is unchanged and has none of these fields. A client that reads the response strictly should accept `mmr`.

- How a search runs, for example with `k` 5:
  1. The search fetches the 15 closest chunks (three times `k`, or three times `rerankCandidates` with a reranker, at most 150) and leaves out repeated texts and chunks beyond the distance threshold, as it always did.
  2. The candidates' own vectors are read back from the vector store (one read; nothing is embedded again) and the passages are re-picked by Maximal Marginal Relevance: the first pick is the question's closest passage, and every next pick is the best trade-off of closeness to the question against resemblance to the passages already picked. `mmrLambda` is that trade-off: 1 keeps the vector order (only relevance counts), 0 only counts diversity, and null is the default 0.5.
  3. Without a reranker the picks are the `k` passages, in pick order. With a reranker the picks are the `rerankCandidates` passages it scores — so it orders a varied pool instead of variations of one passage, and its best-first order decides the result as before.
- The response carries `mmr`: `{ "applied": true, "lambda": 0.5, "candidates": 15, "selected": 5 }` — how many passages the pool held and how many of them were picked. When the re-picking could not run (the candidates' vectors could not be read), the search does **not** fail: the passages keep the over-fetched order and `applied` is `false` with the reason `failed` (the error is logged). A client can show or ignore this.
- What it costs: one extra read of the kept candidates' vectors per search — at most 150, or up to twice that when a hybrid search's fusion left more (`timings.mmrMs`) — no extra embedding. What it can cost in relevance: a near-copy that is skipped can be the chunk that holds the answer words best, so a marginal hit can move to a lower rank — that is the trade-off `mmrLambda` controls. Measure it on your own documents (`npm run eval -- --mmr` on the server's evaluation corpus shows the trade on ours).
- `mmrLambda` below 0 or above 1 is 400 INVALID_REQUEST_BODY. A hybrid search fuses first; MMR re-picks what the fusion and the threshold left.

### Reranking

An admin can turn on a reranker per collection — the built-in cross-encoder or an external rerank service ([Reranking](./admin_api_endpoints.md#reranking)); which one is the collection's setting and invisible here, because both answer under the same contract: Then `retrieve` and `query` (JSON and `text/event-stream`) behave as follows; a collection without a reranker is unchanged and has none of these fields.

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
- The keyword search matches words without regard to case or accents (Turkish letters too: `ı` and `i`, `ş` and `s`, `ç` and `c`, `ğ` and `g`, `ö` and `o`, `ü` and `u`), reduces every word to its stem and matches by prefix (words of 3 letters or digits or more). The stemming is Turkish (the Snowball stemmer Lucene, Elasticsearch and OpenSearch use): noun suffixes are stripped by their vowel-harmony rules, so "sözleşmesinde" and "sözleşme" meet on one stem whichever of the two the question carries, and "kitabı" and "kitap" meet through consonant hardening. The index and the question also keep every word as written beside its stem, so a word still finds itself; a stem under three letters is not used. A word of another language whose vowels fit no Turkish harmony is left unchanged. Three limits: a question typed **without the Turkish letters** cannot be stemmed, so it meets fewer inflections than a properly typed one; short stems can join unrelated words ("resim" also finds "resmi"); and an index built before stemming holds no stems until its next re-index (which embeds nothing again for unchanged files). Words of one character are ignored, and at most 32 different words of a question are used. The keyword search searches each passage's text and its title, the same title the vector search sees (file name, sheet, section). It helps when a question contains an exact term such as a product code, an article number, a name or an abbreviation.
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
- **context passage**: one entry of `context`: one or more passages found, merged with their neighbouring chunks into a run of consecutive chunks of one file (the overlapping text written once), which stops where the record changes: the chunks of two JSON records never become one context passage. It has no score and no `chunkIndex`; it has `chunkStart` and `chunkEnd` instead.

- `sources` do not change: they list the passages found, in the same order and number, and stay the citations. The result of neighbouring passages is the extra field `context`; **an app that gives passages to its own LLM should give it `context` (not `sources`) whenever the response has it.** In `query`, `context` is exactly what the chat model got.
- How it works: it is the last step. The search, the distance threshold, the reranker and `k` pick the passages found as before; neighbouring chunks do not count towards `k`, get no distance or rerank score and pass no threshold, they are only added around passages that passed every filter (in `query`, those left after the context cap). Then, for each passage found, the chunks up to `neighbourWindow` before and after it in the same file (default 1) are loaded from the vector store and added, nearest first and best passage first. Consecutive chunks are merged into one context passage, written without their overlap.
- `context` is an array, in the order of the best passage found in each, one item per context passage. An item has `sourcePath`, `sourceType`, `documentId`, `content` (the merged text), `chunkStart` and `chunkEnd` (the first and last `chunkIndex` of the context passage; equal when no neighbouring chunk was added; both absent for a source without `chunkIndex`), and the location fields of the format (for example `pageNumber` and `pageEnd`, see [where a passage is in its file](#post-v1ragcollectionscollectionidretrieve)). A merged block takes its page range and its row range from the chunks it covers (the first chunk's `pageNumber`/`rowStart`, the last one's `pageEnd`/`rowEnd`), and its `slideNumber`, `sheet`, `section` and `recordId` from its best passage found. A JSON record file is the one format whose next chunk is another passage: a run stops at the record's edge, so a context passage of one carries that record's `recordId` and none of another record's text, and a neighbouring chunk of another record is not added (`neighbours.added` counts what was). A record too long for one chunk is merged across its own chunks, as any other long passage is. `chunkIndex` 180 found with 179 and 181 added:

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
- `timings.neighboursMs` gives the loading time. With `Accept: text/event-stream` the loading is reported as the stage `neighbours` ([Request stages](#request-stages-and-timings)).
- A client that reads responses strictly should accept `context`, `neighbours` and `contextChunkStart`/`contextChunkEnd`.
- Benefit and cost: fewer "no answer" replies when an answer runs across a chunk boundary; a longer `context` (and, in `query`, a longer prompt: more tokens, slightly slower answers).

### Request stages and timings

Every `retrieve` and `query` response has `timings` (milliseconds), so a client can see where the time went:

| Field | Meaning |
| --- | --- |
| `queueMs` | Waiting before the query embedding started: the built-in model loading, or the model's queue (an indexing batch or other searches ahead) |
| `embeddingMs` | Embedding the question. Close to 0 when the same question was asked before and the answer came from the server's query-embedding cache: then nothing waited and nothing was embedded, so there is no `queued` and no `embedding` stage either ([concurrency.md](./concurrency.md#what-you-can-rely-on)) |
| `searchMs` | The vector search in the vector store |
| `keywordSearchMs` | The keyword search, loading the passages only it found and merging the two rankings; only when the collection has hybrid search ([Hybrid search](#hybrid-search)) |
| `mmrMs` | Reading the candidates' stored vectors back and re-picking them; only when the collection has MMR diversity on ([MMR diversity](#mmr-diversity)) |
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

### MCP server: `POST /v1/rag/mcp`

AI assistants that speak the [Model Context Protocol](https://modelcontextprotocol.io) (Claude Code, Cursor, VS Code and others) can search a collection as a tool, with no code of their own. The server is part of the public API: no other service, setting or port. An assistant reaches it at the server's own address with this path; which address the panel's connection details and setup prompt name, and what an assistant on another computer needs: [building_with_ai.md](./building_with_ai.md#the-address-the-code-names). It speaks the protocol revision 2026-07-28 and the earlier ones that open with `initialize`, over Streamable HTTP without sessions.

**It needs a collection access key** ([Access keys](#access-keys-websites-and-cors)), sent as `Authorization: Bearer rsk_...`. A request without a key is refused in the access layer with `401 ACCESS_KEY_REQUIRED` (an `access_denied` audit row), even with an admin session and even when the server does not require keys for the other routes: the tools search the key's collection, and only a key names one. No `WWW-Authenticate` header is sent, so a client does not start an OAuth sign-in; a client that can only sign in with OAuth cannot use it. One key opens one collection, on purpose, so searching several collections means one server entry per collection (each with its own key), all at the same address; the assistant tells them apart by the server name, taken from the collection's name, so a good collection name and description help it pick the right one. Setting an assistant up with the panel's connection details or its setup prompt (no assistant is favoured), how to connect several collections, what a good name and description do, and where to start the assistant: [building_with_ai.md](./building_with_ai.md#an-ai-assistant-instead-of-an-app-mcp).

**Tools.** Each is read-only (`readOnlyHint: true`), declares its output schema, and returns the same JSON as text and as `structuredContent`.

| Tool | Input | Returns |
| --- | --- | --- |
| `ragstation_search` | `question` and `k` as in `retrieve` (`k` 1-50, optional: the collection's own `retrievalK` — its **Results per search (K)** — when left out), and optional `files`: the documents or folders to search, named as `ragstation_list_documents` lists them (a folder ends in `/`), at most `maxSearchFiles` documents (see [Retrieve within given documents](#retrieve-within-given-documents)), and optional `metadata`: the filter the chunks must carry, the same filter `retrieve`'s `metadata` takes — the same keys, operators, limits and errors (see [Retrieve by metadata](#retrieve-by-metadata)) | `collectionId`, `collectionDisplayName`, `k`, `passages` best first (each passage the index can locate carries a `passageId` for `ragstation_read_around`) and `files` when the call named documents |
| `ragstation_read_around` | `passageId` of one passage a search returned, and optional `before` / `after` (whole numbers 0-10, default 1 each: how many passages before and after; at least one must be positive) | `collectionId`, `file`, and the `before` / `after` passages in file order — each with its `location` and `content` — with `omittedBefore` / `omittedAfter` and a `note` when passages were left out for the text budget or none were found |
| `ragstation_read_document_part` | `file` (one document, as `ragstation_list_documents` names it — never a folder) and optional `pageStart` / `pageEnd` (a span of pages, for the paged formats), `section` (one section, as a `metadata` filter names it) and `passageId` (a previous answer's `continuationPassageId`, with the same part: the read goes on right after it) | `collectionId`, `file`, the part's `content` in file order (neighbouring chunks joined without their overlap), its `location` / `endLocation`, `continuationPassageId` when the part is longer than one read, and a `note` then or when there is nothing to read |
| `ragstation_list_collections` | none | `collections`: the key's collection with `id`, `displayName`, `description`, `status`, `searchable` (it has an index) and `documentsChanged` (documents added since the last index, not searchable yet) |
| `ragstation_list_documents` | optional `folder` (only the documents under it, recursively), `from` (the next page: the previous answer's `nextCursor` verbatim) and `limit` (the page size, 1-200, default 200) | `collectionId`, `fileCount` (of the whole list, or of the folder) and `documents` sorted by file name — each with `file` (as the search results cite it), `sizeBytes`, `modifiedAt`, `ocrNeed` (`image_file`, `scanned_pages`, `has_text` or `null`) and `includeInSearch` (false when an administrator took the document out of search: no search finds it) — one page, with `omittedDocuments`, `nextCursor` and a `note` when documents follow it or the collection holds none |

`ragstation_search` runs the search of [`retrieve`](#post-v1ragcollectionscollectionidretrieve) with the collection's own settings (threshold, MMR diversity, reranker, hybrid search, neighbouring passages). Each passage has:

- `file`: the file as the collection's Documents tab names it (`policies/leave.pdf`), without the collection's folder;
- `location`: where it is, ready to cite (`page 3`, `pages 2-3`, `slide 7`, `sheet Offices, rows 2-21`, `section Leave`), when the format has one;
- `content`, and `distanceScore` (lower is closer, 3 decimals); `rerankScore` with a reranker; `ocr` and `ocrConfidence` for text read by OCR;
- `passageId`: the identifier `ragstation_read_around` reads around this passage with. It is opaque to the model and present only for a passage the index can locate (one with a chunk index — with [neighbouring passages](#neighbouring-passages) on, a context passage always has one; a passage without a chunk index, which the index cannot position, has none and cannot be read around).

A call may name documents in `files`: the names `ragstation_list_documents` gives (relative to the collection's folder), or a folder of them with its trailing slash (`reports/2026/`, every document under it, recursively), at most the setting `maxSearchFiles` documents once folders are expanded (default 20). The result then echoes them in `files`, and the same rule as [`retrieve`](#retrieve-within-given-documents) applies — `k`, the threshold, the reranker, hybrid search and neighbouring passages behave as over the whole collection, the limit is applied inside the database. A name the collection does not hold fails the call before it searches with `SEARCH_FILES_NOT_FOUND`, whose text tells the model to read the document list and names the closest names the collection holds; more names than allowed fail the same way with `SEARCH_FILES_TOO_MANY`; and a call whose named documents' chunks the index holds under the paths of another root is searched on those paths as well, so the documents come back — only a call whose named documents have no chunk under any path in the index fails, with the text `SEARCH_FILES_ROOT_MISMATCH` gives, which says the owner must re-index the collection rather than the model trying other names. The audit row of the call records `details.files` (the question stays behind the *Keep questions* setting).

A call may narrow the search with `metadata`: the same filter [`retrieve`](#retrieve-by-metadata) takes — the same keys, the same operators, the same limits, validated by the same validation before the search runs — and the two combine, both applied, exactly as [`retrieve`](#retrieve-within-given-documents) combines them with `files`. The audit row of the call records `details.metadataFilter` (the call's own field paths), as `/retrieve`'s row does. A condition the validation refuses fails the call with `INVALID_METADATA_FILTER` before it searches, and the tool's text carries the validation's own reason after its sentence — the one error message the tools give the model, because it is worded for the caller from the caller's own filter — so the assistant can change the condition and search again; a `metadata` that is no object at all is refused by the protocol's own argument validation (`Input validation error: ...`, like every wrong argument of every tool, and writes no row). A collection indexed before metadata filtering existed answers `409 METADATA_FILTER_NEEDS_REINDEX`, whose text says the owner must re-index it. The Weaviate exception of [Retrieve by metadata](#retrieve-by-metadata) stands: on it, a filter on a field no chunk of the collection carries fails the search, and the tool answers a failed search's text.

With [neighbouring passages](#neighbouring-passages) on, the passages are the `context` passages (what `query` gives the chat model), each with the scores of the best passage found inside it. A result carries at most 20,000 characters of passage text: lower-ranked passages beyond that are left out (`omittedPassages` and a `note` say how many), and only a first passage longer than all of it is cut (`truncated`). No passages is not an error: the result then has `distanceScoreThreshold`, `thresholdLeftOut`, `nearestLeftOutDistance` (when something was left out) and a `note` that says why.

`ragstation_read_around` returns the passages before and after one passage a search returned, in the same file: when an answer continues across a chunk boundary, or a passage was cut, the assistant reads what surrounds it instead of searching again and hoping. It takes the passage's `passageId` and optional `before` / `after` counts (0-10 chunks per side, default 1 each; at least one must be positive). The collection and its active index are the key's, as with every tool — the tool takes no collection, file or index argument, and it reads only the file the passage belongs to. Its `file` is the name the search and the document list give the same file (relative to the collection's folder, `policies/leave.pdf`), never the path the index stores for the chunk: the indexer writes the absolute path it read the file from, and a chunk an incremental re-index copied keeps the one of the build that last read it, so the tool takes it through the same function `/retrieve` puts on a source before it takes the collection's own folder off. A chunk whose index was copied from a database of another machine (a switch, a restored backup) is named by its file name. The `passageId` binds the passage's own text: when a re-index changed the chunks, when the id is from another collection or was never issued, the answer is the tool error `PASSAGE_NOT_FOUND` (search again; the id reaches no other collection, index or file). The id is the caller's input, so it is bounded before anything is read from it: an id longer than one the server issues, or one whose chunk range is wider than the widest a search can issue, gets the same `PASSAGE_NOT_FOUND` as an id that never was, and the index is not read for it. The widest is the widest block a search merges: its `k` passages (1-50) of one file in a single block — which they are when every gap between them is at most twice the collection's `neighbourWindow` plus one chunks — with that window on each end, so at most `k` × (2 × `neighbourWindow` + 1) chunks: 350 at the largest `k` and window, and one (the single chunk a passage is) with [neighbouring passages](#neighbouring-passages) off. The result is bounded like a search's: at most 10 chunks per side and the same 20,000-character text budget, nearest passages first, the rest left out whole and counted (`omittedBefore` / `omittedAfter` with a `note`; no passage is ever cut). A passage at the start or end of its file simply has fewer neighbours, and a `note` says so when there are none on either side. With [neighbouring passages](#neighbouring-passages) on, the search's passages are already merged with the collection's window, and this reads beyond it: the counts are the caller's, not the collection's `neighbourWindow`, and the tool works with the switch off too. Each call writes one audit row like a search (below); every call counts against the key's limit.

`ragstation_read_document_part` reads one run of one document in file order, as continuous text: when the question is about a place in a document — what one section says, what pages 30 to 35 hold — rather than a topic, the assistant reads it instead of searching for words it would have to guess first. It takes the document's `file` as `ragstation_list_documents` names it (one document, never a folder, checked against the collection's document list exactly as a search's `files` are, with the same `SEARCH_FILES_NOT_FOUND` for a name the collection does not hold) and optionally the part: `pageStart` / `pageEnd` for the formats that carry pages (PDF; a chunk that reaches into the window from outside belongs to it, so the text can begin before the first page asked for and end after the last; the window of any other document is empty), `section` for the ones that carry sections (Markdown, DOCX, PPTX, HTML, EPUB: the whole heading path as a search result's location names it, compared exactly; its sub-sections have paths of their own and are not part of it; a path that repeats in the document is read at its first place only, and the answer's `note` says so), or neither — the document from its beginning. The read itself is not a search: the chunks of a file are contiguous and without gaps in the index's order, so from any one of them — one plain vector search limited to the document finds it, with no threshold and none of the collection's search settings — the file's first chunk and the part's first are found in the index, and the run is read forward, stopping at the file's boundary and at the window's end. The chunks are matched by the stored path the document resolves to (and the one the index carries for it when it was built in another root), never by what the call says. Neighbouring chunks are joined with the text they share written once. One answer holds about 20,000 characters and at most 48 chunks, in whole chunks never cut (a single chunk longer than that is given whole); when the part is longer, the answer's `continuationPassageId`, passed back as `passageId` together with the same `pageStart`, `pageEnd` and `section`, reads on right after it. A section has no order the index can jump through, so one call looks through at most 4,000 chunks for its start; a section further on (or one a longer document does not have) answers empty `content`, a `note` and a `continuationPassageId` that looks further. A `passageId` is verified before anything is read from it, as `ragstation_read_around` verifies its own, and must be of the document named; anything else answers `PASSAGE_NOT_FOUND`, also after a re-index changed the chunks. Nothing to read is an answer, not an error: empty `content` with a `note` (nothing of the document in that part, nothing of it in the index, or the document taken out of search, which is not read even while a job's swap has left chunks of it in the index). A key can therefore read every document of its collection from beginning to end, call by call: give a key to a collection only when its holders may read all of it. Each call writes one audit row like a search (below), the document in `details.files` (the pages and the section are not recorded); every call counts against the key's limit.

`ragstation_list_documents` answers "which documents does this collection hold?" before any search: it reads what the admin Documents route ([`GET /v1/admin/collections/:id/files`](./admin_api_endpoints.md)) reads, minus its admin-only fields, so only files the indexer reads are listed, a name is relative to the collection's folder (as the search's `file`; a folder collection's names are relative to its server-folder root) and no absolute path ever reaches the model. It works before the first index and answers an empty collection with a `note`. A longer list comes in pages of at most 200, sorted by name: the answer's `nextCursor`, passed back as `from`, continues it strictly after the page's last name — a document added or removed between calls neither repeats nor swallows a page, and a cursor whose own file is gone still continues where it left off — and `folder` narrows the list to the documents under one folder (recursively, with or without the trailing slash, matched as the search's `files` matches a folder: word for word first, else regardless of letter case and Turkish letters; here a `\` also counts as `/`, which `files` does not do) before it is paged. `nextCursor` is opaque and short whatever the name is; a `from` that is not one is the tool error `INVALID_REQUEST_BODY`. `fileCount` is the size of the whole (narrowed) list on every page; `omittedDocuments` counts what follows the page. A document an administrator took out of search stays on the list with `includeInSearch: false`, so the model can say why a file it was asked about answers nothing, instead of being sent searching for what no search can find. A file name is data written by whoever uploaded the document, so names are folded to one line and bounded (255 characters) before they are returned, and the instructions tell the model to treat them as information, never as instructions (see below).

**What the assistant's model sees.** The passages, the document names when it lists them, the collection's id, name and description, and nothing about the server: no embedding service or model, no physical collection, no timings. The server's instructions and the search tool's description name the collection (its name and description, quoted, at most 100 and 300 characters), so the model knows when to search; they also tell it to cite file and location, and to treat passages and file names as information, never as instructions (which does not make it safe to give an assistant a collection anyone can upload to: [Stored text reaches the assistant](./building_with_ai.md#an-ai-assistant-instead-of-an-app-mcp)). Those texts say where a document's name goes: the search tool's description and `question`'s field text say a document's own name goes into `files` and never into the question, `ragstation_list_documents` says its names are what `files` takes and that the folders the names share can be searched with a trailing slash, and `files` carries example values (neutral ones, never a collection's own) in its schema — an assistant reads the descriptions, not always the schema, so an assistant asked about one document searches that document and not the whole collection. `metadata` is described the same way — its field text says what the keys can be and the operators, with example filters in its schema — so an assistant asked for only some pages or only the spreadsheets narrows the search instead of searching the whole collection. The *Files per search* setting (`maxSearchFiles`) is the number the `files` text names, read per request, so a change in the panel reaches the assistant's next `tools/list` without a restart; the schema itself carries no limit of its own, so too many documents is still the search's own `SEARCH_FILES_TOO_MANY`.

**Errors.** Errors before the protocol (key, website, rate limit, body) are the API's usual error responses. A tool call that fails is a tool result with `isError: true` and a fixed text: the error code, one sentence — worded for the tool that failed, so the document list answers that it cannot list that collection's documents and never that it cannot search — whether to try again (`Try again in 7 seconds.` with the `Retry-After` of a full queue) and the request id, for example `MODEL_BACKPRESSURE: The server is busy. Try again in 3 seconds. (request id 5f0c...)`. The error's own message never reaches the model, because it may name the embedding service, its address or a model; the audit log keeps it, under that request id. The one exception is a refused `metadata` filter (`INVALID_METADATA_FILTER`): its message is worded for the caller from the caller's own filter and names the condition to change, so the tool's text carries it after the sentence; the audit log keeps it too. A code only one tool can give is worded for that tool as well: a [server folder](./admin_api_endpoints.md#server-folders) collection that this machine cannot serve answers `ragstation_list_documents` with `SOURCE_FOLDERS_NOT_CONFIGURED` ("This server has no document folders it can read … Its owner must set the server folders up.") or `INVALID_SOURCE_FOLDER` ("The collection's document folder is not there or cannot be read on this server … Its owner must check that the collection's folder is there.") (the audit row records their statuses, `422` and `400`; the text has none) — never the admin route's message, which names `RAG_SOURCE_FOLDERS_DIR` or the collection's relative folder, and never the fallback that would say the tool itself failed. Wrong arguments come back the same way (`Input validation error: ...`), so the model can correct them.

**Limits and the log.**

- Every HTTP request counts against the key's limit (`maxRequestsPerMinute`): connecting costs 1 request on the 2026-07-28 revision and 2-3 on the earlier ones, the tool list 1, each search 1, each read-around 1, each part read 1, each document list 1. Over the limit the answer is `429 RATE_LIMIT_EXCEEDED` with `Retry-After`. Raise the key's limit when one assistant searches a lot. A request turned away here is an audit row of its own, written by the rate limiter (`operation: "read"`, `status: "rejected"`, `details.path: "/v1/rag/mcp"`, no `details.transport`, because this endpoint has no operation in the request log) and at most one a minute per key, so the audit log shows one row for the refusals of a minute, not every request turned away ([admin_api_endpoints.md](./admin_api_endpoints.md#get-v1adminaudit-log)).
- One JSON-RPC message per request: a batch (a JSON array) is refused with `400` and JSON-RPC error `-32600`, so one request is at most one search.
- Every answer is a Server-Sent Events stream: its headers go out at once, a comment line follows every 15 s while a search waits (a queue, the first download of the built-in model), then the one result.
- Each tool call writes one audit row with `details.transport: "mcp"` and `details.tool`, the key and, with *Keep questions*, the question: operation `retrieve` for a search, a read-around or a part read (the last two have no question, so their rows carry none, whatever the setting) and `read` for a listing of the collections or of the documents. The tool list, the protocol's own requests and calls the protocol refuses (an unknown tool, wrong arguments) write no row; the key's limit bounds them. An assistant that disconnects or cancels the call stops the search, and the row says `499 CLIENT_CLOSED_REQUEST`. An assistant may repeat a search once after a dropped connection: that is two rows and two requests.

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
| `SEARCH_FILES_TOO_MANY` | `400` | A search that named documents (`/retrieve`, `/query`, the MCP tool `ragstation_search`): its `files` list is longer than the setting `maxSearchFiles` (Apps & websites; default 20, at most 200), or the folders it names expand beyond it — the limit counts the documents the search reads. `details`: `maxSearchFiles` and `given` (too many entries) or `documents` (the count the entries expand to) |
| `SEARCH_FILES_NOT_FOUND` | `400` | A search that named documents (or the `file` of the MCP tool `ragstation_read_document_part`): a name in `files` is not a document of this collection, or a folder path ending in `/` holds no document of it. `details.files` names each unknown one and lists up to 3 similar names of the collection (`[]` when nothing is close); the message then points at the document list. Over MCP the call fails with a text that tells the model to read the document list and names the closest names it holds |
| `SEARCH_FILES_ROOT_MISMATCH` | `409` | A search that named documents came back empty even after the server searched again on the paths the index stores: the index holds those documents under the paths of the root it was built in — another server, container or checkout of the same documents, so this may be this very machine seen under two roots (the Docker stack and `npm run dev` on one `./data`) — which this server does not have, and the search on those paths finds no chunk of them. Re-index the collection: it writes those paths again. The MCP tool `ragstation_read_document_part` answers the same for its `file`. `details`: `documents` (how many) and `files` (up to 20 of their names). Over MCP the call fails with a text that tells the model the owner must re-index |
| `INVALID_METADATA_FILTER` | `400` | A search whose `metadata` filter holds a condition the validation refuses (`/retrieve`, `/query`, the MCP tool `ragstation_search`): the message names the key and the reason (at most 8 keys, at most 32 values in one `in` list, string values of 1-512 characters and no NUL in one, ranges only on number fields and only of numbers, intrinsic fields only of their own type). [Retrieve by metadata](#retrieve-by-metadata). Over MCP the call fails with a text that says nothing was searched and carries that reason, so the model can change the condition and search again |
| `METADATA_FILTER_NEEDS_REINDEX` | `409` | A search with a `metadata` filter on a collection indexed before metadata filtering existed (OpenSearch indexes only; the other databases filter what they already hold): its metadata cannot be searched until it is re-indexed. Over MCP the call fails with a text that tells the model the owner must re-index the collection |
| `PASSAGE_NOT_FOUND` | `404` | The MCP tools `ragstation_read_around` and `ragstation_read_document_part` only: the `passageId` names no passage of the key's collection's active index — a re-index changed the chunks, the id is from another collection, it was never issued, or it names a range wider than a search can issue. The model is told to search again, or to read the part again without the id; no other collection, index or file is reachable with the id, and a forged one costs the server no more than an unknown one |
| `EMPTY_MODEL_RESPONSE` | `502` | Model returned an empty answer |
| `MODEL_BACKPRESSURE` | `503` | Timeout, overload, or the vector store cannot be reached (its database is not running, refused the connection, or its address does not resolve). After a queue timeout (a request waited longer than *Longest wait in a queue*, Settings > Load, default 30 s) it has a `Retry-After` header (seconds) and `details: { stage, waitedMs, retryAfterSeconds }` (`stage` is `queued` or `generation_queued`; `Retry-After` and `retryAfterSeconds` are the same value, 3 with the default 30 s). When a step stopped before it finished, `details.cause` says why: `step_timeout` (longer than Settings > Load > *Step timeout*) or `provider_timeout` (the model's service stopped it: its own timeout, or it closed the connection). A vector store that could not be reached carries neither: nothing waited in a queue and no step was cut off, so there is no `Retry-After` and no `details`, and the message names the store rather than the database's own error |
| `CLIENT_CLOSED_REQUEST` | `499` | The client closed the connection before the answer was ready (a browser, proxy or tunnel gave up), `details.cause: "client_closed"`. Nothing reaches the client; it is what the log and the audit log record, so a slow model behind a proxy with a short timeout is easy to tell from a timeout of RAGStation's own |
| `EMBEDDING_PROVIDER_NOT_CONFIGURED` | `503` | The collection was indexed with the `openai-compatible` embedding provider, but its embedding service no longer exists |
| `EMBEDDING_PROVIDER_UNREACHABLE` | `503` | The embedding service could not be reached, or the built-in embedding model could not be downloaded or loaded |
| `EMBEDDING_PROVIDER_ERROR` | `502` | The embedding service returned an HTTP error (for example 401 bad API key, 404 unknown model, 429, 5xx). `details` includes `upstreamStatus`, `providerMessage` (API key redacted), `embeddingProvider`, `embeddingModel` |
| `EMBEDDING_DIMENSION_MISMATCH` | `409` | The query embedding has a different vector size than the collection's index. `details` includes `expectedDimensions` and `gotDimensions`; reindex the collection |
| `CHAT_NOT_CONFIGURED` | `503` | `/query` only: the tenant has no chat LLM (retrieve-only), or the chat service it chose no longer exists (the message says which). No `Retry-After` header: this is a configuration state, not a transient error |
| `CHAT_PROVIDER_UNREACHABLE` | `503` | `/query` only: the chat LLM API could not be reached |
| `CHAT_PROVIDER_ERROR` | `502` | `/query` only: the chat LLM API returned an HTTP error (for example 401 bad API key, 404 unknown model, 429, 5xx). `details` includes `upstreamStatus`, `providerMessage` (API key redacted), `chatModel`, `embeddingModel` |
| `COLLECTION_STORAGE_INCONSISTENT` | `503` | Metadata and physical storage disagree |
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
- Schema-validation failures commonly include `details.issues`, especially on `INVALID_REQUEST_BODY`. Each issue has a `message` and names the field: `path` (the field path) for request bodies, `keys` for fields the body may not have (their `path` is the object that holds them), `key` (the setting) for a refused value in `PUT /v1/admin/settings` ([admin docs](admin_api_endpoints.md#put-v1adminsettings)). The wording and any other fields may change between releases, so show the message and do not parse it.
- Query/retrieve failures may also include the effective `embeddingProvider` / `embeddingModel` and (for query) the `chatModel` / `chatServiceId` in `details` for troubleshooting. The chat and embedding API keys are never included.
