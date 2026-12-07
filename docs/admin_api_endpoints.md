# Admin API Reference

This file documents the endpoints under `/v1/admin`: sign-in and first-run setup, users, settings, collections and their documents, jobs, embedding and chat services, access keys and code samples, the runtime view and the audit log.

If the frontend only needs end-user question answering, this file is optional. For admin consoles, provisioning tools, and operational dashboards, it is required.

## Admin Authentication

Sign-in is always on: the admin shell and every `/v1/admin/**` route use a cookie-backed session instead of trusting user-editable request headers. How sign-in, the setup code, users, roles, sessions and action tokens work is in [admin_auth.md](./admin_auth.md); this file has the routes.

Session flow:

1. `GET /v1/admin/setup` on boot: `{ required: true }` while there is no user (then `POST /v1/admin/setup`, see [below](#first-admin-and-users)).
2. `POST /v1/admin/auth/login` with `{ username, password }`: returns a session summary and sets the session cookie.
3. The frontend calls `GET /v1/admin/auth/session` on boot to hydrate the dashboard.
4. Mutating admin requests fetch a short-lived token from `POST /v1/admin/auth/action-token` and send it as `x-admin-action-token`.
5. `POST /v1/admin/auth/logout` clears the cookie and invalidates the session.

Roles are `viewer`, `operator` and `admin`; their capabilities are in [admin_auth.md](./admin_auth.md#roles-and-capabilities). A viewer reads every `GET /v1/admin/**` (settings included) except users and access keys (admins only; code samples with a key need an admin too), plus the auth session endpoints and the own password. A request without the needed capability gets `403 FORBIDDEN`; a mutating route with a missing, expired, replayed or mismatched action token is rejected the same way.

## Request Headers

| Header | Required | Default if omitted | Purpose |
| --- | --- | --- | --- |
| `x-tenant-id` | No | `default` | Tenant scoping |
| `x-user-id` | No | `local-dev` | Per-user tracking and rate limiting |
| `x-request-id` | No | Generated UUID | Traceability in logs and errors |
| `x-admin-action-token` | No, but required on protected mutating admin routes | n/a | Short-lived signed token bound to session, tenant, route, and method |

Notes:

- `x-tenant-id` and `x-user-id` matter only on the public `/v1/rag` API, and only when it does not require an access key (Settings > Apps & websites).
- `/v1/admin/**` derives tenant (`default`) and user from the authenticated session and ignores incoming `x-tenant-id` and `x-user-id`.
- Validation endpoints (`POST .../validate`) and the connection tests (`POST /v1/admin/embedding-services/test`, `POST /v1/admin/chat-services/test`) need no action token because they do not change stored state; the tests still need their capability (admins).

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
    "retrievalDistanceThreshold": 1.2,
    "hybridSearch": true,
    "neighbourPassages": true,
    "vectorStoreId": "chroma"
  },
  "modelDefaults": {
    "embeddingProvider": "builtin",
    "embeddingModel": "onnx-community/embeddinggemma-2-ONNX"
  }
}
```

Notes:

- `collectionDefaults` are the Settings values of the group *New collections* ([server settings](#server-settings)); a change applies to the next collection you create and never to existing ones.
- `modelDefaults` is the embedding a **new** collection gets when it names none: the tenant's [default for new collections](#defaults-for-new-collections-and-the-setup-wizard) (with `embeddingServiceId` when it is an embedding service), else the built-in model. `collectionDefaults.vectorStoreId` is the vector database of a new collection, from the same place. Services for `openai-compatible` collections come from the [embedding services endpoints](#embedding-services). Every existing collection keeps its own stored provider and model.
- There is no chat block: the chat LLM is not a collection setting. Which one answers `/query` for a tenant is read with [`GET /v1/admin/chat-settings`](#chat-services-and-the-chat-choice).
- This endpoint is intended for create-form visibility only; all settings are at [`GET /v1/admin/settings`](#server-settings).
- Use this together with `GET /v1/admin/models` so the create form can show both backend defaults and runtime model suggestions.

### `GET /v1/admin/server-info`

Server facts a client needs to build its UI, so it never keeps its own copy of them. Capability: `read`.

```json
{
  "version": "0.2.1",
  "release": {
    "notesUrl": "https://github.com/kmkarakaya/ragstation/releases/tag/v0.2.1",
    "releasesUrl": "https://github.com/kmkarakaya/ragstation/releases",
    "latestReleaseApi": "https://api.github.com/repos/kmkarakaya/ragstation/releases/latest",
    "composeUrl": "https://github.com/kmkarakaya/ragstation/releases/latest/download/docker-compose.yml",
    "docsUrl": "https://github.com/kmkarakaya/ragstation/blob/v0.2.1/",
    "checkForUpdates": true
  },
  "uploads": {
    "extensions": [".txt", ".md", ".pdf", ".doc", ".docx", ".pptx", ".html", ".htm", ".csv", ".xlsx"],
    "formats": [
      { "extension": ".pdf", "label": "PDF document", "locations": ["pageNumber", "pageEnd"] },
      { "extension": ".pptx", "label": "PowerPoint presentation", "locations": ["slideNumber", "section"] },
      { "extension": ".xlsx", "label": "Excel workbook", "locations": ["sheet", "rowStart", "rowEnd"] }
    ],
    "maxFileSizeBytes": 52428800,
    "maxFilesPerRequest": 20
  },
  "jobStatuses": ["queued", "running", "succeeded", "failed", "cancelled"],
  "embeddingProviders": ["builtin", "openai-compatible"],
  "distanceMetrics": ["l2", "cosine", "ip"],
  "vectorStores": [
    { "id": "chroma", "kind": "chroma", "label": "Chroma" },
    { "id": "qdrant", "kind": "qdrant", "label": "Qdrant" }
  ],
  "servicePresets": [
    { "id": "ollama", "label": "Ollama on this computer", "name": "Ollama", "baseUrl": "http://host.docker.internal:11434/v1", "apiKeyRequired": false, "kinds": ["embedding", "chat"] }
  ],
  "generation": { "note": "RAGStation manages retrieval for many collections, users and jobs itself. Answer generation (query) runs on the LLM server you connect; that server decides how many answers are generated at once and how fast. RAGStation sends up to the chat service's maxParallelRequests requests at once, keeps the rest in its own queue and reports the wait (generation_queued, generationQueueMs). Waiting inside the LLM server is not visible to RAGStation and counts as generationMs." },
  "reranking": {
    "defaultCandidates": 10,
    "minCandidates": 5,
    "maxCandidates": 50
  },
  "hybridSearch": {
    "defaultKeywordWeight": 1,
    "minKeywordWeight": 0.1,
    "maxKeywordWeight": 10
  },
  "neighbourPassages": {
    "defaultWindow": 1,
    "minWindow": 1,
    "maxWindow": 3
  },
  "sourceFolders": { "configured": true },
  "builtinThreads": 6
}
```

- `release` says where the releases live: `notesUrl` (the running version's notes, which the panel links from the version), `releasesUrl`, `composeUrl` (the `docker-compose.yml` of the latest release, for the update commands), `docsUrl` (the repository at the running version's tag, with a trailing slash: append a path such as `docs/configuration.md`, so the panel's Help links show the documentation of the version that runs) and `latestReleaseApi`. `checkForUpdates` follows the Settings value *Check for new versions* live. While it is true, the panel asks `latestReleaseApi` from the admin's browser (admins only, once per page load) and shows "vX.Y.Z available" when the release is newer; the server itself never contacts GitHub.
- `uploads.maxFileSizeBytes` follows the Settings value *Largest file* live (a saved change shows at once).
- `uploads.formats` has one entry per extension in `uploads.extensions` (the example shows three): a label to show and `locations`, the source fields passages of that format carry (see [where a passage is in its file](user_api_endpoints.md#post-v1ragcollectionscollectionidretrieve)).
- `vectorStores` are the vector databases installed on this server (see [installations](#installations)), in order: the first is the default of new collections; empty on a new install. A collection's `vectorStoreId` must be one of these ids. Their reachability and use: [`GET /v1/admin/vector-stores`](#get-v1adminvector-stores).
- `generation.note` states the limit of answer generation, for clients to show: the LLM runs outside RAGStation.
- `reranking` gives the limits of `rerankCandidates`. The rerankers a collection can choose are in [`GET /v1/admin/models`](#get-v1adminmodels) (`rerankModels`), because they change while a client is open. See [Reranking](#reranking).
- `hybridSearch` gives the limits of `keywordWeight`, for forms. See [Hybrid search](#hybrid-search).
- `neighbourPassages` gives the limits of `neighbourWindow`, for forms. See [Neighbouring passages](#neighbouring-passages).
- `sourceFolders.configured` is `true` when the machine setting `RAG_SOURCE_FOLDERS_DIR` is set (see [configuration](./configuration.md)): collections can then read a [server folder](#server-folders). A create form hides the folder choice when it is `false`.
- `builtinThreads` is the built-in model's CPU threads (the effective number; a machine setting, `RAG_EMBEDDING_BUILTIN_THREADS`, see [configuration](./configuration.md)). The server-wide limits (queue wait, index jobs at once, requests per minute, ...) and the public API settings are in [`GET /v1/admin/settings`](#server-settings), not here.
- `servicePresets` are starting points for `POST /v1/admin/embedding-services` and `POST /v1/admin/chat-services` (`kinds` says which fit). When the server has an Ollama (`RAG_OLLAMA_URL`, or one installed from the setup page), the `ollama` preset carries its address (for example `http://ollama:11434/v1`) and the label "Ollama (of this server)". Their URLs assume the backend runs in Docker and the service on the same computer; outside Docker use `localhost`.

### `GET /v1/admin/vector-stores`

The vector databases installed on this server, whether each answers right now, and how many of the tenant's collections use it. Capability: `read` (every role); no action token. Installed are the stores of `RAG_VECTOR_STORES` (`.env`, see [configuration](./configuration.md#vector-databases)) and the ones [installed](#installations) since the server started; none on a new install (`defaultVectorStoreId` is then `null`). A collection can use only these. Each store gets one free reachability call per request (`Cache-Control: no-store`).

```json
{
  "vectorStores": [
    { "id": "chroma", "kind": "chroma", "label": "Chroma", "url": "http://chroma:8000", "default": true,
      "reachable": true, "latencyMs": 4, "collectionCount": 3, "activeCollectionCount": 3 },
    { "id": "pgvector", "kind": "pgvector", "label": "PostgreSQL (pgvector)", "url": "postgres://rag:***@db:5432/rag", "default": false,
      "reachable": false, "latencyMs": 2, "error": "Could not connect to PostgreSQL.", "collectionCount": 1, "activeCollectionCount": 0 }
  ],
  "defaultVectorStoreId": "chroma"
}
```

- `url` is the store's address (a folder for LanceDB) with passwords and keys replaced by `***`; API keys and tokens are never returned.
- `collectionCount`: collections that build in the store (their `vectorStoreId`) or whose active index is in it; `activeCollectionCount`: collections whose searches read it now.
- `default`: the store a new collection gets when the request names none (the first installed one).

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
  "rerankModels": [
    { "model": "Horizon-Labs/multilingual-reranker-small", "threads": 6, "state": "ready", "inUse": 1, "waiting": 2 }
  ],
  "indexJobs": { "running": 2, "queued": 1, "maxConcurrent": 2 },
  "generation": [
    { "target": { "serviceId": "ollama-4f2a9c1b7e" }, "maxParallelRequests": 2, "inFlight": 2, "waiting": 1 }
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

- `embeddingQueues`: one scheduler per embedding target this process has used: every built-in model (`state` `loading`, `ready` or `stopped`) and every external service + model (`state` always `ready`). `busyWith` is what it embeds now (`query` = searches, `document` = an index job's batch, `null` = idle), `queued` what waits and `waitingJobs` how many index jobs have batches waiting. How searches and document batches are scheduled: [concurrency.md](./concurrency.md#what-you-can-rely-on). Built-in entries also have `threads`: the onnxruntime threads the model runs with (`RAG_EMBEDDING_BUILTIN_THREADS`, resolved; see [configuration](./configuration.md)). External services have no `threads`; they have `maxParallelRequests` (the service's setting: index calls at once; the merged search call goes beside them) and `inFlight` (`{ query, document }` calls sent and not answered yet).
- `rerankModels`: the built-in reranker models loaded or loading in this process (`state` `loading`, `ready`, `stopped` or `failed`), shared by every tenant. A model scores one request at a time: `inUse` is 0 or 1, `waiting` the requests queued for it, `threads` the onnxruntime threads (`RAG_EMBEDDING_BUILTIN_THREADS`). See [concurrency.md](./concurrency.md#reranking).
- `indexJobs`: index jobs this server process runs and the ones waiting for a slot (Settings > Load > *Index jobs at once*). The CLI indexer runs in its own process and is not counted.
- `generation`: one entry per chat service used since the server started: `inFlight` answers being generated, `waiting` answers in RAGStation's queue, and the service's `maxParallelRequests`. Waiting inside the LLM server itself is not visible to RAGStation (it counts in `generationMs`).
- `process`: measured inside the server process. `cpuPercent` is the share of one core used (user + system, all threads, so the built-in model's and the parsing worker's threads count and the value can exceed 100); `eventLoopLagMs` is how late the main thread's timers fired (a high `p99` or `max` means the HTTP thread was blocked; document parsing and the built-in model run in worker threads, so they do not show up here). CPU and lag cover the last ~10 seconds, sampled once a second; the first read after the server started has no window yet and shows 0. `rssMb` and `heapUsedMb` are current.
- Built-in models are shared by every tenant, so they appear as counts; another tenant's services are not listed at all, and the response never names another tenant's collections or jobs.

### `GET /v1/admin/models`

Returns embedding model suggestions per embedding provider, for the collection `embeddingProvider` / `embeddingModel` fields, the rerankers a collection can choose (`rerankModels`, for `rerankModel`), and the models of every chat service (`chatServices`), for choosing the chat model with `PUT /v1/admin/chat-settings`. Models added under [Retrieval models](#retrieval-models) appear here as soon as they are ready, so clients should ask again each time they open a collection form.

There are two embedding providers:

- `builtin` (default): an ONNX model that runs inside the backend process on CPU (transformers.js), in a worker thread so indexing does not block the API. Models come from a fixed built-in catalog (currently `onnx-community/embeddinggemma-2-ONNX`, q8, about 346 MB) and are downloaded once on first use into the folder of `RAG_EMBEDDING_CACHE_DIR` (default `models/`). No external service is needed.
- `openai-compatible`: any OpenAI-compatible `/v1/embeddings` API (Ollama `http://localhost:11434/v1`, OpenAI, LM Studio, vLLM, ...), reached through an **embedding service** managed with the [embedding services endpoints](#embedding-services). Keys are never returned.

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
    { "id": "openai-4f2a9c1b7e", "name": "OpenAI", "reachable": true, "authOk": true, "models": ["text-embedding-3-small"] }
  ],
  "defaultEmbeddingServiceId": "openai-4f2a9c1b7e",
  "chatServices": [
    { "id": "openrouter-8c1d2e3f4a", "name": "OpenRouter", "reachable": true, "authOk": true, "models": ["openai/gpt-4o-mini"] }
  ],
  "rerankModels": [
    { "id": "Horizon-Labs/multilingual-reranker-small", "approxDownloadMb": 303, "source": "catalog" }
  ]
}
```

`chatServices` lists every chat service of the tenant with its models. Embedding-only models are left out there, and chat-only models are left out of `embeddingServices`, when the kind is known: an Ollama (the one of `RAG_OLLAMA_URL`, or a service whose root answers `GET /api/tags`) is asked with `POST /api/show` (`capabilities`: `completion` = chat, `embedding` = embedding; free, cached for 30 seconds per service); otherwise a model of `catalog/embedding-models.json` is an embedding model and one of `catalog/chat-models.json` a chat model. A model nothing is known about is listed in both.

`rerankModels` lists the rerankers a collection can choose (`rerankModel`) with their approximate download size: first those that come with RAGStation (`source: "catalog"`), then the ready models added under Retrieval models (`source: "added"`). Server-wide, the same for every tenant.

`embeddingServices` lists every embedding service the tenant can use with its models; a collection picks one with `embeddingServiceId`. `defaultEmbeddingServiceId` is the service a new `openai-compatible` collection gets when the request sends no `embeddingServiceId`: the service of the tenant's default embedding when that is one, else the tenant's only service; `null` when there is none, or when there are several and the client must choose (create then returns `400`). Clients that offer a "default" choice should show this value instead of re-implementing the rule.

If a service is unreachable or rejects the API key, the endpoint still returns `200` with `reachable: false`, `models: []`, and an `error` string for that service.

Notes:

- `default` is the embedding a new collection gets when it names none: the tenant's [default for new collections](#defaults-for-new-collections-and-the-setup-wizard) (`serviceId` set for an embedding service), else the built-in model (same as `GET /v1/admin/config/defaults` `modelDefaults`).
- The bundled admin panel (`/admin`) uses this for the Embedding Provider select and the model suggestions in the collection form; its collection health view shows the active embedding (`modelAvailability.embeddingProvider` / `embeddingModel`) from the collection readiness endpoint.
- `providers.builtin.models` is the full built-in catalog; any other built-in model name is rejected with `422 UNAVAILABLE_MODEL`.
- Each service's `models` come from a free, cached `GET {baseUrl}/models`. It lists every model the service offers (it cannot tell embedding models from chat models), so it can change without a code deploy.
- Use this together with `GET /v1/admin/config/defaults` so the create form can show both autocomplete suggestions and backend defaults.

### `GET /v1/admin/auth/session`

Returns `{ authenticated, session, capabilities }`:

- A valid cookie: `200` with `{ "authenticated": true, "session": { "username", "role", "tenantId", "expiresAt" }, "capabilities": [...] }`.
- No or invalid cookie: `401 UNAUTHORIZED`.

`capabilities` lists what the session may do, so a client can hide or disable actions without its own role table (which role has which capability: [admin_auth.md](./admin_auth.md#roles-and-capabilities)). The server still checks every request; the list is for display only.

### `POST /v1/admin/auth/login`

Authenticates an admin user and sets the session cookie. Returns `{ session, capabilities }` (same fields as `GET /v1/admin/auth/session`). `401 UNAUTHORIZED` for a wrong name or password (an unknown name takes as long as a wrong password); `429 RATE_LIMIT_EXCEEDED` with `Retry-After` after 10 failed attempts for the same client and username (15 minutes).

Request body:

```json
{
  "username": "admin",
  "password": "secret"
}
```

### `POST /v1/admin/auth/action-token`

Mints a short-lived signed token for a specific mutating admin route. The frontend should call this just in time before `POST`, `PUT`, `PATCH`, or `DELETE` admin mutations.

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

Send the returned `actionToken` as the `x-admin-action-token` header on the matching mutation. Returns `403 FORBIDDEN` when the session's role lacks the capability for the requested route, and `400 INVALID_REQUEST_BODY` when the method and path match no admin route or a route that needs no token (for example a validation).

### `POST /v1/admin/auth/logout`

Clears the session cookie and invalidates the in-memory session → `204`. No session needed (signing out twice is fine).

## First admin and users

### `GET /v1/admin/setup`

No session needed. `{ "required": true }` while the server has no user, `{ "required": false }` otherwise. The admin panel's sign-in page shows **Create the first admin** when it is `true`.

### `POST /v1/admin/setup`

No session needed. Creates the first admin and signs it in, in one step: `{ "setupCode": "...", "username": "owner", "password": "at least 12 characters" }` → `201 { session, capabilities }` and the session cookie. The setup code is printed by the server to its console/log while there is no user (`docker compose logs backend`); it is never returned by any API.

- `403 SETUP_CODE_INVALID`: wrong code.
- `409 SETUP_DONE`: a user exists already.
- `429 RATE_LIMIT_EXCEEDED` (`Retry-After: 1`): after a wrong code, the next attempt has to wait a second.
- `400 INVALID_REQUEST_BODY`: the username or password breaks the rules below.

The first admin created here also starts the one-time [setup wizard](#defaults-for-new-collections-and-the-setup-wizard) (the default vector database and embedding model); `GET /v1/admin/setup` keeps answering only `{ required }`.

### `GET /v1/admin/users`

Capability: `manageUsers` (admins). No action token.

```json
{
  "users": [
    { "username": "owner", "role": "admin", "capabilities": ["read", "..."], "createdAt": "2026-11-28T09:00:00.000Z", "createdBy": "setup", "updatedAt": "2026-11-28T09:00:00.000Z" }
  ],
  "roles": [
    { "role": "viewer", "capabilities": ["read"] },
    { "role": "operator", "capabilities": ["read", "createCollection", "..."] },
    { "role": "admin", "capabilities": ["read", "...", "manageUsers", "manageSettings", "manageSourceFolders"] }
  ],
  "passwordRule": { "minLength": 12, "maxLength": 256 },
  "usernameRule": "1-64 characters: letters, digits, dot, dash or underscore (stored in lower case)"
}
```

`roles`, `passwordRule` and `usernameRule` come from the server so clients never keep their own copies. A password hash is never returned.

### `POST /v1/admin/users`

Capability: `manageUsers`, action token. `{ "username": "ayse", "password": "...", "role": "operator" }` → `201 { "user": {...} }`. Usernames are stored in lower case; `409 USER_EXISTS` when taken.

### `PATCH /v1/admin/users/:username`

Capability: `manageUsers`, action token. `{ "role"?: "viewer" | "operator" | "admin", "password"?: "..." }` (at least one) → `200 { "user": {...} }`. A role change applies at once; a new password ends that user's sessions. Your own password is refused here (`400`): change it with `PUT /v1/admin/account/password`, which asks for the current one. `404 USER_NOT_FOUND`; `409 LAST_ADMIN` when it would demote the last admin.

### `DELETE /v1/admin/users/:username`

Capability: `manageUsers`, action token → `204`. The user's sessions end at once. `404 USER_NOT_FOUND`; `409 LAST_ADMIN` for the last admin.

### `PUT /v1/admin/account/password`

Every signed-in user changes their own password. Capability: `read`, action token. `{ "currentPassword": "...", "newPassword": "..." }` → `200 { session, capabilities }`: the user's other sessions end and this one is renewed (new cookie). `403 PASSWORD_INVALID` when the current password is wrong; `400` when the new one breaks the rule.

These operations are written to the audit log: `admin_setup`, `user_create`, `user_update`, `user_delete`, `password_change` (never with passwords).

## Server settings

The server's settings (admin panel: **Settings**), stored in the registry (`server_settings`) and applied at once, without a restart. `.env` keeps only the machine ([configuration](./configuration.md)). Every key, label, range and default is in the [settings table](./configuration.md#everything-else-the-admin-panel); the API returns them too, so a client never keeps its own list.

### `GET /v1/admin/settings`

Capability: `read` (everyone signed in).

```json
{
  "groups": [
    {
      "id": "load",
      "title": "Load",
      "description": "How much the server does at once and how long requests may wait.",
      "settings": [
        {
          "key": "queueTimeoutMs",
          "label": "Longest wait in a queue",
          "description": "How long a search or an answer may wait for its embedding model or chat service before 503 MODEL_BACKPRESSURE with Retry-After.",
          "type": "integer",
          "unit": "ms",
          "min": 1000,
          "max": 600000,
          "optional": false,
          "value": 30000,
          "default": 30000,
          "isDefault": true,
          "updatedAt": null,
          "updatedBy": null
        }
      ]
    }
  ]
}
```

Groups (`id`): `apps` (Apps & websites), `load`, `uploads`, `collections` (New collections), `answers`, `housekeeping`. A setting has `type` (`integer`, `number`, `boolean`, `string` or `choice`), optional `unit`, `min`, `max` and `options`, `optional` (may be `null`: empty means the provider's default or no limit), the effective `value`, its `default`, `isDefault`, and when and by whom it was last saved (`null` when never).

### `PUT /v1/admin/settings`

Capability: `manageSettings` (admins), action token. Send only what changed: `{ "values": { "rateLimitPerMinute": 120, "maxTokens": null } }`. `null` sets a setting back to its default (for an `optional` setting: empty). The values are validated as a whole: every key must exist, every value must be in range, and the chunk overlap must stay smaller than the chunk size. Either every change is saved or none.

Response `200`: the same body as `GET`, plus `changed: ["rateLimitPerMinute", "maxTokens"]`. A saved value applies at once; waiting index jobs start when *Index jobs at once* was raised. The audit log records `settings_update` with `details.changedSettings` (the keys) and `details.changes` (from and to).

Errors: `400 INVALID_REQUEST_BODY` with `details.issues: [{ key, message }]` (the message names the settings as the panel labels them); `403 FORBIDDEN` for other roles.

## Installations

An admin chooses databases and models on the setup page (later: **Settings**) and the server installs exactly those; what nobody chose is never downloaded. Databases and an Ollama that run in a container are installed by the **installer helper**, a small container next to the backend (`RAG_INSTALLER_SOCKET`, see [configuration](./configuration.md)): it downloads the image, names it in `.env` and starts it. The server uses a database as soon as it answers, without a restart (which would sign everyone out), and remembers it until `docker compose up -d` gives its container the new `.env`.

All three routes need `manageSettings` (admins) and answer with `Cache-Control: no-store`.

### `GET /v1/admin/installations`

```json
{
  "installer": { "available": true },
  "vectorStores": [
    { "id": "chroma", "kind": "chroma", "label": "Chroma", "description": "A simple database that ...", "container": true, "downloadMb": 176, "recommended": true, "note": "the default",
      "installed": true, "reachable": true, "latencyMs": 4 },
    { "id": "qdrant", "kind": "qdrant", "label": "Qdrant", "description": "A fast database that ...", "container": true, "downloadMb": 74, "recommended": false, "note": "...", "installed": false }
  ],
  "embeddingModels": [
    { "provider": "builtin", "model": "onnx-community/embeddinggemma-2-ONNX", "serviceId": null, "serviceName": "Built-in (inside the backend)", "source": "builtin", "dimensions": 768, "approxDownloadMb": 346, "downloaded": false, "installed": false, "label": "EmbeddingGemma 2", "contextTokens": 8192, "languages": "multilingual", "turkish": "supported" },
    { "provider": "openai-compatible", "model": "bge-m3", "serviceId": null, "serviceName": "Ollama", "source": "ollama", "label": "bge-m3", "downloadMb": 1158, "dimensions": 1024, "contextTokens": 8192, "languages": "multilingual", "turkish": "supported", "installed": true },
    { "provider": "openai-compatible", "model": "text-embedding-3-small", "serviceId": "openai-7b1c2d3e4f", "serviceName": "OpenAI", "source": "service" },
    { "provider": "openai-compatible", "model": "alibayram/embeddingmagibu-200m", "serviceId": null, "serviceName": "Ollama", "source": "ollama", "label": "embeddingmagibu-200m", "downloadMb": 411, "dimensions": 768, "contextTokens": 8192, "languages": "multilingual", "turkish": "focused", "installed": false, "pullCommand": "ollama pull alibayram/embeddingmagibu-200m" }
  ],
  "chatModels": [
    { "model": "gemma3:4b", "label": "Gemma 3 4B", "downloadMb": 3350, "note": "a good default: quality for its size", "source": "ollama", "serviceId": null, "installed": true },
    { "model": "gemma3:1b", "label": "Gemma 3 1B", "downloadMb": 815, "note": "...", "source": "ollama", "serviceId": null, "installed": false, "pullCommand": "ollama pull gemma3:1b" }
  ],
  "ollama": { "configured": true, "reachable": true, "where": "docker", "hostAvailable": false, "imageDownloadMb": 3435, "baseUrl": "http://ollama:11434/v1", "serviceId": null },
  "current": null
}
```

`installer`: without the helper `{ "available": false, "reason": "...", "manual": { "env": ["RAG_VECTOR_STORES=chroma", "COMPOSE_PROFILES=chroma"], "command": "docker compose up -d" } }`: the lines for `.env` and the command to install by hand.

`vectorStores` lists all six databases in the order of `catalog/vector-stores.json`. The installed ones are pinged (reachability only; nothing is created) and have `reachable`, `latencyMs` and, when known, `version` or `error`.

`embeddingModels` lists, in this order: the built-in models (`source: "builtin"`, with their size and whether they are downloaded already), the Ollama models that are pulled (`source: "ollama"`, `installed: true`), every model the tenant's embedding services list (`source: "service"`) and the Ollama models that are not pulled (`installed: false` with their `pullCommand`; they cannot be a default until they are installed). The Ollama models are those of `catalog/embedding-models.json` (`bge-m3` is `bge-m3:latest`), and they are listed without an Ollama too. The server asks its Ollama which models it has (`GET /api/tags`, else the OpenAI-compatible `GET /v1/models`; the address works with and without `/v1` and a trailing slash). The catalog gives `label`, `downloadMb`, `dimensions`, `contextTokens` (the longest input), `languages` and `turkish`: `focused` (built for Turkish), `supported` (a multilingual model) or `no` (an English model); the built-in model has `label`, `contextTokens`, `languages` and `turkish` from it too. `installed` is `true` for a built-in model whose files are in the model cache and for a pulled Ollama model. `serviceId` is the tenant's embedding service with the Ollama's base URL, or `null` while there is none: send such a choice as `{ "provider": "openai-compatible", "model": "bge-m3", "source": "ollama" }` and the server adds the service (see `PUT /v1/admin/collection-defaults`); a model listed once as an Ollama entry is not repeated among its service's models.

`chatModels` are the chat models for the same Ollama: first the installed ones (the models of `catalog/chat-models.json` that are pulled, then other pulled models Ollama itself calls chat-only), then the catalog's models that are not pulled. `serviceId` is the tenant's chat service at that address (`null`: finishing the setup page creates it). Embedding models are not listed.

`ollama.where` is `docker` (the `ollama` container of `docker-compose.yml`), `host` (an Ollama on this computer), `other` (an address of your own) or `null` (none); `hostAvailable` says whether an Ollama on this computer answers. An Ollama that does not answer is never an error: `reachable` is `false`, `note` says why, and no Ollama model counts as installed.

### `POST /v1/admin/installations`

Action token. Every field is optional; unknown fields are `400`.

```json
{
  "vectorStores": ["qdrant"],
  "embeddingModels": [{ "provider": "builtin", "model": "onnx-community/embeddinggemma-2-ONNX" }],
  "chatModels": ["gemma3:4b"],
  "ollama": "docker",
  "choices": {
    "vectorStoreId": "qdrant",
    "embedding": { "provider": "builtin", "model": "onnx-community/embeddinggemma-2-ONNX" },
    "chat": { "model": "gemma3:4b" },
    "createSample": true
  }
}
```

- `embeddingModels`: `provider` is `builtin` (any built-in model) or `ollama` (a model of the catalog); `chatModels` are models of the chat catalog. Anything else is `400`.
- `ollama`: needed when an Ollama model is asked and the server has no Ollama yet (`422 OLLAMA_REQUIRED`): `docker` installs the container, `host` uses the Ollama on this computer, which must answer already. Ignored when the server has an Ollama.
- `choices`: the setup page's answers. They are only kept with the installation, so that a reloaded page can finish with `POST /v1/admin/setup-wizard`. `embedding` can also be a model of an embedding service the tenant has already: `{ "provider": "openai-compatible", "model": "text-embedding-3-small", "serviceId": "openai-7b1c2d3e4f" }`.

Response `202` with `{ "installation": { ... } }`, as below. What is installed already is skipped, so the same request again is a retry. Several databases and models can be asked for at once; after a model was installed into Ollama, that Ollama is added to the tenant's embedding services or chat services (named "Ollama", once), so collections and the chat settings can choose the model. Errors: `409 INSTALLATION_RUNNING` (one at a time), `503 INSTALLER_UNAVAILABLE` when a container is asked and the helper does not answer (`details.reason`, and `details.manual` with the lines for exactly this request). The audit log records `installation_start` (what was asked) and, at the end, `installation_finish` (what became of each item).

### `GET /v1/admin/installations/current`

`{ "installation": null }`, or the running or last installation. It is read from memory, so a page can ask every second; after a restart of the server it is `null`.

```json
{
  "installation": {
    "id": "0c6f...", "status": "running", "startedAt": "2026-12-07T09:30:00.000Z", "finishedAt": null, "choices": null,
    "items": [
      { "id": "store:qdrant", "kind": "vector-store", "label": "Qdrant", "status": "ready", "percent": 100 },
      { "id": "ollama", "kind": "ollama", "label": "Ollama", "status": "downloading", "percent": 41, "doneBytes": 1408000000, "totalBytes": 3435000000 },
      { "id": "chat:gemma3:4b", "kind": "chat-model", "label": "Gemma 3 4B", "status": "waiting", "percent": null }
    ]
  }
}
```

The items run one after the other: databases, Ollama, models. One failed item does not stop the others (`status` is `failed` at the end), except that the models of an Ollama that failed fail too. An item goes from `waiting` over `downloading` and `starting` (the container starts, until it answers: up to 3 minutes) to `ready`, or to `failed` with `error: { code, message, hint }`:

| `error.code` | Meaning |
| --- | --- |
| `tls_inspection` | A proxy of the network re-signs the connection and its certificate is not trusted. For downloads inside the containers the hint names the line of `.env`: `EXTRA_CA_CERTS=<path of this computer's CA bundle>`, then `docker compose up -d` |
| `no_space` | The disk is full |
| `network` | The download server or the Ollama on this computer cannot be reached |
| `timeout` | A download made no progress, or a database or Ollama does not answer after its start |
| `installer` | The helper could not use Docker or write `.env`, or stopped answering |
| `failed` | Anything else |

## Defaults for new collections and the setup wizard

Which vector database and which embedding model a **new** collection uses when the request names none (admin panel: **Settings** > *Defaults for new collections*). Without a stored choice (`source: "fallback"`) it is the built-in model and the first installed vector database, as before. A collection can still pick any other installed database or model; existing collections keep theirs. Only an installed vector database can be chosen; others are [installed](#installations) first.

### `GET /v1/admin/collection-defaults`

Capability: `read` (everyone signed in).

```json
{
  "defaults": {
    "vectorStoreId": "chroma",
    "embedding": { "provider": "openai-compatible", "model": "bge-m3", "serviceId": "ollama-3c9a1f20d4" },
    "source": "stored",
    "updatedBy": "owner",
    "updatedAt": "2026-12-01T09:30:00.000Z"
  },
  "vectorStores": [
    { "id": "chroma", "kind": "chroma", "label": "Chroma" },
    { "id": "pgvector", "kind": "pgvector", "label": "pgvector (PostgreSQL)" }
  ]
}
```

`vectorStoreId` is always an installed store: a stored one that is no longer installed gives way to the first installed one. It is `null` while no database is installed.

### `PUT /v1/admin/collection-defaults`

Capability: `manageSettings` (admins), action token. Body: `{ "vectorStoreId": "pgvector", "embedding": { "provider": "openai-compatible", "model": "bge-m3", "serviceId": "ollama-3c9a1f20d4" } }`. It is checked like a collection create: the vector database must be installed (`422 VECTOR_STORE_NOT_INSTALLED` with `details.installed`), `serviceId` only goes with `openai-compatible` (`400`; left out, the default service as on a create), the service must exist (`404 EMBEDDING_SERVICE_NOT_FOUND`) and the model must be available (`422 UNAVAILABLE_MODEL`, `503 EMBEDDING_PROVIDER_UNREACHABLE`; free checks, nothing is downloaded or embedded). Response `200`: the same body as `GET`. The audit log records `collection_defaults_update` (store, provider, model and service id).

An Ollama model can be chosen without a service: `"embedding": { "provider": "openai-compatible", "model": "bge-m3", "source": "ollama" }` (no `serviceId`, or `null`) is a model of the Ollama of `RAG_OLLAMA_URL`, as `GET /v1/admin/setup-wizard` lists it. The server uses the tenant's embedding service with that base URL (compared without trailing slashes, `RAG_OLLAMA_URL` with or without `/v1`) and, when there is none, creates one named `Ollama` (`Ollama 2`, ... when the name is taken) through the same checks as `POST /v1/admin/embedding-services`; the audit log records it as `embedding_service_create` with `details.source: "ollama"`. The model is checked first (`422 UNAVAILABLE_MODEL` when it is not pulled, `503 EMBEDDING_PROVIDER_UNREACHABLE` when Ollama does not answer), so a refused request adds no service, and a repeated one never adds a second. Without `RAG_OLLAMA_URL` the answer is `422 EMBEDDING_PROVIDER_NOT_CONFIGURED`; `source` with the `builtin` provider is `400`, and with a `serviceId` it changes nothing.

An embedding service that is the default cannot be deleted: `DELETE /v1/admin/embedding-services/:serviceId` answers `409 EMBEDDING_SERVICE_IN_USE` with `details.collectionDefaults` until another default is saved.

### `GET /v1/admin/setup-wizard`

Capability: `read`. The one-time setup that follows the first admin: `required` is `true` from `POST /v1/admin/setup` until an admin finishes it, then `false` for good. Servers from before the wizard, and admins added any other way, have one only while no vector database is installed. The answer has every field of [`GET /v1/admin/installations`](#get-v1admininstallations) (what can be installed and what is, the installer helper and the running installation; left out in this example) and the fields below; the page has what was chosen installed first (`POST /v1/admin/installations`) and then finishes with `POST /v1/admin/setup-wizard`. The admin panel shows it in place of the dashboard to users with `manageSettings`.

```json
{
  "required": true,
  "embeddingServices": [
    { "id": "openai-7b1c2d3e4f", "name": "OpenAI", "reachable": true, "authOk": true, "modelCount": 1 }
  ],
  "defaults": { "vectorStoreId": "chroma", "embedding": { "provider": "builtin", "model": "onnx-community/embeddinggemma-2-ONNX", "serviceId": null }, "source": "fallback", "updatedBy": null, "updatedAt": null },
  "sample": { "name": "Sample documents", "willCreate": true }
}
```

`embeddingServices` are the tenant's embedding services (a free `GET /models` each; one that cannot be reached has `reachable: false` and no models). While no default is stored, `defaults.embedding` (here, in `GET /v1/admin/collection-defaults` and for a new collection that names no embedding) is the first installed model, the built-in one first, then Ollama's (using it adds the Ollama service); the built-in model is the default only when it is installed or when nothing is, and it is then downloaded on its first use. `sample.willCreate` says whether finishing creates the sample collection (first start, sample documents present, `RAG_SAMPLE_COLLECTION` not `false`).

### `POST /v1/admin/setup-wizard`

Capability: `manageSettings`, action token. Body: like `PUT /v1/admin/collection-defaults` plus `createSample` (default `true`): `{ "vectorStoreId": "chroma", "embedding": { "provider": "builtin", "model": "onnx-community/embeddinggemma-2-ONNX" }, "createSample": true }`. It saves the defaults (same checks and errors), marks the wizard done and, unless `createSample` is `false`, creates the **Sample documents** collection with these defaults and starts indexing it. On a new install this is when the sample collection is made, so nothing is downloaded before the model is chosen.

```json
{
  "required": false,
  "defaults": { "vectorStoreId": "chroma", "embedding": { "provider": "builtin", "model": "onnx-community/embeddinggemma-2-ONNX", "serviceId": null }, "source": "stored", "updatedBy": "owner", "updatedAt": "2026-12-01T09:30:00.000Z" },
  "sample": { "status": "created-and-indexing", "collectionId": "sample-documents-3k9x", "jobId": "6f1c..." }
}
```

Optional `"chat": { "model": "gemma3:4b", "source": "ollama" }` also chooses the chat model that writes the answers of `/query`: an installed model of `chatModels`. It is checked exactly as [`PUT /v1/admin/chat-settings`](#put-v1adminchat-settings) checks one, before anything is stored (`422 CHAT_MODEL_MISSING` when it is not pulled, `422 CHAT_MODEL_EMBEDDING_ONLY` for an embedding model, `422 CHAT_NOT_CONFIGURED` without `RAG_OLLAMA_URL`). Then the tenant's chat service at the Ollama address is used, or one named "Ollama" is created (once; audited as `chat_service_create`), and the choice is saved. The response has `"chat": { "serviceId", "serviceName", "model", "warnings" }`. Without `chat` (or with `null`) the response has `"chat": null`, the server stays search only and nothing about chat is created or changed.

`sample.status`: `created-and-indexing` (`collectionId`, `jobId`), `created-not-indexed` (`collectionId`, `reason`), `declined` (`createSample: false`), `not-first-start` (collections exist), `no-sample-documents`, `no-vector-store`, `disabled` (`RAG_SAMPLE_COLLECTION=false`) or `failed` (`reason`; the defaults are saved anyway). `409 SETUP_DONE` once the wizard is done (also for a second request at the same time); change the defaults with `PUT /v1/admin/collection-defaults` then. The audit log records `setup_wizard_complete`.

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
- `rerankModel`, `rerankCandidates`, `rerankMinScore` (see [Reranking](#reranking)). A create request without `rerankModel` gets the reranker of the defaults for new collections (none unless one was chosen); `null` means none
- `hybridSearch`, `keywordWeight` (see [Hybrid search](#hybrid-search))
- `neighbourPassages`, `neighbourWindow` (see [Neighbouring passages](#neighbouring-passages))
- `embeddingProvider`: `builtin` or `openai-compatible`
- `embeddingServiceId`: `openai-compatible` only; the id of one of the tenant's embedding services
- `embeddingModel`
- `sourceFolder`: a folder inside the server folders root to read the documents from instead of uploads (admins only, see [Server folders](#server-folders))
- `vectorStoreId`: the vector database the collection's index is built in, one of the installed stores (`GET /v1/admin/vector-stores`)

Behavior:

- Returns `201 Created` on success.
- Documents: every collection gets its own folder, `data/collections/<collection id>`. The folder is worked out from the collection id; a request never gives it, and `sourcePath` is not accepted (`400 INVALID_REQUEST_BODY`). Add the documents with the [files endpoints](#documents-of-a-collection). The one alternative is `sourceFolder`: a folder of the machine owner's server folders root, read instead of uploads (see [Server folders](#server-folders)).
- Embedding service (`openai-compatible` only): `embeddingServiceId` must be one of the tenant's services (`404 EMBEDDING_SERVICE_NOT_FOUND` otherwise; `400` with the `builtin` provider). Left out, the server picks the service of the tenant's default for new collections when that is one, else the tenant's only service; with several services it asks for `embeddingServiceId` (`400`), with none it returns `422 EMBEDDING_PROVIDER_NOT_CONFIGURED` (add a service first). The response's `collection.embeddingServiceId` shows the choice. Changing it later (PATCH) is a re-index field, like the model; a PATCH that switches a collection to `openai-compatible` without `embeddingServiceId` picks the service the same way.
- Vector store: omitted `vectorStoreId` means the tenant's default store (chosen on the setup page or under Settings, `GET /v1/admin/collection-defaults`; else the first installed one); a store that is not installed returns `422 VECTOR_STORE_NOT_INSTALLED` (`details.vectorStoreId`, `details.installedVectorStores`) and nothing is created; while no database is installed at all, the answer is `409 NO_VECTOR_STORE`. The response's `collection.vectorStoreId` shows the choice.
- Embedding: omitted `embeddingProvider` / `embeddingModel` mean the built-in model (`modelDefaults`). `openai-compatible` needs an explicit `embeddingModel` (otherwise `422 UNAVAILABLE_MODEL`). The stored provider and model belong to the collection and never change by themselves.
- Collections have no chat model. Sending `chatModel` (or any other unknown field) returns `400 INVALID_REQUEST_BODY`. The chat LLM used by `/query` is chosen per tenant and optional (see [chat services and the chat choice](#chat-services-and-the-chat-choice)).
- Omitted create fields are filled from the *New collections* settings and the model defaults.
- `chunkOverlap` must be smaller than `chunkSize`, checked after the defaults are filled in (`400 INVALID_REQUEST_BODY`, `details.issues[0].path` `["chunkOverlap"]`).
- A newly created collection starts as a logical record; it is not queryable until indexing produces an active version.
- Use `GET /v1/admin/config/defaults` to show backend defaults in the create form before save.
- Use `GET /v1/admin/models` to populate model autocomplete or datalist suggestions while still allowing free text.

### Update request

`PATCH /v1/admin/collections/:collectionId`

All fields above are optional on update. Limits are the same as on create (`retrievalK` at most 50). `chunkOverlap` must stay smaller than `chunkSize` on the merged result: a smaller `chunkSize` alone is refused (`400 INVALID_REQUEST_BODY`) when the stored overlap would not fit, and nothing is saved. `embeddingServiceId` cannot be cleared with `null`: send another service id, or switch the collection to `builtin`.

Special cases:

- `description: null` clears the description.
- `sourceFolder` (a string, never `null`) changes the folder of a collection that already reads a server folder; see [Server folders](#server-folders). A collection that reads uploads cannot start reading a folder (`400 COLLECTION_SOURCE_FIXED`), and a folder collection cannot go back to uploads.
- Which changes apply at once and which need a reindex: [below](#immediate-vs-reindex-bound-fields).

## Immediate vs Reindex-Bound Fields

Validation classifies changed fields into two groups:

Immediate fields:

- `displayName`
- `description`
- `retrievalK`
- `retrievalDistanceThreshold`
- `rerankModel`, `rerankCandidates`, `rerankMinScore` (see [Reranking](#reranking); never touch the index)
- `hybridSearch`, `keywordWeight` (see [Hybrid search](#hybrid-search); never touch the index)
- `neighbourPassages`, `neighbourWindow` (see [Neighbouring passages](#neighbouring-passages); never touch the index)
- `systemPrompt` (see [The system prompt of answers](#the-system-prompt-of-answers); it never touches the index)

Reindex-bound fields:

- `distanceMetric`
- `chunkSize`
- `chunkOverlap`
- `embeddingProvider`
- `embeddingModel`
- `embeddingServiceId`
- `sourceFolder` (see [Server folders](#server-folders))
- `vectorStoreId`

If any reindex-bound field changes, the backend persists the configuration but expects a reindex before the indexed snapshot fully matches the desired settings.

Moving a collection to another vector store (`vectorStoreId`) is cheap: searches keep reading the active index in its old store until the next re-index, and that re-index (`mode: "auto"`) copies every stored chunk and vector from the old store into the new one instead of embedding again (`CHUNKS_REUSED` events, `reusedChunkCount`). Files that changed meanwhile are embedded as usual. The old index is retired in its own store and deleted there by cleanup. Only a change that also needs new vectors (embedding, chunking, metric) rebuilds everything. The two calls: [Move a collection to another vector database](./http_workflows.md#move-a-collection-to-another-vector-database).

This classification applies to `PATCH` (update). On **create**, only `displayName`, `description`, the rerank fields (`rerankModel`, `rerankCandidates`, `rerankMinScore`), the hybrid search fields (`hybridSearch`, `keywordWeight`) and the neighbouring passages fields (`neighbourPassages`, `neighbourWindow`) are treated as immediate; every other field (including `retrievalK`, `retrievalDistanceThreshold`, and `distanceMetric`) is reported under `impact.reindexFields`, because a new collection must be indexed before any indexed setting takes effect.

## Reranking

A collection can rerank its search results with a built-in cross-encoder model: it reads each candidate passage together with the question and puts the best first. All three fields are optional and nullable on create and `PATCH`, apply at once and never need a re-index:

| Field | Meaning |
| --- | --- |
| `rerankModel` | A model id from [`GET /v1/admin/models`](#get-v1adminmodels) (`rerankModels`); `null` = off. Any other id is `400 INVALID_REQUEST_BODY`. |
| `rerankCandidates` | How many passages are scored per search, 5-50; `null` = the server default (`GET /v1/admin/server-info` `reranking.defaultCandidates`). At least `retrievalK` are always scored. |
| `rerankMinScore` | 0-1; passages scoring lower are left out; `null` = no filter. If none is left, the search finds nothing, exactly as when the distance threshold removes everything. |

- The model is downloaded into the model cache (`RAG_EMBEDDING_CACHE_DIR`, `models/`) in the background as soon as a collection turns it on (about 303 MB for the one model, `Horizon-Labs/multilingual-reranker-small`, multilingual, Apache-2.0); it is not part of the Docker image. At server start, models used by a collection and already downloaded are loaded.
- Admin responses for a collection with `rerankModel` set include `rerankModelState`: `{ "state": "not_downloaded" | "downloading" | "loading" | "ready" | "failed", "error"?: string }`.
- Until the model is `ready`, searches keep working: the passages come back in vector order (fused order with [hybrid search](#hybrid-search)) and the response says `rerank.applied: false` with a `reason` (see [user_api_endpoints.md](./user_api_endpoints.md#reranking)).
- How a reranked search runs and how much it costs under load: [concurrency.md](./concurrency.md#reranking).

## Hybrid search

A collection can search by keywords as well as by meaning. Next to the vector search in its vector database (any of them), every index also gets a keyword index (SQLite FTS5, BM25 ranking), built while indexing. When a collection has hybrid search on, a search runs both and merges the two rankings (weighted Reciprocal Rank Fusion, constant 60). It helps when questions contain exact terms: product codes, article numbers, names, abbreviations. Both fields are optional on create and `PATCH`, apply at once and never need a re-index:

| Field | Meaning |
| --- | --- |
| `hybridSearch` | `true` or `false`. Left out on create = the setting `hybridSearch` (group *New collections*, **on** by default; also `GET /v1/admin/config/defaults` `collectionDefaults.hybridSearch`). Collections that existed before hybrid search have `false` until it is switched on. |
| `keywordWeight` | 0.1-10; `null` = 1 (the keyword ranking counts as much as the vector ranking). Higher = keyword matches count more. Outside the range is `400 INVALID_REQUEST_BODY`. The limits are in `GET /v1/admin/server-info` `hybridSearch`. |

- Admin responses for a collection with an active index include `keywordIndex`: `"ready"` or `"missing"`, also while `hybridSearch` is `false`, so a form can tell whether switching it on works at once. A `missing` keyword index does not change `indexState`. An index without a keyword index (`missing`, for example one built before this version): searches then run on vectors only and the response says so (`keyword.applied: false`, `reason: keyword_index_missing`) until the next re-index. An incremental re-index builds it without embedding anything again, so it is cheap.
- Switching hybrid search on or off, or changing `keywordWeight`, never needs a re-index; only a `missing` keyword index does. The keyword index is built for every index, also while hybrid search is off, so switching it on works at once. `keywordWeight` can be set while hybrid search is off; it is kept.
- How a hybrid search runs, how words are matched and what the response carries: [user_api_endpoints.md](./user_api_endpoints.md#hybrid-search).

## Neighbouring passages

A collection can also return each passage found together with the chunks around it, in the same file, as context passages (the response gets `context`; `query` gives it to the chat model), because an answer often continues across a chunk boundary. It applies to `retrieve` and `query`: the passages found, their order and their scores never change. The terms (chunk, passage found, neighbouring chunks, context passage) are in [Terms](./user_api_endpoints.md#terms). Both fields are optional on create and `PATCH`, apply at once and never need a re-index:

| Field | Meaning |
| --- | --- |
| `neighbourPassages` | `true` or `false`. Left out on create = the setting `neighbourPassages` (group *New collections*, **on** by default; also `GET /v1/admin/config/defaults` `collectionDefaults.neighbourPassages`). Collections that existed before neighbouring passages have `false` until it is switched on. |
| `neighbourWindow` | 1-3 chunks on each side of a passage found; `null` = 1 (the default). Outside the range is `400 INVALID_REQUEST_BODY`. The limits are in `GET /v1/admin/server-info` `neighbourPassages`. |

- Switching neighbouring passages on or off, or changing `neighbourWindow`, never needs a re-index. `neighbourWindow` can be set while they are off; it is kept.
- How it works, how the context limit interacts with it and what the response carries: [user_api_endpoints.md](./user_api_endpoints.md#neighbouring-passages).

## Live Read Model vs Desired Model

- A collection stores the desired `embeddingProvider` / `embeddingModel` and the `activeEmbeddingProvider` / `activeEmbeddingModel` its active index was built with; the same for the store: `vectorStoreId` (desired) and `activeVectorStoreId` (where the active index is, what reads use).
- Updating `embeddingProvider`, `embeddingModel` or `embeddingServiceId` does not immediately change the embedding used by public RAG reads: until the next successful reindex completes, `query` and `retrieve` keep using the collection's snapshotted `activeEmbeddingProvider` / `activeEmbeddingModel`. Reads never fall back to the configured default embedding. So an admin save can succeed while the public query path still runs on the previous embedding.
- The public readiness payload shows both: `modelAvailability.embeddingProvider` / `embeddingModel` (live reads) and `modelAvailability.desiredEmbeddingProvider` / `desiredEmbeddingModel` when they differ (see [collection readiness](./user_api_endpoints.md#get-v1ragcollectionscollectionidready)).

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

- `systemPrompt` (optional string, 1 to 8000 characters) gives the new collection its own prompt for answers. Left out, the collection follows the default. `POST /v1/admin/collections/validate` accepts it too. See [The system prompt of answers](#the-system-prompt-of-answers).
- Before saving, the backend runs a cheap embedding preflight on the resolved `embeddingProvider` / `embeddingModel`. It never downloads a model or runs an embedding. The optional chat LLM is not checked: collections can be created and indexed without it.
  - `builtin`: the model must be in the built-in catalog. A model that is not downloaded yet is fine; it is downloaded at the start of the first indexing.
  - `openai-compatible`: the collection's embedding service must exist, and a free `GET /models` on it must succeed and (when the service lists models) include the model.
- On failure nothing is created:
  - `422 UNAVAILABLE_MODEL`: no model for `openai-compatible`, a built-in model outside the catalog (`details.availableModels` is the catalog), or a model the embedding service does not offer (`details.availableModels` from its `GET /models`).
  - `422 EMBEDDING_PROVIDER_NOT_CONFIGURED`: `openai-compatible` was chosen but the tenant has no embedding service yet (add one under Embedding services), or the chosen service was removed.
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
- `embeddingProvider` / `embeddingModel` are the saved (desired) embedding used by the next reindex; `activeEmbeddingProvider` / `activeEmbeddingModel` are what the active index was built with (see [Live Read Model vs Desired Model](#live-read-model-vs-desired-model)). The active pair is absent until the first successful reindex.
- `systemPrompt` is the collection's own prompt and is absent while it follows the default; `effectiveSystemPrompt` is the text `/query` answers with and `systemPromptSource` (`collection`, `tenant` or `builtin`) says where it comes from. The public API never returns any of the three. See [The system prompt of answers](#the-system-prompt-of-answers).
- `sourceFolder` is the server folder the collection reads (relative to the server folders root, `/` separators, for example `hr/policies`) or `null` for uploaded documents. Admin routes only: the public API never returns it. The index snapshots (`activeSnapshot` / `desiredSnapshot`) carry it too, so changing the folder lists `sourceFolder` in `changedFields`. See [Server folders](#server-folders).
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
- `accessKeyId`
- `status` (`started`, `succeeded`, `failed`, `rejected`, `skipped` or `cancelled`; anything else is `400 INVALID_REQUEST_BODY`)
- `limit`
- `cursor`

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
      "physicalCollection": "rag_default_col-123_20260701t112000_000z",
      "latencyMs": 1840,
      "accessKeyId": "key_abc",
      "details": {
        "method": "POST",
        "path": "/v1/rag/collections/col_123/query",
        "statusCode": 200,
        "accessKeyName": "Help site",
        "origin": "https://help.example.com",
        "timings": { "totalMs": 1840 },
        "k": 5,
        "retrievedCount": 5,
        "sourceCount": 3,
        "topDistance": 0.41,
        "rerank": { "model": "Horizon-Labs/multilingual-reranker-small", "applied": true, "candidates": 10 },
        "keyword": { "applied": true, "matches": 12 },
        "neighbours": { "applied": true, "window": 1, "added": 3 },
        "answered": true,
        "chatServiceId": "chat_1",
        "chatModel": "llama3.1",
        "tokens": { "input": 812, "output": 96, "total": 908 },
        "stream": false
      }
    }
  ],
  "nextCursor": "opaque-cursor"
}
```

Notes:

- `collectionId`, `operation`, `accessKeyId` and `status` are optional filters; each can be supplied multiple times for an OR filter over exact matches. An `accessKeyId` of another tenant matches nothing (no error).
- `answered=false` lists the questions the documents could not answer (`answered=true` the answered ones); rows that are not queries match neither.
- Recorded operations include `collection_create`, `collection_update`, `delete` (collection), `document_upload`, `document_delete`, `reindex`, `job_cancel`, `job_delete`, `job_delete_batch`, `access_key_create`, `access_key_update`, `access_key_delete`, `user_create`, `user_update`, `user_delete`, `password_change`, `admin_setup`, `settings_update`, `collection_defaults_update`, `setup_wizard_complete`, `embedding_service_create`, `embedding_service_update`, `embedding_service_delete`, `chat_service_create`, `chat_service_update`, `chat_service_delete`, `chat_settings_update`, `chat_settings_reset`, `chat_system_prompt_update`, `chat_system_prompt_reset`, `query` and `retrieve`, plus index job events (`index_job`) and the security events below. Reading a job (`GET /v1/admin/jobs/:jobId` and `/events`) is not recorded. `GET /v1/admin/audit-log/operations` lists the ones in the tenant's log.
- When `collectionId` is provided, the route applies the same tenant visibility checks as other collection-scoped admin endpoints, one collection at a time.
- Another tenant's collection returns `403 COLLECTION_FORBIDDEN`; an unknown collection returns `404 COLLECTION_NOT_FOUND`.
- `limit` is capped by the backend, and `nextCursor` is opaque.
- The endpoint is tenant-scoped and returns `Cache-Control: no-store`.
- `details` is safe JSON metadata for operator troubleshooting; render it with escaped text, not raw HTML. `details.path` is the full request path.

**Who and from where.** Every row can carry:

- `accessKeyId`: the collection access key a public request used. Such rows have no `userId` (it is absent, not `"access-key"`); `details.accessKeyName` and `details.origin` (the website, when the browser sent one) say which key and site. With the setting `auditClientDetails` on, `details.userAgent` (cut to 200 characters) is added.
- `clientIp`: the client's address, which follows [`RAG_TRUST_PROXY`](./configuration.md#the-machine-env). Always written for `/v1/admin` requests, refusals (`access_denied`) and sign-ins; for public `/v1/rag` requests only with the setting `auditClientDetails` (off by default: personal data). Neither is ever taken from a header the client controls. A public row without a key or admin session whose `userId` came from the caller's own `x-user-id` header carries `details.userFromHeader: true` (the panel marks it "unverified").

**One row per query or retrieve.** The HTTP request writes the only row (the retrieval code writes none of its own), with the outcome in `details`:

- `timings`, `k`, `retrievedCount`, `sourceCount`, `topDistance`, `topRerankScore`, `stream`.
- `rerank`: `{ model, applied, reason, candidates, error? }`.
- `keyword`: `{ applied, reason?, matches, error? }`, only for a collection with hybrid search (`error` with `reason: "failed"`).
- `neighbours`: `{ applied, window, added }`, only for a retrieve or query of a collection with neighbouring passages on (`applied: false` when loading them failed).
- `answered`: `true`, or `false` when the documents did not hold the answer. Such a row is `succeeded` with no `errorCode`: the request worked and nothing was made up. The client still got `422`; the code is in `noAnswerReason` (`NO_RELEVANT_CONTEXT` or `ANSWER_NOT_IN_RETRIEVED_CONTEXT`).
- `chatServiceId`, `chatModel`, and `tokens` (`{ input, output, total }`) when the model's usage report gives them.
- On a failure: `cause`, `stage` and `waitedMs`. The row's `message` is the error the client got (left out for `INTERNAL_ERROR`).
- A client that disconnects before the end gives a row with status `failed`, `499`, `errorCode: CLIENT_CLOSED_REQUEST` and `cause: client_closed`.
- `question`: only with the setting `auditQuestionText` (off by default: personal data), the first 500 characters. Answers are never kept.

**Rate-limit rows.** A `429` is one row with status `rejected` and `errorCode: RATE_LIMIT_EXCEEDED`, with `details.rateLimitKey`, `limit`, `resetAt` and `retryAfterMs`. At most one row a minute per rate-limit bucket; `details.suppressed` says how many were left out since the last row (limits: [operations.md](./operations.md#logs-and-timings)).

**Security events.**

- `access_denied` (status `rejected`): a public request that was refused: `ACCESS_KEY_INVALID` (wrong or deleted key), `ACCESS_KEY_ORIGIN_NOT_ALLOWED` (website not allowed), `ACCESS_KEY_REQUIRED`, or `COLLECTION_NOT_FOUND` for a key asking for another collection. `accessKeyId` is set only when the key is valid; for an unknown token `details.keyFingerprint` holds an 8-hex SHA-256 fingerprint of the token sent (never the token). `details` carries `origin`, and `requestedCollection` when the caller is unknown (`collectionId` is set only for a valid key). The tenant is the key's, or the server's organisation; `x-tenant-id` is never used. CORS preflights are not logged.
- `login_succeeded`, `login_failed`, `login_locked` (`rejected`, 429) and `logout`: with the user name tried (lower case, at most 64 characters, control characters replaced), `clientIp` and `details.userAgent`. The password is never recorded. Admin requests without a session (any 4xx) name no user and use the default tenant: `x-user-id` and `x-tenant-id` are never taken for them.
- Flood guard: refusals, failed sign-ins and unauthenticated admin requests are written at most once a minute per caller, with a cap per address and overall; the next row carries `details.suppressed`. Numbers and the worst case: [operations.md](./operations.md#logs-and-timings).
- A chat or embedding provider's own error text is not kept as a row's `message`; only the code and a generic message are.

**Changes record values, never secrets.** Update rows say what changed and from what to what; lists, objects and secrets are never written as values:

- `settings_update`: `details.changedSettings` (the keys) and `details.changes` (`{ key: { from, to } }`, effective values; a reset records the default; a value saved unchanged is not listed).
- `collection_update`: `details.changedFields` and `details.changes` with from/to for the short fields (`displayName`, embedding provider, model and service, `distanceMetric`, `chunkSize`, `chunkOverlap`, `retrievalK`, `retrievalDistanceThreshold`, the rerank fields, `hybridSearch`, `keywordWeight`, `neighbourPassages`, `neighbourWindow`). `description` and `systemPrompt` are only listed as changed; no `sourceFolder` values.
- `embedding_service_update` and `chat_service_update`: `changedFields` and `changes` for `displayName`, `baseUrl` (without user, password, query or fragment) and `maxParallelRequests`. The API key is only listed as `changed` or `removed`.
- `chat_settings_update`: `changedFields` and from/to of `{ serviceId, model }`. `chat_system_prompt_update`: only that it changed.

### `GET /v1/admin/audit-log/operations`

The distinct operation names in the tenant's audit log, sorted, for an operation filter: `{ "operations": ["document_upload", "query", "reindex"] }`. Capability: `read`. Returns `Cache-Control: no-store`.

### `GET /v1/admin/audit-log/access-keys`

The access keys that appear in the tenant's audit log, for an access key filter: `{ "accessKeys": [{ "id": "key_abc", "name": "Help site", "collectionId": "col_123", "deleted": false }] }`. `name` is the key's current name, or for a deleted key (`deleted: true`, `collectionId: null`) the last name the log recorded. Capability: `read`. Returns `Cache-Control: no-store`.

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
- `sourceFolder` is a re-index field (it appears under `impact.reindexFields`). The documents check looks at the collection's current folder: for a folder collection an empty folder is the blocker `NO_INDEXABLE_DOCUMENTS` (message: `The server folder "hr/policies" has no indexable documents.`, action: add supported documents to the collection's server folder, then re-index).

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

- Unknown body keys (including `chatModel`) are rejected with `400 INVALID_REQUEST_BODY`, as on create.
- `systemPrompt` (a string, or `null` for "back to the default") sets the collection's own prompt for answers; it applies on the next `/query`, with no re-index. Details: [The system prompt of answers](#the-system-prompt-of-answers).
- `sourceFolder` (a string) needs `manageSourceFolders` (`403 FORBIDDEN` otherwise, so an operator can edit the other fields of a folder collection but not its folder) and is refused while an index job is queued or running (`409 COLLECTION_INDEX_ALREADY_RUNNING`). The audit log's `changedFields` of the update include `sourceFolder`. Details: [Server folders](#server-folders).
- Patching reindex-bound fields usually changes `collection.indexState` to `reindex_required`; reads keep using the active embedding until then (see [Live Read Model vs Desired Model](#live-read-model-vs-desired-model)).
- `PATCH` itself does not run the embedding preflight; use the validate endpoint to check a new embedding first (embedding readiness codes such as `EMBEDDING_MODEL_UNSUPPORTED`, `EMBEDDING_PROVIDER_NOT_CONFIGURED`, `EMBEDDING_PROVIDER_UNREACHABLE`, `EMBEDDING_PROVIDER_AUTH_FAILED`, `EMBEDDING_MODEL_MISSING` appear as blockers, `EMBEDDING_MODEL_NOT_DOWNLOADED` / `EMBEDDING_MODEL_UNVERIFIED` as warnings). The reindex preflight checks it again before a job starts.

### `DELETE /v1/admin/collections/:collectionId`

Soft-deletes the collection and returns `204 No Content`.

Behavior:

- The collection disappears from subsequent public and admin lookups.
- Any running jobs associated with the collection are aborted.
- The collection's documents folder (`data/collections/<collection id>`) and its documents are deleted. A [server folder](#server-folders) the collection read is never touched.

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
- Before queueing, the backend runs the same cheap embedding preflight as create on the collection's saved `embeddingProvider` / `embeddingModel` (the job builds with that pair). It never downloads or embeds: a built-in model only has to be in the catalog (if it is not downloaded yet, the job downloads it once before embedding), and an `openai-compatible` model is checked with a free `GET /models` on the collection's embedding service. On failure no job starts: `422 UNAVAILABLE_MODEL`, `422 EMBEDDING_PROVIDER_NOT_CONFIGURED`, or `503 EMBEDDING_PROVIDER_UNREACHABLE`. The chat LLM is never involved in indexing, so a retrieve-only deployment can still index.
- When the job succeeds, the collection's `activeEmbeddingProvider` / `activeEmbeddingModel` become the job's `targetEmbeddingProvider` / `targetEmbeddingModel`.
- Reindex is one of the rate-limited operations ([operations.md](./operations.md#limits)).
- A job of a collection without documents fails with "This collection has no indexable documents. Upload documents (.txt, .md, .pdf, .doc, .docx, .pptx, .html, .htm, .csv, .xlsx), then re-index."
- A job of a [server folder](#server-folders) collection reads the folder instead: an empty folder fails it with "The server folder of this collection has no indexable documents (.txt, .md, ...)." (the supported extensions); a folder that is gone fails it with the `INVALID_SOURCE_FOLDER` message. Its `SOURCE_ANALYSIS_STARTED` event has `details.sourceFolder` (uploads: `details.sourcePath`). The re-index is also started by the server's periodic folder check (user `system:folder-scan`).

## Embedding services

Connections to OpenAI-compatible embedding APIs, per tenant. A collection with the `openai-compatible` provider uses one (`embeddingServiceId`). Changes take effect immediately: clients and checks are cached per service and are rebuilt when its URL or key changes, so no restart is needed. The admin panel's **Embedding services** view uses exactly these endpoints.

- The `builtin` entry is the built-in model that runs inside the backend. It is listed first, read-only, with its `models` and `collectionCount`, so the list shows every embedding the tenant's collections can use. It is not a connection: a collection picks it with `"embeddingProvider": "builtin"` (`embeddingServiceId: "builtin"` returns `400`); `PATCH`/`DELETE` return `409 EMBEDDING_SERVICE_READ_ONLY` and `/test` returns `400`. It is not part of `GET /v1/admin/models` `embeddingServices`.
- There is no service from `.env`: every service is added here, in the panel or with `POST`. Which service a new `openai-compatible` collection gets is described under [Create request](#create-request).
- API keys are stored in plain text in the registry (`data/registry.sqlite`) and never returned: responses only say `apiKeyConfigured`. They are redacted from error messages and job errors.
- Managing services needs the `manageEmbeddingServices` capability (admin role).
- Whoever manages a service decides where document text is sent for embedding, and the server makes requests to the URL given (`http`/`https` only; redirects are never followed, neither in checks nor in embedding requests).

### `GET /v1/admin/embedding-services`

```json
{
  "services": [
    { "id": "builtin", "name": "Inside RAGStation (retrieval models)", "baseUrl": null, "apiKeyConfigured": false, "source": "builtin", "readOnly": true, "configured": true, "collectionCount": 3, "models": ["onnx-community/embeddinggemma-2-ONNX"] },
    { "id": "openai-4f2a9c1b7e", "name": "OpenAI", "baseUrl": "https://api.openai.com/v1", "apiKeyConfigured": true, "maxParallelRequests": 4, "source": "panel", "readOnly": false, "configured": true, "collectionCount": 1, "createdAt": "2026-11-19T10:00:00.000Z", "updatedAt": "2026-11-19T10:05:00.000Z" }
  ],
  "warnings": []
}
```

`collectionCount` counts the collections whose saved or active embedding uses the service. `maxParallelRequests` is how many indexing calls the service gets at once (the merged search call always goes beside them); the built-in model has none (one call at a time).

### `POST /v1/admin/embedding-services`

`{ "name": "OpenAI", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-...", "maxParallelRequests": 4 }` → `201 { "service": {...}, "warnings": [...] }`. `apiKey` is optional; `maxParallelRequests` (1 to 64, default 1) is how many requests the service really handles at once: RAGStation cannot check it, sends at most that many and queues the rest; `baseUrl` must be `http(s)` (a trailing `/` is removed); names are unique per tenant (`400` otherwise). When another service already uses the same URL, the request still succeeds and `warnings` says which one; that is fine with a different API key. `PATCH` with a new `baseUrl` warns the same way.

### `PATCH /v1/admin/embedding-services/:serviceId`

Any of `name`, `baseUrl`, `apiKey` (`null` removes the stored key; leaving it out keeps it), `maxParallelRequests`. Collections that use the service pick up the change on their next request, without a restart; no re-index is needed (the model is unchanged).

### `DELETE /v1/admin/embedding-services/:serviceId`

`204`, or `409 EMBEDDING_SERVICE_IN_USE` with `details.collections` (`[{ id, displayName }]`) while any collection still uses it; switch those collections to another service and re-index, or delete them, first. Also `409 EMBEDDING_SERVICE_IN_USE`, with `details.collectionDefaults`, while it is the [default for new collections](#defaults-for-new-collections-and-the-setup-wizard).

### `POST /v1/admin/embedding-services/test`

`{ "serviceId": "openai-4f2a9c1b7e" }` (a saved service) or `{ "baseUrl": "...", "apiKey": "..." }` (before saving). A free `GET {baseUrl}/models`; nothing is embedded and nothing is stored. Response: `{ "id", "name", "reachable", "authOk", "models": [...], "error"?, "ok" }`. Needs `manageEmbeddingServices` but no action token (like validate).

## Retrieval models

Embedding and rerank models that run inside the backend (transformers.js, CPU), next to the ones that ship with it. **Server-wide, not per tenant** (a model is a file on this server's disk, in `models/`), and **admin only**: every route needs the `manageRetrievalModels` capability, reads included. The panel's **Retrieval models** view uses exactly these endpoints.

- Only **public, non-gated** models from huggingface.co with ONNX weights can be added: `onnx/model_quantized.onnx` (q8) is preferred, else `onnx/model.onnx` (fp32). Anything else is `400 RETRIEVAL_MODEL_NOT_SUPPORTED` with the reason.
- Flow: **check** (reads the hub, downloads nothing) → **add** (`202`; the model is stored as `downloading`, then downloaded and tested in the background, see below) → `ready`, or `failed` with the reason in `error` → **retry** (failed only) → **delete**. Poll `GET` to follow the state; a restart during a download resumes it.
- **The test and automatic tuning.** After the download every model gets the same mini-test: 10 questions (5 Turkish, 5 English), each with one passage that answers it. An embedding model must give finite unit vectors; the server tries the three poolings (`mean`, `cls`, `last_token`) and keeps the stored settings unless another one ranks the right passages clearly higher (at least 0.1 MRR; any gain when the settings came from `default`, i.e. nothing known about the model). Prefixes documented by the model (`model files`, `original model files`) or typed by the admin are kept: ten questions must not override them; only guessed ones (`model family`) are also tried without. A reranker must give finite scores. The result is `testHitAt1` (share of questions whose own passage came first, 0 to 1) and a `note` saying what changed ("Pooling changed from mean to last token after the test ...") or, when `testHitAt1` is below 0.6, "Low test score: ..." (the model is still `ready`). A model that gives no vectors or scores is `failed`.
- **Pooling and prefixes are fixed once the test is done** (embedding only): changing them would make new vectors differ from indexed ones. To change them, delete the model and add it again.
- Catalog models (the built-in embedding and rerank model) are listed with `source: "catalog"`, always `ready`, and can be neither changed nor removed (`400 RETRIEVAL_MODEL_NOT_SUPPORTED`). A ready model appears in the model choices of collections (`embeddingModel` with the `builtin` provider, `rerankModel`).

### `GET /v1/admin/retrieval-models`

`{ "models": [{ "id", "kind": "embedding"|"rerank", "source": "catalog"|"added", "dtype": "q8"|"fp32", "sizeMb", "license", "state": "downloading"|"ready"|"failed", "error", "pooling", "queryPrefix", "documentPrefix", "dimensions", "testHitAt1", "note", "createdBy", "createdAt", "usedBy": [{ "tenantId", "collectionId", "displayName", "as": "embedding"|"rerank" }] }] }`. `usedBy` covers every tenant (deleted, i.e. archived, collections do not count). `progress` is `null` except for a downloading model: `{ "phase": "downloading"|"testing", "downloadedMb", "totalMb", "step"?, "steps"? }` (in memory; `testing` with `step`/`steps` while an embedding model is tried in its candidate poolings).

### `POST /v1/admin/retrieval-models/check`

`{ "model": "Xenova/multilingual-e5-small", "kind": "embedding" }` → `200 { "check": { "model", "kind", "dtype", "files", "sizeMb", "license", "pipelineTag", "pooling", "queryPrefix", "documentPrefix", "suggestionsFrom", "maxLength", "warnings" } }`. For an embedding model `pooling` and the prefixes are suggestions (`suggestionsFrom`: `model files` = the repository's sentence-transformers files, `original model files` = the same files of the model it was made from (`base_model` on its card; ONNX copies often lack them), `model family` or `default`) to show before adding; the test after the download may still switch to better ones. The stored model also carries `suggestionsFrom` (`admin` when the request changed a suggested value). `409 RETRIEVAL_MODEL_EXISTS` for a catalog model, `502 MODEL_HUB_UNREACHABLE` when Hugging Face cannot be reached. Needs no action token (like the connection tests).

### `POST /v1/admin/retrieval-models`

`{ "model", "kind", "pooling"?: "mean"|"cls"|"last_token", "queryPrefix"?, "documentPrefix"? }` (pooling and prefixes embedding only; the check's suggestions when left out) → `202 { "model": {...} }` in state `downloading`. The server checks the hub again (the client's check is not trusted) and the free disk space (`507 NOT_ENOUGH_DISK_SPACE`); `409 RETRIEVAL_MODEL_EXISTS` when the model is in the catalog or already added. Audit: `retrieval_model_add` with `details.modelId` and `details.kind`.

### `POST /v1/admin/retrieval-models/:owner/:name/retry`

For a `failed` model: `202 { "model": {...} }`, downloading again. `409 RETRIEVAL_MODEL_STATE_CONFLICT` when the model is not failed, `404 RETRIEVAL_MODEL_NOT_FOUND` when it was never added. Audit: `retrieval_model_retry`.

### `DELETE /v1/admin/retrieval-models/:owner/:name`

`204`; the model's files are deleted from `models/`. `409 RETRIEVAL_MODEL_IN_USE` with `details.usedBy` (same shape as in the list) while any collection uses it; switch those collections to another model first. On a model that is still `downloading` it cancels the download (the loader stops and the partial files are deleted) and answers `204` too. Catalog models: `400 RETRIEVAL_MODEL_NOT_SUPPORTED`. Audit: `retrieval_model_delete`.

All routes answer `503 UNAVAILABLE_MODEL` when the server runs without retrieval model support. The model id is `owner/name` as on Hugging Face, two path segments.

## Chat services and the chat choice

The optional chat LLM that answers `/query` (`POST /v1/rag/collections/:id/query`). Two parts:

- **Chat services**: connections to OpenAI-compatible chat completions APIs (Ollama `/v1`, OpenAI, OpenRouter, LM Studio, vLLM, ...), per tenant. Same endpoints and rules as the [embedding services](#embedding-services), under `/v1/admin/chat-services`.
- **The chat choice** (`/v1/admin/chat-settings`): which chat service and model answer `/query` for the tenant. One choice per tenant, used by all its collections.

Which chat LLM answers `/query`:

1. the tenant's choice, when it has one (`source: "tenant"`);
2. otherwise none: the tenant is retrieve-only and `/query` returns `503 CHAT_NOT_CONFIGURED` (`source: "none"`). Nothing comes from `.env`.

If the chosen service stops existing, `/query` returns `503 CHAT_NOT_CONFIGURED` with the reason; it never falls back to another service. Every change takes effect on the next request; no restart is needed. `temperature`, `maxTokens` and `maxContextTokens` are server settings (Settings > Answers, see [Server settings](#server-settings)) and apply to every chat service.

The choice decides where questions and retrieved document text are sent, so changing services or the choice needs the `manageChatServices` capability (admin role). Keys and URLs follow the same rules as for embedding services (plain text in the registry, never returned, `http`/`https` only, no redirects).

### `GET /v1/admin/chat-services`

```json
{
  "services": [
    { "id": "openrouter-8c1d2e3f4a", "name": "OpenRouter", "baseUrl": "https://openrouter.ai/api/v1", "apiKeyConfigured": true, "maxParallelRequests": 4, "source": "panel", "readOnly": false, "configured": true, "inUse": true, "createdAt": "2026-11-20T10:00:00.000Z", "updatedAt": "2026-11-20T10:00:00.000Z" }
  ],
  "warnings": []
}
```

`inUse` marks the service that answers `/query` for the tenant now (its choice; none is in use while there is no choice). `maxParallelRequests` is how many answers the service generates at once, as its admin set it. There is no read-only server entry: every chat service is added in the panel.

**The LLM is outside RAGStation.** Set `maxParallelRequests` to what the LLM server really handles; why, and what happens with a higher value: [concurrency.md](./concurrency.md#query-and-the-llm). The statement itself is returned as `generation.note` by `GET /v1/admin/server-info`.

### `POST /v1/admin/chat-services`, `PATCH /v1/admin/chat-services/:serviceId`, `POST /v1/admin/chat-services/test`

The same bodies and responses as the embedding services endpoints: `{ "name", "baseUrl", "apiKey"?, "maxParallelRequests"? }` → `201 { "service", "warnings" }`; `PATCH` takes any of `name`, `baseUrl`, `apiKey` (`null` removes the key), `maxParallelRequests` (1 to 64) and the next `/query` uses the change, without a restart; `/test` takes `{ "serviceId" }` or `{ "baseUrl", "apiKey"? }` and makes a free `GET {baseUrl}/models` (no generation, nothing stored). Names are unique per tenant; a URL that another chat service already uses only adds a warning.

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

- `source`: `tenant` (a choice was saved) or `none` (no choice: retrieve-only, `/query` returns `503 CHAT_NOT_CONFIGURED`; `serviceId` and `model` are `null`).
- `status.code` is one of the readiness codes: `CHAT_MODEL_AVAILABLE`, `CHAT_MODEL_UNVERIFIED` (the service does not list models), `CHAT_MODEL_MISSING`, `CHAT_PROVIDER_UNREACHABLE`, `CHAT_PROVIDER_AUTH_FAILED`, `CHAT_SERVICE_NOT_FOUND` (the chosen service is gone) or `CHAT_NOT_CONFIGURED`.
- `updatedAt` / `updatedBy` are `null` when there is no saved choice.

### `PUT /v1/admin/chat-settings`

`{ "serviceId": "openrouter-8c1d2e3f4a", "model": "openai/gpt-4o-mini" }` → `200 { "settings": {...as GET}, "warnings": [...] }`. `serviceId` is the id of one of the tenant's chat services.

- Unknown service or another tenant's service: `404 CHAT_SERVICE_NOT_FOUND`.
- The service lists its models and `model` is not among them: `422 CHAT_MODEL_MISSING` with `details.availableModels`; nothing is saved.
- `model` is an embedding-only model (for example `bge-m3`): `422 CHAT_MODEL_EMBEDDING_ONLY` with `details.availableModels` (the service's models without the embedding ones); nothing is saved. Pull or choose a chat model. How the kind is known: see [`GET /v1/admin/models`](#get-v1adminmodels); a model nothing is known about is allowed.
- The service is unreachable or rejects the key: the choice **is saved** (chat is optional and can be set up before the service runs) and `warnings` says why it cannot be used yet. `status` and `/query` report the problem until it is fixed.

### `DELETE /v1/admin/chat-settings`

Removes the tenant's choice → `200 { "settings": {...} }`: answers are off again (`source: "none"`, retrieve-only). The default system prompt below is kept.

### The system prompt of answers

The system prompt is what the chat LLM is told before the retrieved passages: the character of a collection's chatbot (role, tone, length, format, language, extra rules). Each `/query` resolves it in this order:

1. the collection's own prompt (`systemPrompt` on the collection, `systemPromptSource: "collection"`);
2. else the tenant's **default system prompt** (`PUT /v1/admin/chat-settings/system-prompt`, `"tenant"`);
3. else RAGStation's **built-in prompt** (`"builtin"`).

A collection or tenant with no stored prompt follows the next level live: changing the default changes every collection that was not customised. Text sent that equals the default it would follow is stored as "follow the default" (`null`), so it stays live too. A change needs no re-index and applies on the next query.

- A prompt is trimmed and must be 1 to 8000 characters; otherwise `400 INVALID_REQUEST_BODY` (also for an empty one or extra fields).
- The server always appends the retrieved passages after the prompt, under `# Retrieved context`; a prompt cannot leave them out. When the setting `maxContextTokens` is set, a longer prompt leaves less room for passages.
- The built-in prompt is a headed template: `# Role`, `# Grounding rules`, `# Answer style` (`## Tone`, `## Length`, `## Format`), `# Language`, `# Additional instructions`. Its grounding rules ask the model to answer exactly `__NO_ANSWER_FROM_CONTEXT__` when the passages are not enough, and the server turns that into the "no answer" outcome (see [`/query`](./user_api_endpoints.md#post-v1ragcollectionscollectionidquery)). A custom prompt without that signal is accepted, but then a "no answer" cannot be detected: the model answers in its own words.
- Never visible through the public `/v1/rag` API: access-key clients cannot read or override it, and there is no per-request prompt.
- Setting a collection's prompt needs the same capability as other collection updates (operator, admin). `systemPrompt` appears in the changed field names of the collection update in the audit log; the text itself is never logged.

#### `GET /v1/admin/chat-settings/system-prompt`

Any signed-in user. The tenant's default prompt, with what an editor needs:

```json
{
  "systemPrompt": "# Role\nYou are a helpful question-answering assistant ...",
  "source": "builtin",
  "builtinDefault": "# Role\nYou are a helpful question-answering assistant ...",
  "noAnswerSignal": "__NO_ANSWER_FROM_CONTEXT__",
  "maxLength": 8000,
  "updatedBy": null,
  "updatedAt": null
}
```

`source` is `tenant` (a saved default) or `builtin`. `updatedBy` / `updatedAt` are `null` while there is no saved default.

#### `PUT /v1/admin/chat-settings/system-prompt`

`{ "systemPrompt": "..." }` → `200`, the same shape as GET. Needs `manageChatServices` (admin) and an action token (`x-admin-action-token`). Text equal to the built-in prompt is not stored (`source: "builtin"`). Audited as `chat_system_prompt_update`.

#### `DELETE /v1/admin/chat-settings/system-prompt`

Restores the built-in prompt as the default → `200`, the same shape as GET (`source: "builtin"`). Needs `manageChatServices` and an action token. Audited as `chat_system_prompt_reset`.

## Documents of a collection

Upload, list, replace and delete the documents of a collection. Every collection's uploaded documents live in its own folder, `data/collections/<collection id>` (a collection can instead read a [server folder](#server-folders), read-only). The admin panel's Documents tab uses exactly these endpoints.

- After an upload (new or replaced document), the collection's `indexState` becomes `reindex_required` with `documentsChanged: true` until the next successful reindex (`POST /v1/admin/collections/:collectionId/reindex`). Until then, searches use the previous content.
- A delete takes effect in search right away: the document's chunks are removed from the active index (vector and keyword index), so no reindex is needed (and the last document of a collection can be removed too).

Rules for every upload and delete:

- While a reindex job of the collection is queued or running, uploads and deletes return `409 COLLECTION_INDEX_ALREADY_RUNNING` (`details.jobId`, `details.status`).
- A collection that reads a [server folder](#server-folders) is read-only here: uploads and deletes return `409 COLLECTION_FILES_READ_ONLY` (`details.sourceFolder`) and nothing is written or deleted. The files change in the folder itself.
- Supported types: `.txt`, `.md`, `.pdf`, `.doc`, `.docx`, `.pptx`, `.html`, `.htm`, `.csv`, `.xlsx` (the list is `uploads.extensions` in `GET /v1/admin/server-info`). File names are plain names (no paths), may not start with a dot, and may not contain `< > : " | ? *` or control characters. UTF-8 names (for example Turkish characters) are kept.
- Each file may be at most `maxUploadFileSizeMb` (Settings > Uploads; default 50 MB; larger files return `413 FILE_TOO_LARGE`), at most 20 files per request (`400 TOO_MANY_FILES`).
- Uploads and deletes need the `manageDocuments` capability (operator, admin) and an action token for the exact path, like other mutations.
- Files are written next to a temporary name and then renamed, so an interrupted upload never replaces an existing document.

### `GET /v1/admin/collections/:collectionId/files`

Lists the documents of any collection (read capability).

Example response:

```json
{
  "collectionId": "my-docs-1a2b3c4d5e",
  "sourceFolder": null,
  "writable": true,
  "files": [
    { "name": "handbook.pdf", "sizeBytes": 248331, "modifiedAt": "2026-11-18T10:12:03.000Z", "supported": true }
  ],
  "fileCount": 1,
  "totalBytes": 248331,
  "indexState": { "status": "reindex_required", "reindexRequired": true, "documentsChanged": true, "reasons": ["documents_changed"], "note": "Documents changed since the last index. Re-index to search the current documents." }
}
```

`indexState` is abbreviated here; it has the same shape as in `GET /v1/admin/collections/:collectionId`. `name` is the file name; `supported: false` marks files the indexer skips. `sourceFolder` is the [server folder](#server-folders) the collection reads, or `null` for uploaded documents; `writable` is `false` for a folder collection (its files cannot be uploaded or deleted here). For a folder collection `name` is relative to the folder, with `/` separators, and may include subfolders (`2026/leave.pdf`).

A folder collection's response also has `folderIndex` (absent for uploaded documents), which says whether the index matches the folder. It is worked out from the listing and the file lists the jobs stored; no file is read.

```json
"folderIndex": {
  "status": "changes_pending",
  "lastIndexedAt": "2026-12-03T08:00:00.000Z",
  "checkIntervalMinutes": 5,
  "activeJob": null,
  "lastFinishedJob": { "id": "job_001", "status": "succeeded", "finishedAt": "2026-12-03T08:00:00.000Z" },
  "pending": { "added": ["2026/new.pdf"], "changed": [], "removed": ["old.docx"] }
}
```

- `status`: `never_indexed` (no active index), `indexing` (a job is `queued` or `running`; `pending` is still given when possible), `in_sync` (the supported files equal the files of the last succeeded job that recorded them), `changes_pending` (they differ), `unknown` (no earlier job recorded its files, for example the last index is from before this field; `pending` is empty; re-index once).
- `lastIndexedAt` is the collection's `lastIndexedAt`. `checkIntervalMinutes` is the setting `folderScanIntervalMinutes`; `0` means no automatic check. `activeJob` and `lastFinishedJob` (`succeeded`, `failed` or `cancelled`) are `null` when there is none.
- `pending` lists the supported files that are only in the folder (`added`), differ in size or modification time (`changed`) or are only in the index (`removed`), as full lists with the same relative names as `files`.

### `POST /v1/admin/collections/:collectionId/files`

Uploads one or more documents as `multipart/form-data`, each in a part named `files`. A file with the name of an existing document replaces it.

```bash
# Assumes a signed-in cookie jar and a token minted for POST on this path (see http_workflows.md).
curl -b cookies.txt -H "x-admin-action-token: $ACTION_TOKEN" \
  -F "files=@handbook.pdf" -F "files=@notes.md" \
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
    { "name": "photo.png", "code": "UNSUPPORTED_FILE", "reason": "Unsupported file type. Supported: .txt, .md, .pdf, .doc, .docx, .pptx, .html, .htm, .csv, .xlsx." }
  ],
  "indexState": { "status": "reindex_required", "reindexRequired": true, "documentsChanged": true, "reasons": ["documents_changed"] }
}
```

Files that cannot be accepted are listed in `rejected` (`UNSUPPORTED_FILE` or `INVALID_FILE_NAME`) while the others are stored. If no file can be accepted, the response is `400 UNSUPPORTED_FILE` with the list in `details.rejected`. A request without files, or one that is not `multipart/form-data`, returns `400 INVALID_REQUEST_BODY`.

### `DELETE /v1/admin/collections/:collectionId/files/:fileName`

Deletes one document and returns `204 No Content`. URL-encode the name (for example `my%20notes.md`). An unknown name returns `404 DOCUMENT_NOT_FOUND`.

If the collection has an active index, the document's chunks are removed from it first (in the vector store the active index is in), and the collection's `chunkCount` and `documentCount` are lowered accordingly and `indexedFileCount` by one; the document no longer appears in search results. If that store cannot be reached, the response is `503 COLLECTION_STORAGE_INCONSISTENT` (`details.vectorStoreId`) and nothing is deleted, so the request can be retried; if it is not installed any more, `503 VECTOR_STORE_NOT_INSTALLED`.

## Server folders

A collection can read its documents from a folder of the server instead of uploads (`sourceFolder`). The machine owner decides where such folders may be: the machine setting `RAG_SOURCE_FOLDERS_DIR` ([configuration](./configuration.md); with Docker the read-only mount `./source-folders`) is the **server folders root**, and a collection can only name a folder inside it. Without that setting the feature is off (`GET /v1/admin/server-info` → `sourceFolders.configured: false`).

- **Only admins choose a folder.** Setting or changing `sourceFolder` (create or `PATCH`) and browsing the folders need the capability `manageSourceFolders` (`403 FORBIDDEN` otherwise). Operators can still re-index, validate and edit the other settings of a folder collection.
- **`sourceFolder`** is a path relative to the root, `/` separators; it is normalised (`hr\policies/` becomes `hr/policies`). It is checked against the real path (symlinks resolved), so it can never leave the root. `400 INVALID_SOURCE_FOLDER`: absolute path, `.` / `..` parts, hidden (dot) parts, forbidden characters, a folder that does not exist or is not a folder, a real path outside the root, or the root itself. `422 SOURCE_FOLDERS_NOT_CONFIGURED`: the root is not set or does not exist.
- **Fixed at creation.** Uploads or a folder is chosen when the collection is created. A collection that reads uploads cannot be given a folder, and a folder cannot be removed: `PATCH` with `sourceFolder` on an uploads collection is `400 COLLECTION_SOURCE_FIXED`. Only the folder of a folder collection can be changed, and not while an index job is queued or running (`409 COLLECTION_INDEX_ALREADY_RUNNING`).
- **Changing the folder** makes `indexState` `reindex_required` with the reason `settings_changed` (`changedFields` contains `sourceFolder`; the index snapshots carry the field); the next index is a full rebuild.
- **Read-only.** The server never writes into the folder: uploads and deletes of a folder collection return `409 COLLECTION_FILES_READ_ONLY`, and deleting the collection leaves the folder alone. In search results `sources[].sourcePath` is relative to the root (`hr/policies/leave.pdf`), never an absolute server path.
- **Changes are picked up** by a periodic folder check and by a manual re-index. The check runs on the server's one-minute tick, at most every `folderScanIntervalMinutes` (Settings > Housekeeping, default 5, `0` = never): for each folder collection that has been indexed before and has no job running it compares a fingerprint of the supported files (names, sizes, modification times; no file is read) with the one the last finished job started from, and when it differs it starts an incremental re-index (`mode: "auto"`) as the user `system:folder-scan`. A first index is always started by a person, and a failed job is not retried until the files change again. The operational log records `operation: "folder_scan"` (`status: "started"`, or `"skipped"` when the embedding is not available).

### `GET /v1/admin/source-folders`

Browse the server folders root. Capability: `manageSourceFolders` (admins); no action token. Query: `path` (optional; a folder relative to the root; empty = the root).

```json
{
  "configured": true,
  "path": "hr",
  "folders": [
    { "name": "benefits", "path": "hr/benefits" },
    { "name": "policies", "path": "hr/policies" }
  ]
}
```

`folders` are the direct subfolders of `path`, sorted by name; hidden (dot) folders and symbolic links are left out, and each `path` is what `sourceFolder` takes. When `RAG_SOURCE_FOLDERS_DIR` is not set the response is `{ "configured": false, "path": "", "folders": [] }`. Errors: `403 FORBIDDEN`; `400 INVALID_SOURCE_FOLDER` for a bad `path` (as above); `422 SOURCE_FOLDERS_NOT_CONFIGURED` when the root is set but does not exist.

## Using a collection from apps and websites

An app or a website reads a collection through the public RAG API with a **collection access key** (`Authorization: Bearer <key>`; rules, CORS and errors in [Access keys](./user_api_endpoints.md#access-keys-websites-and-cors)). Keys and the code that uses them are managed here; the admin panel's **Use in your app** tab is a client of these routes.

A key is **publishable** (its scope and what protects the collection: [Access keys](./user_api_endpoints.md#access-keys-websites-and-cors)), so it is stored in plain text and returned to admins. Deleting the collection deletes its keys. Every key route needs `manageAccessKeys` (admins); responses that contain a key have `Cache-Control: no-store`. Creating, changing and deleting a key are recorded in the collection's activity log (`access_key_create`, `access_key_update`, `access_key_delete`, with `details.accessKeyId` and `details.accessKeyName`).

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
- The `warnings` beside the keys (list, create, update) are about the server, once for all keys: `ACCESS_KEY_NOT_REQUIRED` (an admin turned the requirement off: without a key, anyone who can reach the server can read every collection with an `x-tenant-id` header; the requirement is on by default) and, in the list, `NO_ACCESS_KEYS` (the collection has none yet). The server-wide warnings say where the setting is changed: in the admin panel under **Settings > Apps & websites** (for example "Change it in the admin panel: Settings > Apps & websites > Public API needs an access key").

- `allowedOrigins`: websites whose pages may use the key, as `https://host[:port]` (no path; normalized to lower case, duplicates dropped), or `*` for every website (also pages opened from a file). Empty: no web page of another website, only server-side apps (curl, Python) and this server's own pages. At most 20.
- `maxRequestsPerMinute`: 0-10000; default: the server's *Requests per minute* setting (`rateLimitPerMinute`). `0` (no limit of its own, and no `X-RateLimit-*` headers) is only accepted while the server's limit is off; once that is turned on, such a key gets the server's limit.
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
    { "id": "chat-widget", "title": "Chat widget", "language": "html", "fileName": "chat-widget.html", "description": "A chat box for your website: ... It works on https://www.example.com.", "warnings": [], "code": "<!-- RAGStation chat box ..." },
    { "id": "javascript", "title": "JavaScript", "language": "javascript", "description": "...", "warnings": [], "code": "..." },
    { "id": "curl", "title": "curl", "language": "bash", "description": "...", "warnings": [], "code": "..." },
    { "id": "powershell", "title": "PowerShell (Windows)", "language": "powershell", "description": "...", "warnings": [], "code": "..." },
    { "id": "python", "title": "Python", "language": "python", "fileName": "ask_collection.py", "description": "...", "warnings": [], "code": "..." }
  ]
}
```

- `baseUrl`: the Settings value *Public address* (`publicBaseUrl`; `baseUrlSource: "setting"`), else the address this request was sent to (`"request"`; behind a proxy or a domain set the setting).
- `mode`: what the code asks for: `query` (a written answer with sources) or `retrieve` (the matching passages only, for apps that pass them to their own LLM). Without the `mode` parameter it is `defaultMode`: `query` when the tenant's chat LLM is ready (`queryAvailable`, exactly as `/query` decides), else `retrieve`. A chat LLM is optional: `query` can be chosen without one (with a `CHAT_NOT_CONFIGURED` warning); the chat widget, the JavaScript and the PowerShell script then fall back to `/retrieve` whenever `/query` answers `503 CHAT_NOT_CONFIGURED` (none chosen yet, or it was removed later), and curl and Python say how to switch to `/retrieve`.
- The texts are written by the server for the chosen `mode` and key (clients show them as they are):
  - each sample's `description` says what it does and where it works (the key's websites, any website, or "replace YOUR_ACCESS_KEY");
  - each sample's `warnings` say what stops that sample: `ACCESS_KEY_NO_ORIGINS` for the chat widget and the JavaScript when the key allows no website (curl, PowerShell and Python are not bound by websites);
  - `warnings` (`code`, `message`) say what stops every sample: `COLLECTION_NOT_INDEXED`, `CHAT_NOT_CONFIGURED` (worded for the chosen mode), `ACCESS_KEY_NOT_SELECTED` (worded for the caller: admins choose a key, others ask an admin for one), `BASE_URL_LOCALHOST` (the address is `localhost`, so the code works only on the server's computer) or else `BASE_URL_FROM_REQUEST`; both say where the public address is set (Settings > Apps & websites > Public address).
  - The server-wide key warning (`ACCESS_KEY_NOT_REQUIRED`) is described with the access keys and not repeated here.
- The code: a chat widget (no libraries; no `<html>`/`<body>`, the box drawn in its own shadow root so the page's theme and the box's styles never mix, so it can be pasted into a Blogger HTML/JavaScript gadget, a WordPress Custom HTML block or any page, or saved as `chat-widget.html`; answers shown with safe Markdown built as DOM nodes, never `innerHTML`), a JavaScript `askCollection(question)` (browsers and Node.js 18+), a curl command (bash), a PowerShell script for Windows (Windows PowerShell 5.1 and PowerShell 7, pasted into a PowerShell window) and a Python `ask_collection(question)` (standard library only). Every value in the code is escaped for its language, so a collection name cannot break out of a string, a comment or the page. Each question is answered on its own: the API keeps no conversation history.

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
- `queuePosition` (server-computed): for a `queued` job that waits for a free slot (Settings > Load > *Index jobs at once*), its place in the queue (`1` = next to start); `null` for every other job. While it waits, its `progress.message` says how many jobs are ahead of it, for example `"Waiting for 2 other index jobs (2 run at a time)."`, and its events include `JOB_WAITING_FOR_SLOT` (a static record, message `"Waiting for a free index slot."`; the live count is only in `progress.message` and `queuePosition`). How the queue works (order, cancel, restart): [operations.md](./operations.md#concurrency-model).
- Every job (here and in the list) has `requestedBy`: who started it, the user name of the request, `system:folder-scan` for the server's [folder check](./operations.md#index-lifecycle-and-cleanup), `system` for other automatic starts, `null` for jobs from before this field existed. The panel shows `system:folder-scan` as "Folder check" and `system` as "System".
- Every job also has `changes`: which files differ from the last succeeded job of the collection that recorded its files, or `null` when not known (the source was not read yet, or the collection has an active index but no earlier job recorded its files). The first index of a collection counts every file as added. It has the counts `added`, `changed`, `removed`, `unchanged` (complete) and the file names `addedFiles`, `changedFiles`, `removedFiles` (relative to the collection's folder, `/` separators, sorted, at most 20 each). Only supported files count, compared by name, size and modification time, not content, so a file saved without changes may show as `changed` (an incremental job still copies it from the index). It is recorded for every collection, uploads and folders. Example: `"changes": { "added": 1, "changed": 0, "removed": 1, "unchanged": 3, "addedFiles": ["2026/new.pdf"], "changedFiles": [], "removedFiles": ["old.docx"] }`.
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
- **Files that need attention** get their own events during `loading_source`, at most 50 per job (`SOURCE_ANALYSIS_COMPLETED` still counts all of them):
  - `FILE_SKIPPED` (`level: "error"`, `details: { file, reason }`): the file could not be read and is not in the index; the job goes on with the other files.
  - `FILE_WARNING` (`level: "warning"`, `details: { file, code, message }`): the file is indexed, but `code` says what to check: `FILE_HAS_NO_TEXT` (no text layer, for example a scanned PDF; nothing of it is searchable) or `FILE_NOT_UTF8` (a text file that is not valid UTF-8; some characters may be wrong).
  - `level` is `info`, `warning` or `error`. `SOURCE_ANALYSIS_COMPLETED` has `details.fileWarningCount` (all warnings, also those beyond 50).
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

- `jobIds` must not be empty (`400 INVALID_REQUEST_BODY`).
- Every provided job must exist for the current tenant; one unknown id fails the whole request with `404 ROUTE_NOT_FOUND`.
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
| `UNAUTHORIZED` | `401` | The request has no valid session (or sign-in with a wrong name or password) |
| `FORBIDDEN` | `403` | The current admin role cannot perform this action, or the action token is missing/invalid for a protected mutation |
| `COLLECTION_FORBIDDEN` | `403` | Another tenant owns the collection |
| `COLLECTION_NOT_FOUND` | `404` | Collection does not exist |
| `COLLECTION_INDEX_ALREADY_RUNNING` | `409` | A reindex job is already active (also returned by document uploads and deletes, and by a `sourceFolder` change, while it runs) |
| `COLLECTION_FILES_READ_ONLY` | `409` | Document upload or delete on a collection that reads a [server folder](#server-folders) (`details.sourceFolder`); nothing is written or deleted |
| `COLLECTION_SOURCE_FIXED` | `400` | `PATCH` with `sourceFolder` on a collection that reads uploads: uploads or a folder is fixed when the collection is created |
| `INVALID_SOURCE_FOLDER` | `400` | `sourceFolder` (create, update) or `path` (`GET /source-folders`) is absolute, has `.` / `..` or hidden parts, has forbidden characters, does not exist, is not a folder, is outside the server folders root (symlinks resolved), or is the root itself |
| `SOURCE_FOLDERS_NOT_CONFIGURED` | `422` | A `sourceFolder` was sent (create, update) but `RAG_SOURCE_FOLDERS_DIR` is not set or its folder does not exist |
| `FILE_TOO_LARGE` | `413` | An uploaded file is larger than the Settings value *Largest file* (`maxUploadFileSizeMb`) |
| `TOO_MANY_FILES` | `400` | More than 20 files in one upload request |
| `UNSUPPORTED_FILE` | `400` | None of the uploaded files has a supported type and a valid name; see `details.rejected` |
| `DOCUMENT_NOT_FOUND` | `404` | The document to delete does not exist in the collection |
| `EMBEDDING_SERVICE_NOT_FOUND` | `404` | The embedding service does not exist for this tenant (also when a collection names an unknown `embeddingServiceId`) |
| `EMBEDDING_SERVICE_IN_USE` | `409` | The embedding service is still used by collections (`details.collections`) or is the default for new collections (`details.collectionDefaults`) |
| `EMBEDDING_SERVICE_READ_ONLY` | `409` | The read-only `builtin` entry cannot be changed or deleted |
| `RETRIEVAL_MODEL_NOT_SUPPORTED` | `400` | Retrieval models: not a public ONNX model on Hugging Face (private, gated, missing or no usable files), or a catalog model that cannot be changed or removed |
| `RETRIEVAL_MODEL_NOT_FOUND` | `404` | Retry or delete of a retrieval model that was never added |
| `RETRIEVAL_MODEL_EXISTS` | `409` | The retrieval model is in the catalog or already added (also with other upper/lower case letters) |
| `RETRIEVAL_MODEL_IN_USE` | `409` | The retrieval model is used by collections (`details.usedBy`) |
| `RETRIEVAL_MODEL_STATE_CONFLICT` | `409` | The retrieval model is not failed (retry) |
| `MODEL_HUB_UNREACHABLE` | `502` | Hugging Face could not be reached while checking or adding a retrieval model |
| `NOT_ENOUGH_DISK_SPACE` | `507` | Not enough free disk space to download the retrieval model |
| `CHAT_SERVICE_NOT_FOUND` | `404` | The chat service does not exist for this tenant (also `PUT /chat-settings` with an unknown `serviceId`) |
| `CHAT_SERVICE_IN_USE` | `409` | The chat service is the tenant's chat choice (`details.chatSettings`) |
| `CHAT_MODEL_MISSING` | `422` | `PUT /chat-settings`, `POST /setup-wizard` with `chat`: the chat service does not offer the model (`details.availableModels`) |
| `CHAT_MODEL_EMBEDDING_ONLY` | `422` | `PUT /chat-settings`, `POST /setup-wizard` with `chat`: the model is an embedding model and cannot write answers; pull or choose a chat model (`details.availableModels`) |
| `ACCESS_KEY_NOT_FOUND` | `404` | The access key does not exist for this tenant (or, for snippets, not for this collection) |
| `COLLECTION_STORAGE_INCONSISTENT` | `503` | Document delete: the document's chunks could not be removed from the search index (its vector store is unreachable, `details.vectorStoreId`); nothing was deleted, retry later |
| `VECTOR_STORE_NOT_INSTALLED` | `422` or `503` | `422`: create, update or validate names a `vectorStoreId` that is not installed (`details.installedVectorStores`). `503`: the active index is in a store that is not installed any more (document delete, searches); install it again or move the collection and re-index |
| `INVALID_JOB_STATUS` | `400` | Job action was attempted in the wrong job state |
| `UNAVAILABLE_MODEL` | `422` | Create or reindex preflight: no embedding model for `openai-compatible`, a built-in model outside the catalog, or a model the embedding service does not offer; see `details.availableModels` and `details.recommendedActions` |
| `EMBEDDING_PROVIDER_NOT_CONFIGURED` | `422` | Create: `openai-compatible` was chosen without a service and the tenant has no embedding service yet; create or reindex: the collection's embedding service was removed |
| `EMBEDDING_PROVIDER_UNREACHABLE` | `503` | Create or reindex preflight could not reach the embedding service or the API key was rejected; see `details.embeddingBaseUrl` |
| `ROUTE_NOT_FOUND` | `404` | Job lookup failed tenant scoping or the route is wrong |
| `RATE_LIMIT_EXCEEDED` | `429` | Reindex limit was hit, too many failed sign-ins (`Retry-After`), or a setup attempt within a second of a wrong setup code |
| `SETUP_DONE` | `409` | `POST /setup`: a user exists already; `POST /setup-wizard`: the setup wizard is done |
| `VECTOR_STORE_NOT_INSTALLED` | `422` | `PUT /collection-defaults`, `POST /setup-wizard`: the vector database is not installed on this server (`details.installed`) |
| `NO_VECTOR_STORE` | `409` | Create or validate a collection while no vector database is installed: finish the setup page, or [install](#installations) one |
| `INSTALLATION_RUNNING` | `409` | `POST /installations`: an installation is running already |
| `INSTALLER_UNAVAILABLE` | `503` | `POST /installations`: a container was asked and the installer helper does not answer (`details.reason`, `details.manual`) |
| `OLLAMA_REQUIRED` | `422` | `POST /installations`: an Ollama model was asked, but the server has no Ollama and the request names none (`ollama`) |
| `SETUP_CODE_INVALID` | `403` | `POST /setup`: the setup code is wrong |
| `USER_EXISTS` | `409` | `POST /users`: the username is taken |
| `USER_NOT_FOUND` | `404` | `PATCH` / `DELETE /users/:username`: no such user |
| `LAST_ADMIN` | `409` | The last admin can be neither demoted nor removed |
| `PASSWORD_INVALID` | `403` | `PUT /account/password`: the current password is wrong |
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
