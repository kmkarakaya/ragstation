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

Roles are `viewer`, `operator` and `admin`; their capabilities are in [admin_auth.md](./admin_auth.md#roles-and-capabilities). A viewer reads every `GET /v1/admin/**` (settings included) except users, access keys, retrieval models and server folders (admins only; code samples with a key need an admin too), plus the auth session endpoints and the own password. A request without the needed capability gets `403 FORBIDDEN`; a mutating route with a missing, expired, replayed or mismatched action token is rejected the same way.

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
- Validation endpoints (`POST .../validate`) and the connection tests (`POST /v1/admin/embedding-services/test`, `POST /v1/admin/chat-services/test`, `POST /v1/admin/rerank-services/test`) need no action token because they do not change stored state; the tests still need their capability (admins).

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
    "ocr": false,
    "ocrLanguages": ["eng", "tur"],
    "jsonMapping": { "textField": "text", "idField": "id", "metadataFields": null }
  },
  "modelDefaults": {
    "embeddingProvider": "builtin",
    "embeddingModel": "onnx-community/embeddinggemma-2-ONNX"
  }
}
```

Notes:

- `collectionDefaults` are the Settings values of the group *New collections* ([server settings](#server-settings)); a change applies to the next collection you create and never to existing ones. `jsonMapping` is the fixed default JSON record mapping (there is no server-wide setting for it); a collection can choose its own.
- `modelDefaults` is the embedding a **new** collection gets when it names none: the built-in model. Services for `openai-compatible` collections come from the [embedding services endpoints](#embedding-services). Every existing collection keeps its own stored provider and model.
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
    "extensions": [".txt", ".md", ".pdf", ".png", ".jpg", ".jpeg", ".doc", ".docx", ".pptx", ".html", ".htm", ".epub", ".csv", ".xlsx", ".json", ".jsonl"],
    "formats": [
      { "extension": ".pdf", "label": "PDF document", "locations": ["pageNumber", "pageEnd"] },
      { "extension": ".png", "label": "PNG image", "locations": [] },
      { "extension": ".pptx", "label": "PowerPoint presentation", "locations": ["slideNumber", "section"] },
      { "extension": ".epub", "label": "EPUB e-book", "locations": ["section"] },
      { "extension": ".xlsx", "label": "Excel workbook", "locations": ["sheet", "rowStart", "rowEnd"] },
      { "extension": ".json", "label": "JSON records", "locations": ["recordId"] },
      { "extension": ".jsonl", "label": "JSON Lines records", "locations": ["recordId"] }
    ],
    "maxFileSizeBytes": 52428800,
    "maxFilesPerRequest": 20
  },
  "jobStatuses": ["queued", "running", "succeeded", "failed", "cancelled"],
  "embeddingProviders": ["builtin", "openai-compatible"],
  "distanceMetrics": ["l2", "cosine", "ip"],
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
  "mmr": {
    "defaultLambda": 0.5,
    "minLambda": 0,
    "maxLambda": 1
  },
  "ocr": {
    "defaultLanguages": ["eng", "tur"],
    "maxLanguages": 5,
    "languages": ["eng", "tur", "..."]
  },
  "jsonMapping": {
    "defaultMapping": { "textField": "text", "idField": "id", "metadataFields": null },
    "maxFieldPathLength": 128,
    "maxMetadataFields": 32
  },
  "sourceFolders": { "configured": true },
  "builtinThreads": 6
}
```

- `release` says where the releases live: `notesUrl` (the running version's notes, which the panel links from the version), `releasesUrl`, `composeUrl` (the `docker-compose.yml` of the latest release, for the update commands), `docsUrl` (the repository at the running version's tag, with a trailing slash: append a path such as `docs/configuration.md`, so the panel's Help links show the documentation of the version that runs) and `latestReleaseApi`. `checkForUpdates` follows the Settings value *Check for new versions* live. While it is true, the panel asks `latestReleaseApi` from the admin's browser (admins only, once per page load) and shows "vX.Y.Z available" when the release is newer; the server itself never contacts GitHub.
- `uploads.maxFileSizeBytes` follows the Settings value *Largest file* live (a saved change shows at once).
- `uploads.formats` has one entry per extension in `uploads.extensions` (the example is shortened): a label to show and `locations`, the source fields passages of that format carry (see [where a passage is in its file](user_api_endpoints.md#post-v1ragcollectionscollectionidretrieve)).
- `generation.note` states the limit of answer generation, for clients to show: the LLM runs outside RAGStation.
- `reranking` gives the limits of `rerankCandidates`. The rerankers a collection can choose are in [`GET /v1/admin/models`](#get-v1adminmodels) (`rerankModels`), because they change while a client is open. See [Reranking](#reranking).
- `hybridSearch` gives the limits of `keywordWeight`, for forms. See [Hybrid search](#hybrid-search).
- `neighbourPassages` gives the limits of `neighbourWindow`, for forms. See [Neighbouring passages](#neighbouring-passages).
- `mmr` gives the limits of `mmrLambda`, for forms. See [MMR diversity](#mmr-diversity).
- `ocr` gives the default languages, the maximum count and every supported tesseract.js-data language code, for the OCR fields of a collection. See [OCR](#ocr).
- `jsonMapping` gives the default record mapping and the bounds of its field paths and metadata list, for the JSON record fields of a collection. See [JSON and JSON Lines records](#json-and-json-lines-records).
- `sourceFolders.configured` is `true` when the machine setting `RAG_SOURCE_FOLDERS_DIR` is set (see [configuration](./configuration.md)): collections can then read a [server folder](#server-folders). A create form hides the folder choice when it is `false`.
- `builtinThreads` is the built-in model's CPU threads (the effective number; a machine setting, `RAG_EMBEDDING_BUILTIN_THREADS`, see [configuration](./configuration.md)). The server-wide limits (queue wait, index jobs at once, requests per minute, ...) and the public API settings are in [`GET /v1/admin/settings`](#server-settings), not here.
- `servicePresets` are starting points for `POST /v1/admin/embedding-services` and `POST /v1/admin/chat-services` (`kinds` says which fit). Their URLs assume the backend runs in Docker and the service on the same computer; outside Docker use `localhost`.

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
  "queryEmbeddingCache": [
    {
      "target": { "provider": "builtin", "model": "onnx-community/embeddinggemma-2-ONNX", "serviceId": null },
      "size": 38,
      "bytes": 235904,
      "hits": 121,
      "misses": 402
    }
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
- `queryEmbeddingCache`: one entry per embeddings instance this process has made — the cache that answers a question asked before without calling the model again. `size` and `bytes` are what it holds now (`bytes` counts 64 bytes plus 8 per dimension of every vector held, so the example's 38 entries of the built-in model's 768 dimensions are 38 × 6208 = 235904; the hash keys are not counted, so the real footprint is somewhat higher), `hits` and `misses` are counted since that instance was made, so a cache whose `hits` stay at 0 means every question is asked once. The limits are fixed, not settings: at most 512 entries and an estimated 32 MiB per instance, a 10-minute TTL, and a question over 16 KiB is never cached. What the cache does and does not retain: [concurrency.md](./concurrency.md#what-you-can-rely-on). Another tenant's services are not listed.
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
      "addedModels": [],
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

`chatServices` lists every chat service of the tenant with its models.

`rerankModels` lists the rerankers a collection can choose (`rerankModel`) with their approximate download size: first those that come with RAGStation (`source: "catalog"`), then the ready models added under Retrieval models (`source: "added"`). Server-wide, the same for every tenant.

`embeddingServices` lists every embedding service the tenant can use with its models; a collection picks one with `embeddingServiceId`. `defaultEmbeddingServiceId` is the service a new `openai-compatible` collection gets when the request sends no `embeddingServiceId`: the tenant's only service; `null` when there is none, or when there are several and the client must choose (create then returns `400`). Clients that offer a "default" choice should show this value instead of re-implementing the rule.

If a service is unreachable or rejects the API key, the endpoint still returns `200` with `reachable: false`, `models: []`, and an `error` string for that service.

Notes:

- `default` is the embedding a new collection gets when it names none: the built-in model (same as `GET /v1/admin/config/defaults` `modelDefaults`).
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

Authenticates an admin user and sets the session cookie. Returns `{ session, capabilities }` (same fields as `GET /v1/admin/auth/session`). `401 UNAUTHORIZED` for a wrong name or password (an unknown name takes as long as a wrong password); `429 RATE_LIMIT_EXCEEDED` with `Retry-After` after 10 failed attempts for the same client and username, or 100 from the same client over all names (15 minutes).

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

Every signed-in user changes their own password. Capability: `read`, action token. `{ "currentPassword": "...", "newPassword": "..." }` → `200 { session, capabilities }`: the user's other sessions end and this one is renewed (new cookie). `403 PASSWORD_INVALID` when the current password is wrong; `400` when the new one breaks the rule; `429 RATE_LIMIT_EXCEEDED` with `Retry-After` after 10 wrong current passwords for the user (15 minutes; a successful change clears the count).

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

Groups (`id`): `apps` (Apps & websites), `load`, `uploads`, `collections` (New collections), `answers`, `housekeeping`, `audit` (Audit log). A setting has `type` (`integer`, `number`, `boolean`, `string` or `choice`), optional `unit`, `min`, `max` and `options`, `optional` (may be `null`: empty means the provider's default or no limit), the effective `value`, its `default`, `isDefault`, and when and by whom it was last saved (`null` when never).

### `PUT /v1/admin/settings`

Capability: `manageSettings` (admins), action token. Send only what changed: `{ "values": { "rateLimitPerMinute": 120, "maxTokens": null } }`. `null` sets a setting back to its default (for an `optional` setting: empty). The values are validated as a whole: every key must exist, every value must be in range, and the chunk overlap must stay smaller than the chunk size. Either every change is saved or none.

Response `200`: the same body as `GET`, plus `changed: ["rateLimitPerMinute", "maxTokens"]`. A saved value applies at once; waiting index jobs start when *Index jobs at once* was raised. The audit log records `settings_update` with `details.changedSettings` (the keys) and `details.changes` (from and to).

`values` is the only accepted top-level field: anything else is refused with the same code before any setting is read, and nothing is saved.

Errors: `400 INVALID_REQUEST_BODY` with `details.issues: [{ key, message }]` (the message names the settings as the panel labels them); for an unknown top-level field the issue lists it in `keys` instead, as on every other route; `403 FORBIDDEN` for other roles.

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
- `rerankModel`, `rerankCandidates`, `rerankMinScore` (see [Reranking](#reranking))
- `hybridSearch`, `keywordWeight` (see [Hybrid search](#hybrid-search))
- `neighbourPassages`, `neighbourWindow` (see [Neighbouring passages](#neighbouring-passages))
- `mmr`, `mmrLambda` (see [MMR diversity](#mmr-diversity))
- `ocr`, `ocrLanguages` (see [OCR](#ocr))
- `jsonMapping` (see [JSON and JSON Lines records](#json-and-json-lines-records))
- `embeddingProvider`: `builtin` or `openai-compatible`
- `embeddingServiceId`: `openai-compatible` only; the id of one of the tenant's embedding services
- `embeddingModel`
- `sourceFolder`: a folder inside the server folders root to read the documents from instead of uploads (admins only, see [Server folders](#server-folders))

Behavior:

- Returns `201 Created` on success.
- Documents: every collection gets its own folder, `data/collections/<collection id>`. The folder is worked out from the collection id; a request never gives it, and `sourcePath` is not accepted (`400 INVALID_REQUEST_BODY`). Add the documents with the [files endpoints](#documents-of-a-collection). The one alternative is `sourceFolder`: a folder of the machine owner's server folders root, read instead of uploads (see [Server folders](#server-folders)).
- Embedding service (`openai-compatible` only): `embeddingServiceId` must be one of the tenant's services (`404 EMBEDDING_SERVICE_NOT_FOUND` otherwise; `400` with the `builtin` provider). Left out, the server picks the tenant's only service; with several services it asks for `embeddingServiceId` (`400`), with none it returns `422 EMBEDDING_PROVIDER_NOT_CONFIGURED` (add a service first). The response's `collection.embeddingServiceId` shows the choice. Changing it later (PATCH) is a re-index field, like the model; a PATCH that switches a collection to `openai-compatible` without `embeddingServiceId` picks the service the same way.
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
- `jsonMapping: null` resets the JSON record mapping to the default. An object replaces the whole mapping: its omitted parts take the defaults, it is not merged with the stored one.
- `sourceFolder` (a string, never `null`) changes the folder of a collection that already reads a server folder; see [Server folders](#server-folders). A collection that reads uploads cannot start reading a folder (`400 COLLECTION_SOURCE_FIXED`), and a folder collection cannot go back to uploads.
- Which changes apply at once and which need a reindex: [below](#immediate-vs-reindex-bound-fields).

## Immediate vs Reindex-Bound Fields

Validation classifies changed fields into two groups:

Immediate fields:

- `displayName`
- `description`
- `systemPrompt` (see [The system prompt of answers](#the-system-prompt-of-answers); never touches the index)
- `retrievalK`
- `retrievalDistanceThreshold`
- `rerankModel`, `rerankCandidates`, `rerankMinScore` (see [Reranking](#reranking); never touch the index)
- `hybridSearch`, `keywordWeight` (see [Hybrid search](#hybrid-search); never touch the index)
- `neighbourPassages`, `neighbourWindow` (see [Neighbouring passages](#neighbouring-passages); never touch the index)
- `mmr`, `mmrLambda` (see [MMR diversity](#mmr-diversity); never touch the index)

Reindex-bound fields:

- `distanceMetric`
- `chunkSize`
- `chunkOverlap`
- `embeddingProvider`
- `embeddingModel`
- `embeddingServiceId`
- `sourceFolder` (see [Server folders](#server-folders))
- `ocr`, `ocrLanguages` (see [OCR](#ocr); `ocrLanguages` only while OCR is on)
- `jsonMapping` (see [JSON and JSON Lines records](#json-and-json-lines-records))

If any reindex-bound field changes, the backend persists the configuration but expects a reindex before the indexed snapshot fully matches the desired settings.

This classification applies to `PATCH` (update). On **create**, only `displayName`, `description`, `systemPrompt`, the rerank fields (`rerankModel`, `rerankCandidates`, `rerankMinScore`), the hybrid search fields (`hybridSearch`, `keywordWeight`), the neighbouring passages fields (`neighbourPassages`, `neighbourWindow`) and the MMR fields (`mmr`, `mmrLambda`) are treated as immediate; every other field (including `retrievalK`, `retrievalDistanceThreshold`, and `distanceMetric`) is reported under `impact.reindexFields`, because a new collection must be indexed before any indexed setting takes effect.

`systemPrompt` is immediate on create and on update and never asks for a re-index: answers read the stored prompt on the next `/query` (see [The system prompt of answers](#the-system-prompt-of-answers)). It counts as changed only when the stored value would differ: a prompt equal to the default the collection follows is stored as none, so sending that text back changes nothing.

## MMR diversity

A collection can re-pick its search results by Maximal Marginal Relevance, so the first `retrievalK` passages are not near-copies of one passage: the first pick is the question's closest passage, every next one the best trade-off of closeness against resemblance to the passages already picked. Both fields are optional and nullable on create and `PATCH`, apply at once and never need a re-index:

| Field | Meaning |
| --- | --- |
| `mmr` | `true` re-picks the over-fetched candidates; omitted on create = off. |
| `mmrLambda` | 0-1, relevance against diversity: 1 keeps the vector order, 0 only counts diversity; `null` = the default 0.5 (`GET /v1/admin/server-info` `mmr.defaultLambda`). Out of range is `400 INVALID_REQUEST_BODY`. |

- The candidates' own vectors are read back from the vector store at search time (one read of the candidates the search kept — at most 150, or up to twice that when a hybrid search's fusion left more; `timings.mmrMs`); nothing is embedded again and the index does not change.
- With a reranker the re-picked passages are the pool it scores (its `rerankCandidates` of them), so the reranker orders a varied set instead of variations of one passage.
- It is off for new collections: whether it becomes the default is a measurement question (the evaluation corpus compares hit rates against passage diversity), not a settings one.

## Reranking

A collection can rerank its search results with a built-in cross-encoder model: it reads each candidate passage together with the question and puts the best first. All three fields are optional and nullable on create and `PATCH`, apply at once and never need a re-index:

| Field | Meaning |
| --- | --- |
| `rerankModel` | With no `rerankServiceId`: a model id from [`GET /v1/admin/models`](#get-v1adminmodels) (`rerankModels`), any other id is `400 INVALID_REQUEST_BODY`. With a `rerankServiceId`: any model that service hosts. `null` = off. |
| `rerankServiceId` | The id of a [rerank service](#rerank-services) the model is reranked at (an external reranker); `null` = the built-in reranker. Only ever set together with `rerankModel` (a service without a model is `400`); a service that does not exist is `404 RERANK_SERVICE_NOT_FOUND`. |
| `rerankCandidates` | How many passages are scored per search, 5-50; `null` = the server default (`GET /v1/admin/server-info` `reranking.defaultCandidates`). At least `retrievalK` are always scored. |
| `rerankMinScore` | 0-1; passages scoring lower are left out; `null` = no filter. If none is left, the search finds nothing, exactly as when the distance threshold removes everything. |

- The model is downloaded into the model cache (`RAG_EMBEDDING_CACHE_DIR`, `models/`) in the background as soon as a collection turns it on (about 303 MB for the one model, `Horizon-Labs/multilingual-reranker-small`, multilingual, Apache-2.0); it is not part of the Docker image. At server start, models used by a collection and already downloaded are loaded.
- Admin responses for a collection with `rerankModel` set include `rerankModelState`: `{ "state": "not_downloaded" | "downloading" | "loading" | "ready" | "failed", "error"?: string }`.
- Until the model is `ready`, searches keep working: the passages come back in vector order (fused order with [hybrid search](#hybrid-search)) and the response says `rerank.applied: false` with a `reason` (see [user_api_endpoints.md](./user_api_endpoints.md#reranking)).
- How a reranked search runs and how much it costs under load: [concurrency.md](./concurrency.md#reranking).
- **External reranker**: with `rerankServiceId` set, the candidates are reranked by that service instead of the built-in model — the same fallback contract applies (a service that is unreachable, too slow or answers wrongly keeps the search in vector order with `rerank.applied: false` and the reason; document text is never sent anywhere else). A collection's `rerankModelState` is omitted for a service model: the service's reachability is what the services list answers, not a download state. Switching between the built-in reranker and a service — or between services — is query-time only and never needs a re-index.

## Hybrid search

A collection can search by keywords as well as by meaning. Next to the vector search in the vector store, every index also gets a keyword index (SQLite FTS5, BM25 ranking), built while indexing. When a collection has hybrid search on, a search runs both and merges the two rankings (weighted Reciprocal Rank Fusion, constant 60). It helps when questions contain exact terms: product codes, article numbers, names, abbreviations. Both fields are optional on create and `PATCH`, apply at once and never need a re-index:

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

## OCR

A collection can OCR scanned PDF pages and image files while indexing. A PDF is read page by page: pages that already have a usable text layer keep it, and pages with no or almost no text are rendered and read with Tesseract (tesseract.js, running inside RAGStation). PNG and JPEG files are indexed as one OCR'd document each. OCR is CPU work and much slower than reading a text layer; several languages make it slower still. Both fields are optional on create and `PATCH` and are reindex-bound:

| Field | Meaning |
| --- | --- |
| `ocr` | `true` or `false`. Left out on create = `false` (also `GET /v1/admin/config/defaults` `collectionDefaults.ocr`). Collections that existed before OCR have `false` until it is switched on. |
| `ocrLanguages` | 1-5 tesseract.js-data language codes, for example `["tur", "eng"]`. On create, `null` or omitted = `["eng", "tur"]`, the default of a new collection (the same list in `GET /v1/admin/server-info` `ocr` and `GET /v1/admin/config/defaults` `collectionDefaults.ocrLanguages`); on `PATCH`, omitted leaves them unchanged and `null` resets them to that default. The server lower-cases them, removes duplicates and sorts them. Unknown codes are `400 INVALID_REQUEST_BODY`. |

- The default reaches **new collections only**. Every collection stores its own list, so a change of that default changes nothing that already exists: an existing collection keeps reading the languages it was created with, it is not marked `reindex_required` by the change, and a collection created before the default was `["eng", "tur"]` keeps `["eng"]` (it gets the new default when you empty its box, which resets it).
- Changing `ocr`, or changing `ocrLanguages` while OCR is on, makes the collection `reindex_required`. The next re-index is **still incremental** and reads only the files that need OCR (see `ocrNeed` under [the documents endpoints](#get-v1admincollectionscollectionidfiles)): a file whose text OCR does not touch — a PDF whose pages all have a text layer, a text file, anything OCR does not apply to — is copied from the active index with its chunks and vectors. A file whose OCR is not known (never read, or changed since it was read) is read again, which is the safe side. Changing languages while OCR is off is kept but does not by itself require a re-index; they are used when OCR is switched on. (`ocr_changed` was the reason for that rebuild before; jobs recorded by earlier versions still carry it.)
- The language data is downloaded once per language into the OCR cache under the model cache (`models/ocr` by default), never embedded in the Docker image. If the download or the OCR engine cannot start, the file is skipped with the clear error in `FILE_SKIPPED`. A page that times out, cannot be rendered or exceeds the per-file OCR page limit does not fail the file: the job reports `FILE_WARNING` with `FILE_OCR_INCOMPLETE`; low-confidence text is still indexed and reported as `FILE_OCR_LOW_CONFIDENCE`. Because an incremental re-index copies unchanged files, use a full re-index to try partly OCR'd files again after a transient failure.
- Limits, so that one file cannot hold OCR or the server's memory: 30 s to recognize a page and 30 s to render it (a render cannot be stopped midway, so a page whose render takes longer ends that file's OCR, and the later pages are named in `FILE_OCR_INCOMPLETE`), at most 100 pages and 15 minutes of OCR per file (the pages after either limit are named in `FILE_OCR_INCOMPLETE`), a page rendered at 1600 pixels wide and at most 8 million pixels (a very tall or thin page is rendered narrower), and an image of at most 40 million pixels (width x height, read from the file's header before it is decoded). An image file that is not a readable PNG or JPEG gives `FILE_OCR_INCOMPLETE`, and a PNG whose chunks or checksums are broken is refused before the OCR engine decodes it, with the same warning and its reason in the message.
- A file nothing could be read from gets **one** of the two "nothing is searchable" codes, never both. `FILE_OCR_INCOMPLETE` is the one an OCR failure gives (its message says what failed), and `FILE_HAS_NO_TEXT` is the one a file gives when OCR is not the reason: a scan read with OCR off, or a page whose OCR succeeded and found nothing. A client that counts files without text counts both codes; a file that failed OCR is counted once.
- With OCR off, PNG and JPEG files are not read at all (only `FILE_HAS_NO_TEXT` with a hint to turn OCR on), so a server folder full of photos costs no indexing time. They still count as supported files: since 0.12.0, the release that added OCR, an image is in the folder's fingerprint, so a server that updated from an earlier release saw each folder collection holding images re-indexed once by the folder check. Since then the folder check can still re-index one on its own, and it is not one-shot: a check that skipped this re-index — because a job was queued or running, the embedding model did not answer, or the folder could not be read — looks at the collection again at the next check, and a later change to the folder starts one too. Details: [Index lifecycle and cleanup](./operations.md#index-lifecycle-and-cleanup).
- OCR does not make every scan searchable perfectly. Use a text-layer PDF when you have one; OCR text can contain mistakes, especially in small print, tables, handwriting and noisy scans.

## JSON and JSON Lines records

A collection reads structured records as documents. A `.json` file is either one JSON object (one record) or an array of objects (one record per element); a `.jsonl` file is one JSON object on every non-empty line. Each record with text becomes one document, which the normal text chunker can split when it is long; every chunk keeps the record's `recordId`, so a passage can cite the exact record. `jsonMapping` is optional on create and `PATCH` and is reindex-bound:

| Field | Meaning |
| --- | --- |
| `textField` | The field path of each record's text; default `text`. A record whose value there is not a non-empty string is skipped, and the file's job reports `FILE_RECORDS_SKIPPED`. |
| `idField` | The field path of each record's stable id; default `id`. A non-empty string or finite number is used. `null` reads no id field. A record without an id is still cited: by its 1-based position in the JSON array, or by its 1-based line number in JSON Lines. |
| `metadataFields` | Field paths copied into index metadata; `null` (the default) copies every primitive (string, finite number or boolean) top-level field except the text, id and `recordId` fields, and `[]` copies none. At most 32 fields. The server deduplicates and sorts the list because its order is not meaningful. |

- Field paths use dots for nested object fields (`author.name`), are at most 128 characters and never traverse arrays; a key that itself contains a dot cannot be addressed. Empty segments and the object-prototype segment names `__proto__`, `prototype` and `constructor` are rejected with `400 INVALID_REQUEST_BODY`.
- Only primitive metadata values are copied; a number must be finite. Their stored metadata keys are database-safe generated keys in RAGStation's `json_` namespace, not the paths verbatim, because the vector databases do not share one metadata-key syntax and the index's own keys must never be overwritten; the original paths stay visible in the collection's `jsonMapping`.
- A malformed JSON file, or a malformed JSON Lines line, is not partly read: the file is skipped and the job reports it. Records that are not objects, or whose configured text field is empty or missing, are skipped with `FILE_RECORDS_SKIPPED`; valid records in the same file are still indexed.
- The object is replaced as a whole on `PATCH`: `{ "jsonMapping": { "textField": "body" } }` means `body` for the text and the defaults `id` and all primitive top-level metadata, whatever was stored before. `jsonMapping: null` resets the whole mapping to the default. The normalized mapping is part of the admin collection DTO and of the index snapshots (the public API exposes those snapshots in `indexState`, as it does the other index-shaping settings).
- Changing the mapping makes the collection `reindex_required`. The next re-index is **still incremental**: JSON and JSON Lines files are read again with the new mapping, while unchanged files of every other format are copied from the active index with their chunks and vectors.
- A file has no limit of its own: there is no cap on the records, the line length, the nesting depth or the metadata fields one record may carry, and the whole file is read into the parsing worker's memory at once. An upload is bounded by the *Largest file* setting (`maxFileSizeBytes` in `GET /v1/admin/server-info`, 50 MB by default); a [server folder](#server-folders) is not bounded at all, so a very large `.json` there makes its index job long and memory-hungry — a worker that runs out of memory is restarted and only that file fails ([index lifecycle and cleanup](./operations.md#index-lifecycle-and-cleanup)).
- **Nothing to do after updating:** an upload collection cannot hold these extensions before this release (an upload of an unsupported file is refused), so no existing collection is marked for a re-index. A server folder that already holds `.json` or `.jsonl` files does change: they are supported files now, so the folder's fingerprint ([index lifecycle and cleanup](./operations.md#index-lifecycle-and-cleanup)) differs and the folder check re-indexes such a collection once, by itself, within *Folder check interval* — the way the OCR release did for images. A collection whose folder check is switched off (interval 0) keeps its files un-indexed until someone re-indexes it, and its **Documents** tab says the changes are not in the index yet.

## Live Read Model vs Desired Model

- A collection stores the desired `embeddingProvider` / `embeddingModel` and the `activeEmbeddingProvider` / `activeEmbeddingModel` its active index was built with.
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
    "embeddingServiceId": "openai-4f2a9c1b7e",
    "activeEmbeddingProvider": "builtin",
    "activeEmbeddingModel": "onnx-community/embeddinggemma-2-ONNX",
    "distanceMetric": "ip",
    "storeConfiguration": {
      "hnsw": {
        "space": "ip"
      }
    },
    "chunkSize": 321,
    "chunkOverlap": 12,
    "retrievalK": 11,
    "retrievalDistanceThreshold": 0.33,
    "hybridSearch": true,
    "neighbourPassages": true,
    "ocr": false,
    "ocrLanguages": ["eng", "tur"],
    "jsonMapping": { "textField": "text", "idField": "id", "metadataFields": null },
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
        "embeddingModel": "onnx-community/embeddinggemma-2-ONNX",
        "embeddingServiceId": null,
        "ocr": false,
        "ocrLanguages": null,
        "jsonMapping": { "textField": "text", "idField": "id", "metadataFields": null },
        "sourceFolder": null,
        "vectorStore": "chroma"
      },
      "desiredSnapshot": {
        "distanceMetric": "ip",
        "chunkSize": 321,
        "chunkOverlap": 12,
        "embeddingProvider": "openai-compatible",
        "embeddingModel": "embed-patched-http",
        "embeddingServiceId": "openai-4f2a9c1b7e",
        "ocr": false,
        "ocrLanguages": null,
        "jsonMapping": { "textField": "text", "idField": "id", "metadataFields": null },
        "sourceFolder": null,
        "vectorStore": "chroma"
      },
      "changedFields": [
        "distanceMetric",
        "chunkSize",
        "chunkOverlap",
        "embeddingProvider",
        "embeddingModel",
        "embeddingServiceId"
      ],
      "documentsChanged": false,
      "reasons": ["settings_changed"],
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
- The index snapshots also carry `vectorStore`, the vector database the index was built in (`activeSnapshot`) and the one this server uses (`desiredSnapshot`, the machine setting `RAG_VECTOR_STORE`): `chroma`, `pgvector`, `qdrant`, `weaviate` or `opensearch`, `chroma` for an index built before it was recorded. After a server switches databases, `changedFields` contains `vectorStore` until the collection is re-indexed. While the server keeps the old database for the switch (`RAG_VECTOR_STORE_PREVIOUS`), `indexState.readsPreviousVectorStore` is present: `true` while the active index is still there (searches read it there and the note says so), `false` once the collection is in the server's own database; without a switch the field is absent. See [Switching a server to another database](./configuration.md#switching-a-server-to-another-database).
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
      "storeConfiguration": {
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
      "storeConfiguration": {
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
      "storeConfiguration": {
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
- `failed_build` indicates a target physical collection that never became active. Its `cleanupError` is the job's error. Until the cleanup has made its one pass over what the build may have left in the vector store, it has a `deleteAfter` (the next attempt); afterwards it has none ([operations.md](./operations.md#index-lifecycle-and-cleanup)).
- Response includes `Cache-Control: no-store`.

### `GET /v1/admin/audit-log`

Returns the persisted operational audit log in newest-first order.

Supported query params:

- `collectionId`
- `operation`
- `accessKeyId`
- `status` (`started`, `succeeded`, `failed`, `rejected`, `skipped` or `cancelled`; anything else is `400 INVALID_REQUEST_BODY`)
- `channel` (`mcp`, `website` or `app`; anything else is `400 INVALID_REQUEST_BODY`)
- `answered` (`true` or `false`; anything else is `400 INVALID_REQUEST_BODY`)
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
      "channel": "website",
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

- `collectionId`, `operation`, `accessKeyId`, `status` and `channel` are optional filters; each can be supplied multiple times for an OR filter over exact matches. An `accessKeyId` of another tenant matches nothing (no error).
- `answered=false` lists the questions the documents could not answer (`answered=true` the answered ones); rows that are not queries match neither.
- Recorded operations include `collection_create`, `collection_update`, `delete` (collection), `document_upload`, `document_delete`, `document_search_update`, `reindex`, `job_cancel`, `job_delete`, `job_delete_batch`, `access_key_create`, `access_key_update`, `access_key_delete`, `user_create`, `user_update`, `user_delete`, `password_change`, `admin_setup`, `settings_update`, `embedding_service_create`, `embedding_service_update`, `embedding_service_delete`, `chat_service_create`, `chat_service_update`, `chat_service_delete`, `chat_settings_update`, `chat_settings_reset`, `chat_system_prompt_update`, `chat_system_prompt_reset`, `evaluation_questions_replace`, `evaluation_run_start`, `evaluation_run_cancel`, `evaluation_run_delete`, `query` and `retrieve`, plus index job events (`index_job`) and the security events below. Reading a job (`GET /v1/admin/jobs/:jobId` and `/events`) is not recorded. `GET /v1/admin/audit-log/operations` lists the ones in the tenant's log.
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
- `mmr`: `{ applied, lambda, candidates, selected, reason? }`, only for a retrieve or query of a collection with MMR diversity on (`applied: false` when the candidates' vectors could not be read; then the passages keep the over-fetched order).
- `neighbours`: `{ applied, window, added }`, only for a retrieve or query of a collection with neighbouring passages on (`applied: false` when loading them failed).
- `answered`: `true`, or `false` when the documents did not hold the answer. Such a row is `succeeded` with no `errorCode`: the request worked and nothing was made up. The client still got `422`; the code is in `noAnswerReason` (`NO_RELEVANT_CONTEXT` or `ANSWER_NOT_IN_RETRIEVED_CONTEXT`).
- `chatServiceId`, `chatModel`, and `tokens` (`{ input, output, total }`) when the model's usage report gives them.
- On a failure: `cause`, `stage` and `waitedMs`. The row's `message` is the error the client got (left out for `INTERNAL_ERROR`).
- A client that disconnects before the end gives a row with status `failed`, `499`, `errorCode: CLIENT_CLOSED_REQUEST` and `cause: client_closed`.
- `question`: only with the setting `auditQuestionText` (off by default: personal data), the first 500 characters. Answers are never kept.

**Where the request came from.** Every row answers `channel`: `mcp` when the request went to the MCP server (`details.path: "/v1/rag/mcp"`, however it ended), `website` for another public request that carried an `Origin` (a page, in a browser), and `app` for a public request with no `Origin` (a backend, a script, curl, an assistant that is not a page). A row that is not a public request — the panel's own calls, the index jobs, the sign-ins — has `channel: null` and matches no `channel` filter. Nothing new is stored to answer it: the server reads `details.path`, `details.tool` and `details.origin`, the fields the rows already carry. The `channel` query parameter takes the same three names (repeatable, an OR filter) and answers `400 INVALID_REQUEST_BODY` for anything else. The admin panel shows the channel as a badge next to the key in the Source column, with the origin under it when there is one, and its filter picks channels alongside the other filters.

**Rows of the MCP server.** Every tool call of `POST /v1/rag/mcp` writes its own row (the request log has no operation for that path), with the key's `collectionId` and `accessKeyId` and `details.transport: "mcp"` plus `details.tool` — the tool's name — so the row says which tool was called: `operation: "retrieve"` for `ragstation_search`, `ragstation_read_around` and `ragstation_read_document_part`, and `operation: "read"` for `ragstation_list_collections` and `ragstation_list_documents` (a listing finds no passages, and `read` is what the rate limiter writes for this endpoint, so one operation filter finds them together). The protocol's own requests (`initialize`, `tools/list`) write none. The request the key's rate limit turned away is written by the rate limiter, with no transport and no tool (no call was made) and `details.path: "/v1/rag/mcp"`, so the rows of one endpoint can be found with the `operation`, `accessKeyId` and `channel` filters of [`GET /v1/admin/audit-log`](#get-v1adminaudit-log). The admin panel shows `details.tool` under the operation's name in its Audit log table, as the server writes it. Rows older than this version hold what the versions that wrote them wrote: `v0.14.0` and `v0.15.0` wrote one row for the search and the read-around and none for the two listing tools, and every MCP row they wrote carries `details.transport`, `details.tool` and `details.path`, so it reads as an MCP call of that tool and as channel `mcp` all the same.

**Rate-limit rows.** A `429` is one row with status `rejected` and `errorCode: RATE_LIMIT_EXCEEDED`, with `details.rateLimitKey`, `limit`, `resetAt` and `retryAfterMs`. At most one row a minute per rate-limit bucket; `details.suppressed` says how many were left out since the last row (limits: [operations.md](./operations.md#logs-and-timings)).

**Security events.**

- `access_denied` (status `rejected`): a public request that was refused: `ACCESS_KEY_INVALID` (wrong or deleted key), `ACCESS_KEY_ORIGIN_NOT_ALLOWED` (website not allowed), `ACCESS_KEY_REQUIRED`, or `COLLECTION_NOT_FOUND` for a key asking for another collection. `accessKeyId` is set only when the key is valid; for an unknown token `details.keyFingerprint` holds an 8-hex SHA-256 fingerprint of the token sent (never the token). `details` carries `origin`, and `requestedCollection` when the caller is unknown (`collectionId` is set only for a valid key). The tenant is the key's, or the server's organisation; `x-tenant-id` is never used. CORS preflights are not logged.
- `login_succeeded`, `login_failed`, `login_locked` (`rejected`, 429) and `logout`: with the user name tried (lower case, at most 64 characters, control characters replaced), `clientIp` and `details.userAgent`. The password is never recorded. Admin requests without a session (any 4xx) name no user and use the default tenant: `x-user-id` and `x-tenant-id` are never taken for them.
- Flood guard: refusals, failed sign-ins and unauthenticated admin requests are written at most once a minute per caller, with a cap per address and overall; the next row carries `details.suppressed`. Numbers and the worst case: [operations.md](./operations.md#logs-and-timings).
- A chat or embedding provider's own error text is not kept as a row's `message`; only the code and a generic message are.

**Changes record values, never secrets.** Update rows say what changed and from what to what; lists, objects and secrets are never written as values:

- `settings_update`: `details.changedSettings` (the keys) and `details.changes` (`{ key: { from, to } }`, effective values; a reset records the default; a value saved unchanged is not listed).
- `collection_update`: `details.changedFields` and `details.changes` with from/to for the short fields (`displayName`, embedding provider, model and service, `distanceMetric`, `chunkSize`, `chunkOverlap`, `retrievalK`, `retrievalDistanceThreshold`, the rerank fields, `hybridSearch`, `keywordWeight`, `neighbourPassages`, `neighbourWindow`, the MMR fields (`mmr`, `mmrLambda`), `ocr`, `ocrLanguages`). `ocrLanguages` is written as one bounded comma-separated value, not as a list. `description`, `systemPrompt` and `jsonMapping` are only listed as changed; no `sourceFolder` values.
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
- Copying is only safe when nothing that turns a file into chunks and vectors changed, so the job rebuilds everything instead, and says why in `fullReason`, when: there is no active index (`no_active_index`), its settings are unknown (`snapshot_missing`), it was built with another loader/chunker version or other versions of the packages that read and split files (`format_version_changed`, see `formatFingerprint` in the index snapshot; indexes built before incremental re-index are rebuilt fully once), the embedding provider, model or service changed, or the service now points at another URL (`embedding_changed`), `chunkSize` or `chunkOverlap` changed (`chunk_settings_changed`), `distanceMetric` changed (`distance_metric_changed`), the server now uses another vector database than the one the active index is in and does not read that one (`vector_store_changed`; during a switch with `RAG_VECTOR_STORE_PREVIOUS` the job stays incremental and copies from the previous database, see [configuration.md](./configuration.md#switching-a-server-to-another-database)), or the active index could not be read (`active_index_unreadable`) or listed fewer chunks than it holds (`active_index_incomplete`). A file is also re-read (not copied) when its stored chunks have a gap in their order. A change of the [OCR](#ocr) settings does **not** rebuild everything: the job stays incremental, reads again the files that need OCR (their `ocrNeed` in [the documents listing](#get-v1admincollectionscollectionidfiles), including every file whose OCR is not known) and copies the rest. (`ocr_changed` was the reason for that rebuild before; jobs recorded by earlier versions still carry it.) A change of the [JSON record mapping](#json-and-json-lines-records) also does **not** rebuild everything: the job stays incremental, reads JSON and JSON Lines files again and copies unchanged files of every other format. The listing of the active index reads ids and metadata only; texts and vectors are read per write slice by id. When a slice cannot be read (or a stored chunk has no vector), those chunks are embedded instead (event `CHUNK_COPY_FALLBACK`), with the text taken from the stored chunk or, if that is missing too, from the unchanged file read again.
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
- A job of a collection without documents fails with "This collection has no indexable documents. Upload documents (.txt, .md, .pdf, .png, .jpg, .jpeg, .doc, .docx, .pptx, .html, .htm, .epub, .csv, .xlsx, .json, .jsonl), then re-index."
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

`204`, or `409 EMBEDDING_SERVICE_IN_USE` with `details.collections` (`[{ id, displayName }]`) while any collection still uses it; switch those collections to another service and re-index, or delete them, first.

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

## Rerank services

A rerank service is an external reranker a collection can use instead of the built-in cross-encoder ([Reranking](#reranking)): any service answering the shared rerank shape — `POST {baseUrl}/rerank` with `{ "model", "query", "documents", "top_n" }` and a `{ "results": [{ "index", "relevance_score" }] }` answer, as Jina, Cohere and the OpenAI-compatible serving stacks (TEI, vLLM, Infinity) do. The endpoints are the shared service-connection endpoints, so everything said about [embedding services](#embedding-services) applies: tenant-scoped, keys in plain text in the registry but never returned, `http`/`https` only, redirects never followed, a duplicate base URL is a warning not an error, and changes take effect on the next search without a restart.

Which service a collection reranks through is a collection setting (`rerankServiceId` + `rerankModel`, see [Reranking](#reranking)) — unlike the chat choice there is no tenant-wide default reranker. Deleting a service that collections still use is `409 RERANK_SERVICE_IN_USE`; a service deleted out from under a collection never breaks its searches — they keep vector order with `rerank.applied: false` and the reason. Managing services needs the `manageRerankServices` capability (admin role).

### `GET /v1/admin/rerank-services`

→ `200`: `{ "services": [...], "warnings": [...] }`, the shared service shape (`id`, `name`, `baseUrl`, `apiKeyConfigured`, `maxParallelRequests`, `collections`, `createdAt`, `updatedAt`; never the key).

### `POST /v1/admin/rerank-services`

`{ "name", "baseUrl", "apiKey"?, "maxParallelRequests"? }` → `201` with the service. Needs an action token.

### `POST /v1/admin/rerank-services/test`

`{ "serviceId" }` or `{ "baseUrl", "apiKey"? }` → `200` `{ id, name, ok, reachable, authOk, models, error? }`: a free `GET {baseUrl}/models` check, never a rerank. No action token (nothing is stored).

### `PATCH /v1/admin/rerank-services/:serviceId`

`{ "name"?, "baseUrl"?, "apiKey"?, "maxParallelRequests"? }` → `200`; `apiKey: null` removes the key. Needs an action token; audited with the changed fields (the key only as changed/removed, never its value).

### `DELETE /v1/admin/rerank-services/:serviceId`

→ `204`; `409 RERANK_SERVICE_IN_USE` while a collection reranks through it (`details.collections`). Needs an action token.

## Documents of a collection

Upload, list, open, replace and delete the documents of a collection. Every collection's uploaded documents live in its own folder, `data/collections/<collection id>` (a collection can instead read a [server folder](#server-folders), read-only). The admin panel's Documents tab uses exactly these endpoints.

- After an upload (new or replaced document), the collection's `indexState` becomes `reindex_required` with `documentsChanged: true` until the next successful reindex (`POST /v1/admin/collections/:collectionId/reindex`). Until then, searches use the previous content.
- A delete takes effect in search right away: the document's chunks are removed from the active index (vector and keyword index), so no reindex is needed (and the last document of a collection can be removed too).
- A document can also be taken **out of search without deleting it** (`PATCH .../files/:fileName` with `{"includeInSearch": false}`): its chunks leave the active index at once, the file stays in the collection and in the listing marked as hidden, and index jobs skip it while it is hidden — for a document that must not be found for a while but must not be lost either, such as a superseded policy kept for the record.

Rules for every upload, delete and includeInSearch switch:

- While a reindex job of the collection is queued or running, uploads, deletes and the includeInSearch switch return `409 COLLECTION_INDEX_ALREADY_RUNNING` (`details.jobId`, `details.status`).
- A collection that reads a [server folder](#server-folders) is read-only here: uploads and deletes return `409 COLLECTION_FILES_READ_ONLY` (`details.sourceFolder`) and nothing is written or deleted. The files change in the folder itself. The includeInSearch switch is the one exception: it writes nothing to the folder — the registry alone remembers it — so it works for folder collections too.
- Supported types: `.txt`, `.md`, `.pdf`, `.png`, `.jpg`, `.jpeg`, `.doc`, `.docx`, `.pptx`, `.html`, `.htm`, `.epub`, `.csv`, `.xlsx`, `.json`, `.jsonl` (the list is `uploads.extensions` in `GET /v1/admin/server-info`). An image is only indexed when the collection has [OCR](#ocr) on. File names are plain names (no paths), may not start with a dot, and may not contain `< > : " | ? *` or control characters. UTF-8 names (for example Turkish characters) are kept.
- Each file may be at most `maxUploadFileSizeMb` (Settings > Uploads; default 50 MB; larger files return `413 FILE_TOO_LARGE`), at most 20 files per request (`400 TOO_MANY_FILES`).
- Uploads, deletes and the includeInSearch switch need the `manageDocuments` capability (operator, admin) and an action token for the exact path, like other mutations.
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
    { "name": "handbook.pdf", "sizeBytes": 248331, "modifiedAt": "2026-11-18T10:12:03.000Z", "supported": true, "includeInSearch": true, "ocrNeed": "scanned_pages" },
    { "name": "photo.png", "sizeBytes": 184320, "modifiedAt": "2026-11-18T10:14:00.000Z", "supported": true, "includeInSearch": true, "ocrNeed": "image_file" },
    { "name": "notes.txt", "sizeBytes": 1520, "modifiedAt": "2026-11-18T10:15:00.000Z", "supported": true, "includeInSearch": false, "ocrNeed": null }
  ],
  "fileCount": 3,
  "totalBytes": 434171,
  "indexState": { "status": "reindex_required", "reindexRequired": true, "documentsChanged": true, "reasons": ["documents_changed"], "note": "Documents changed since the last index. Re-index to search the current documents." }
}
```

`indexState` is abbreviated here; it has the same shape as in `GET /v1/admin/collections/:collectionId`. `name` is the file name; `supported: false` marks files the indexer skips. `includeInSearch: false` marks a document taken out of search (see the PATCH below): it is listed like every other file — the switch hides it from searchers, never from the admins who manage the collection. `includeInSearch: true` promises only that nothing hides the document, not that it can be found now: a supported file that is not indexed yet can be found only after the next successful index job, and a file that is not supported or has no readable text is never found. `sourceFolder` is the [server folder](#server-folders) the collection reads, or `null` for uploaded documents; `writable` is `false` for a folder collection (its files cannot be uploaded or deleted here). For a folder collection `name` is relative to the folder, with `/` separators, and may include subfolders (`2026/leave.pdf`).

`ocrNeed` says whether the file needs [OCR](#ocr) to be searchable at all, and why:

| `ocrNeed` | Meaning |
| --- | --- |
| `image_file` | A PNG or JPEG: its pixels give text only through OCR. Known from the file type, so an uploaded or folder image has this answer before anything was indexed. |
| `scanned_pages` | A PDF with at least one page without a usable text layer (fewer than 20 characters of text). Its other pages keep their text; the file as a whole needs OCR. |
| `has_text` | Read, and nothing in it needs OCR. |
| `null` | Unknown: RAGStation has not read this file, or has not read it in this form (it was never indexed, or its size or modification time changed since — a document replaced in a server folder is never shown with the answer of the file it replaced). |

When it is worked out: a re-index that reads a file answers it for that file (an index job stores it), and uploading an image answers it at once. A file an incremental re-index copies is not read again, so it keeps the answer it was given the first time. Nothing here reads a file at request time. The admin panel's [Documents tab](./admin_api_endpoints.md#documents-of-a-collection) marks the `image_file` and `scanned_pages` files while the collection's OCR is off, and says to turn it on and re-index.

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
    { "name": "photo.gif", "code": "UNSUPPORTED_FILE", "reason": "Unsupported file type. Supported: .txt, .md, .pdf, .png, .jpg, .jpeg, .doc, .docx, .pptx, .html, .htm, .epub, .csv, .xlsx, .json, .jsonl." }
  ],
  "indexState": {
    "status": "reindex_required",
    "reindexRequired": true,
    "activeSnapshot": {
      "distanceMetric": "l2",
      "chunkSize": 500,
      "chunkOverlap": 200,
      "embeddingProvider": "builtin",
      "embeddingModel": "onnx-community/embeddinggemma-2-ONNX",
      "embeddingServiceId": null,
      "ocr": false,
      "ocrLanguages": null,
      "jsonMapping": { "textField": "text", "idField": "id", "metadataFields": null },
      "sourceFolder": null,
      "vectorStore": "chroma"
    },
    "desiredSnapshot": {
      "distanceMetric": "l2",
      "chunkSize": 500,
      "chunkOverlap": 200,
      "embeddingProvider": "builtin",
      "embeddingModel": "onnx-community/embeddinggemma-2-ONNX",
      "embeddingServiceId": null,
      "ocr": false,
      "ocrLanguages": null,
      "jsonMapping": { "textField": "text", "idField": "id", "metadataFields": null },
      "sourceFolder": null,
      "vectorStore": "chroma"
    },
    "changedFields": [],
    "documentsChanged": true,
    "reasons": ["documents_changed"],
    "note": "Documents changed since the last index. Re-index to search the current documents."
  }
}
```

Files that cannot be accepted are listed in `rejected` (`UNSUPPORTED_FILE` or `INVALID_FILE_NAME`) while the others are stored. If no file can be accepted, the response is `400 UNSUPPORTED_FILE` with the list in `details.rejected`. A request without files, or one that is not `multipart/form-data`, returns `400 INVALID_REQUEST_BODY`.

File names are read as UTF-8, as browsers send them. A name that was not sent as UTF-8 (some Windows command-line tools send their code page, CP1254 for Turkish: the curl that comes with Git for Windows does, Windows' own `C:\Windows\System32\curl.exe` does not) usually loses its non-English letters, which arrive as `�` (U+FFFD); a name holding that character is refused with `INVALID_FILE_NAME` and a reason that says to rename the file or upload it with a tool that sends UTF-8 names. The name is not converted: getting the letters back would mean guessing the code page. What the check cannot see: letters of another code page whose bytes happen to form valid UTF-8 decode to other letters and are stored, and no error says the name was meant differently. A file stored under such a name before this check can still be deleted.

### `DELETE /v1/admin/collections/:collectionId/files/:fileName`

Deletes one document and returns `204 No Content`. URL-encode the name (for example `my%20notes.md`). An unknown name returns `404 DOCUMENT_NOT_FOUND`.

If the collection has an active index, the document's chunks are removed from it first, and the collection's `chunkCount` and `documentCount` are lowered accordingly and `indexedFileCount` by one; the document no longer appears in search results. If the vector store cannot be reached, the response is `503 COLLECTION_STORAGE_INCONSISTENT` and nothing is deleted, so the request can be retried.

### `PATCH /v1/admin/collections/:collectionId/files/:fileName`

Takes one document out of search (`{"includeInSearch": false}`) or puts it back (`true`) — without touching the file itself. URL-encode the name; a document in a subfolder of a server folder collection encodes its slashes too (`policies%2F2024%2Fleave.pdf`).

```json
{ "includeInSearch": false }
```

**Hiding** removes the document's chunks from the active index right away — the same removal a delete does, with the same failure contract: if the vector store cannot be reached, the response is `503 COLLECTION_STORAGE_INCONSISTENT` and nothing is hidden, so the request can be retried. The file itself stays in the collection and in the documents listing, marked as hidden, and index jobs skip it while it is hidden: no re-index — manual, scheduled or started by the folder check — brings it back. A job that was already running when this request passed its `409` check does not undo it either: the job reads the switch again just before it swaps the new index in, and a hide whose row is written before that second read is left out of the new index, counts included — the one window this leaves is under the second edge below. Needs no re-index and no re-reading of anything; the answer is immediate:

```json
{ "fileName": "old-policy.pdf", "includeInSearch": false }
```

**Showing again** starts an incremental re-index that reads the document back in, and the answer carries the job:

```json
{ "fileName": "old-policy.pdf", "includeInSearch": true, "reindexJob": { "id": "job_01J…", "status": "queued" } }
```

The document is searchable again when the job finishes (an incremental job copies the unchanged files, so only the returning one is read and embedded). No job is started — `reindexJob` is `null` — when there is nothing to restore into: the collection was never indexed, or the file is gone from its folder (then the switch is simply forgotten). The answer names no reason; these are the two cases. If the re-index cannot start because the embedding model cannot be reached, the document stays hidden and the error says why, so the request can be retried.

A started job can still fail or be cancelled: the switch is off, the document's chunks are not in the index until the next successful re-index, and the collection says so — the listing answers `includeInSearch: true` for the file while `indexState` is `reindex_required` with `documentsChanged: true`, exactly as after an upload. The next re-index (manual, or the folder check for a server folder collection whose fingerprint changed) reads it back in; no document is skipped, because none is hidden any more.

Setting the state the document already has changes nothing and starts no job. Hiding a name the collection does not hold returns `404 DOCUMENT_NOT_FOUND`.

Four edges, honestly:

- A document **deleted through the API** takes its switch with it — the same name uploaded later starts visible. The rule holds when the delete completes in the middle of a hide too: the hide re-checks the file after its write, answers `404 DOCUMENT_NOT_FOUND` and leaves no row behind.
- A **hide and a re-index can overlap by one window**: the `409` check is a check, not a lock. A hide whose check ran before the job record existed and whose row is written after the job's second read — its own index removal took longer than the whole build up to that point — leaves the document in the new index while it is hidden; it leaves search at the next re-index, which reads the list again and skips the document (a hidden document is neither read nor copied). Closing the window would mean serialising document switches against jobs, which this API deliberately does not do.
- A hidden document **replaced by an upload stays hidden**: the switch is an admin's decision, not a property of the file's bytes, and unhiding is always explicit.
- A **server folder** collection's file that leaves the folder outside the API (deleted or renamed there) keeps its switch: only the delete route, an unhide and the collection's deletion remove a row, and nothing sweeps a row whose file is gone. A file added back later **under the same name is still out of search** — the listing marks it `includeInSearch: false`, every re-index skips it, and the folder check does not undo it — until someone sends `{"includeInSearch": true}`, which then starts the re-index that reads it back in.

The switch changes what every searcher finds, so it is recorded in the [audit log](#get-v1adminaudit-log) as `document_search_update` on the collection, like an upload or a delete. The row names the collection, not the document.

### `GET /v1/admin/collections/:collectionId/file-content`

Opens one document in its own bytes, streamed — the route behind the **Open** link of every row of the admin panel's [Documents tab](#documents-of-a-collection), which opens it in a new browser tab. Query: `name` (required), the file's name **exactly as the listing gives it**, URL-encoded; a [server folder](#server-folders) collection's subfolder names carry their `/` (`2026/leave.pdf`).

- **Who:** the capability `read` — whoever may list the collection's files may open them, viewer included. No action token (a read). Signed-in panel users only: an access key gets nothing from this route (it is not under `/v1/rag`), and there is no MCP tool or chatbot path to it.
- **What the browser gets:** PDF, PNG, JPEG and TXT/MD are shown in the tab (`Content-Disposition: inline`, a `Content-Type` the server chooses from the file's extension — `application/pdf`, `image/png`, `image/jpeg`, `text/plain; charset=utf-8`). **Every other supported type downloads** (`Content-Disposition: attachment`, `application/octet-stream`), HTML above all: an uploaded HTML file served inline from the panel's origin would be stored XSS with the admin's session. The type never comes from the file's content or from the client.
- **Every answer of the route carries** `Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff` and `Cache-Control: no-store` (errors included, the sign-in 401 and the capability 403 too). `Content-Disposition` names the file RFC 6266 encoded — `filename*` (RFC 5987) carries the exact name (quotes, Turkish letters, spaces, line breaks alike), `filename` an ASCII-safe fallback; only the file's own name goes in, never a path.
- **Which files:** exactly the ones the [listing](#get-v1admincollectionscollectionidfiles) shows, found by the same folder walk: a name that is unknown, hidden (a leading dot, or under `node_modules`), unsupported (`supported: false`), a folder, a symlink, or one that would escape the collection's folder (`../`, an absolute path, a NUL) is `404 DOCUMENT_NOT_FOUND` — no path is ever built from the requested name. An unknown collection is `404 COLLECTION_NOT_FOUND`; another tenant's is `403 COLLECTION_FORBIDDEN`, like the listing. A missing `name` is `400 INVALID_REQUEST_BODY`.
- **While the collection is busy:** reading is never refused while a reindex job runs or an upload goes on — the listing is not refused either, and opening changes nothing. The file is streamed, not read into memory; a file removed or replaced mid-stream ends the response cleanly (the connection stops after what was sent).
- **Audit:** no row, like every read — the audit log records changes (an upload, a delete), not openings.

## Evaluation

`npm run eval` measures retrieval on the built-in test corpus; the question an operator actually has — does search find the right passage in **my** documents, and which settings suit **this** collection best — is what these routes answer. A collection carries an **evaluation question set**: what a user would ask, the document the answer is expected in, and a phrase the answering passage must contain. An **evaluation run** searches every question through the real retrieval path — the same `retrieveSources` a live `/retrieve` uses, embeddings, vector store, keyword index, reranker, MMR and all — against the collection's active index, and measures how often the right passage would have been found.

- **The hit rule is the one of `npm run eval`.** A passage is a hit when it comes from the expected document and — when the question names a phrase — its text contains the phrase, matched case-insensitive and whitespace-normalised. The expected file matches by full name or folder-relative tail, either separator, so in a folder collection a bare name also matches a file of that name in a subfolder. Upper and lower case follow the general Unicode rule, not the Turkish one: write a phrase with `İ` or `ı` in the case the document has. The questions, phrases and results are kept in the registry whatever the audit settings say, and every signed-in role can read them. A run's ranking numbers are taken before the distance threshold (see how a run measures, below), as `npm run eval` without `--hybrid` takes them; `npm run eval --hybrid` applies the threshold first, so compare a run's `hitVisible` with it there. The two also differ in depth: `npm run eval` looks at its `--k` passages (default 5), so its MRR counts nothing below them.
- **A no-answer question** (`expectFile: null`) measures the other half: the documents hold no answer, and the question is correctly rejected when every passage stays beyond the distance threshold — what `/query` relies on not to invent answers (a reranker's minimum score that leaves nothing also counts). It never hits, and `expectContains` must be null for it (`400 INVALID_REQUEST_BODY` otherwise).
- **Runs measure the collection as deployed.** A run never reimplements the search and never overrides the embedding: queries must use the model the active index was built with (comparing embedding models is a second index, not a second search). What a run may override is the query-time retrieval settings — `overrides` in the start request lays them over the collection's own for that run only: absent keys keep the collection's values, an explicit `null` means the default or the feature off (a run can switch the reranker off even when the collection has one). Two runs of one question set answer which settings suit the collection best.
- **Asynchronous, one at a time.** `POST` answers the run in status `running` (also while it waits for another collection's run); poll the detail for `progress.done`/`progress.total`, then `done` with the summary and per-question results, `failed` with the error, `cancelled` (stopped on request — see the cancel route), or `interrupted` (the server stopped mid-run). Runs of one server execute one after another, since their searches share the embedding scheduler with live traffic. A collection has at most one unfinished run.
- **How a run measures.** Each question is searched twice.
  - **The measured search** has **no distance threshold** (the run's `rerankMinScore` still applies to it) and goes **at least 10 deep** (to the run's `retrievalK` when that is above 10), so `hitAt1` / `hitAt5` / `mrr` are properties of the ordering: runs that differ only in a k of 10 or less give the same numbers, and `hitAt5` is hit@5 even with a k of 1. With a reranker the depth is its candidate pool instead (`rerankCandidates`, or k when that is larger), the pool a live search scores. `hitWithinThreshold` is the share of answerable questions with a hit inside the threshold among these passages (the threshold-calibration signal).
  - **The live search** is the one `/retrieve` makes with the run's settings. `hitVisible` (the share of answerable questions whose answer it returned) and `correctlyRejected` (it returned nothing) come from it.
  - **Where the two can disagree:** a live search applies the threshold before MMR and the reranker, and with hybrid search or MMR its candidate pool grows with k. So the rank the measured search reports is not always the place `/retrieve` puts that passage.
  - **What neither covers:** a request's own `k`, `files` or `metadata`, and the neighbouring passages that `/retrieve` and `/query` add as `context` (a phrase found only in a neighbour is not a hit), and the context cap of `/query`.
- **When a search fails.** One question whose search fails or times out no longer fails the run: the question is recorded with its error and excluded from every share (`errorCount` in the summary — an error is not a miss, and counting it as one would measure the outage instead of the retrieval). The run itself fails when the breakage is clearly not the question's: three questions in a row that cannot be searched, or no question at all. Either of a question's two searches failing makes it an errored one. A re-index that replaces the collection's index mid-run fails it. A reranker that is busy (its queue wait ran out) or times out on a question makes that question an errored one, under the same rules. The run also fails on a reranker, keyword search or MMR that cannot run (a live search would answer in plain vector order; a run would report numbers for settings it never measured). A reranker model that is not loaded yet starts loading, so a later run works. A document deleted or taken out of search during a run is simply no longer found by the questions searched after it.
- **A run is a snapshot.** It keeps its own copy of the questions it searched, and `settings` records the effective search settings it ran with — the collection's own at the moment it started, with the overrides over them — so two runs are compared by what they searched with, even when the collection was edited since. What it does not record: the documents of that moment (a changed document's effect is the measurement's, not noise).
- **At most 50 runs** are kept per collection; starting one more drops the oldest finished one.
- **Who:** the write routes (replacing the questions, starting, cancelling and deleting a run) take the capability `evaluateCollection` (operators and admins — a run's cost is a reindex's smaller sibling) and an action token; the reads are a plain `read`. Everything is per tenant; deleting the collection sheds its questions and runs. The write operations are recorded in the collection's activity log (`evaluation_questions_replace`, `evaluation_run_start`, `evaluation_run_cancel`, `evaluation_run_delete`).

### `GET /v1/admin/collections/:collectionId/evaluation/questions`

The collection's evaluation questions, in their order: `{ "questions": [{ id, question, expectFile, expectContains }] }`.

### `PUT /v1/admin/collections/:collectionId/evaluation/questions`

Replaces the whole set at once (action token). Body: `{ "questions": [{ "id"?, "question", "expectFile", "expectContains" }] }` — positions are the array order, at most 200 questions of at most 1000 characters, `expectFile` at most 1000, phrases at most 500. A question that carries the `id` a previous GET returned keeps it, so editing the set does not break the per-question comparison of runs (every id must be unique in the set, `400` naming the positions otherwise); a question without one is new and gets a generated id. An id is at most 200 characters. The answer is the set as stored, plus `warnings`: which `expectFile` names match no document (`no_matching_document` — a typo would count as a silent miss in every run), match searchable documents in more than one folder (`ambiguous_match`), or cannot be found while the document is out of search (`document_out_of_search`) or of a type the indexer does not read (`document_not_supported`). Warnings never block the write — the documents change independently of the questions — and a folder that cannot be listed yields none.

### `POST /v1/admin/collections/:collectionId/evaluation/runs`

Starts a run (action token). Body: `{ "overrides": { ... } }` — optional; the keys are the collection's own retrieval-setting names (`hybridSearch`, `keywordWeight`, `rerankModel`, `rerankCandidates`, `rerankMinScore`, `mmr`, `mmrLambda`, `retrievalK` 1–50, `retrievalDistanceThreshold`), validated against the same ranges, an unknown key or reranker model a `400`. `201` answers `{ "run": { ..., "status": "running", "progress": { "done": 0, "total": N } } }`. `409 EVALUATION_RUN_REFUSED` when the collection has no questions (`details.reason` `no_questions`), was never indexed (`never_indexed`) or has an unfinished run (`run_active`).

### `GET /v1/admin/collections/:collectionId/evaluation/runs`

The collection's runs, newest first, without their per-question results (the detail has them).

### `GET /v1/admin/collections/:collectionId/evaluation/runs/:runId`

One run, with its per-question results when finished. The summary of a done run: `questionCount`, `answerableCount` / `noAnswerCount` (of the measured questions — the shares' denominators), `errorCount` (the questions that could not be searched, excluded from every share), `hitAt1` / `hitAt5` / `mrr` over the answerable questions (the ordering of the measured search), `hitWithinThreshold` (how often the hit lay inside the run's distance threshold — the threshold-calibration signal), `hitVisible` (how often the live search with these settings returned the answer), `correctlyRejected` over the no-answer questions, and `meanSearchMs`. Each result carries the question, the first hit's rank in the measured ordering (null when none hit), the best distance among the measured passages (hit or not, for the threshold question), `hitWithinThreshold` / `hitVisible` of its own, its passages in short form (file, distance, hit), and `error` when the question could not be searched. `meanSearchMs` is the time of the live search. The run also carries `settings`: the effective search settings it ran with. A run made by an unreleased build before this measurement has `settings: null`: its `hitAt5` is hit@k and its `hitWithinThreshold` only says that something was found, so do not compare it with newer runs.

### `POST /v1/admin/collections/:collectionId/evaluation/runs/:runId/cancel`

Cancels a running run (action token). `200` answers the run in status `cancelled`: the runner stops after the question in flight, and what was measured until then is not written — a cancelled run has no results, its progress says where it stopped. A run that is not running answers `409 EVALUATION_RUN_NOT_ACTIVE` — deliberately not idempotent, so a client never mistakes a finished run's numbers for a stopped one's.

### `DELETE /v1/admin/collections/:collectionId/evaluation/runs/:runId`

Deletes a finished run (action token, `204`). A running run cannot be deleted — `409 EVALUATION_RUN_ACTIVE`; cancel it first.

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

An app or a website reads a collection through the public RAG API with a **collection access key** (`Authorization: Bearer <key>`; rules, CORS and errors in [Access keys](./user_api_endpoints.md#access-keys-websites-and-cors)). Keys and the code that uses them are managed here; the admin panel's **Access keys** and **Code samples** tabs are a client of these routes.

A key is **publishable** (its scope and what protects the collection: [Access keys](./user_api_endpoints.md#access-keys-websites-and-cors)), so it is stored in plain text and returned to admins. Whoever holds a key can read the collection's documents whole, not only search them (the MCP tool `ragstation_read_document_part`). Deleting the collection deletes its keys. Every key route needs `manageAccessKeys` (admins); responses that contain a key have `Cache-Control: no-store`. Creating, changing and deleting a key are recorded in the collection's activity log (`access_key_create`, `access_key_update`, `access_key_delete`, with `details.accessKeyId` and `details.accessKeyName`).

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
    { "id": "chat-widget", "audience": "app", "title": "Chat widget", "language": "html", "fileName": "chat-widget.html", "description": "A chat box for your website: ... It works on https://www.example.com.", "warnings": [], "code": "<!-- RAGStation chat box ..." },
    { "id": "javascript", "audience": "app", "title": "JavaScript", "language": "javascript", "description": "...", "warnings": [], "code": "..." },
    { "id": "curl", "audience": "app", "title": "curl", "language": "bash", "description": "...", "warnings": [], "code": "..." },
    { "id": "powershell", "audience": "app", "title": "PowerShell (Windows)", "language": "powershell", "description": "...", "warnings": [], "code": "..." },
    { "id": "python", "audience": "app", "title": "Python", "language": "python", "fileName": "ask_collection.py", "description": "...", "warnings": [], "code": "..." },
    { "id": "mcp-connection", "audience": "mcp", "title": "MCP connection details", "language": "text", "description": "...", "warnings": [], "code": "Server name: docs\nAddress: https://rag.example.com/v1/rag/mcp\n..." },
    { "id": "mcp-setup-prompt", "audience": "mcp", "title": "MCP setup prompt", "language": "text", "description": "...", "warnings": [], "code": "Add an MCP server to your own settings ...\n----- RAGStation MCP server -----\n...\n----- end of the values -----\n..." }
  ]
}
```

- `baseUrl`: the Settings value *Public address* (`publicBaseUrl`; `baseUrlSource: "setting"`), else the address this request was sent to (`"request"`; behind a proxy or a domain set the setting).
- `mode`: what the code asks for: `query` (a written answer with sources) or `retrieve` (the matching passages only, for apps that pass them to their own LLM). Without the `mode` parameter it is `defaultMode`: `query` when the tenant's chat LLM is ready (`queryAvailable`, exactly as `/query` decides), else `retrieve`. A chat LLM is optional: `query` can be chosen without one (with a `CHAT_NOT_CONFIGURED` warning); the chat widget, the JavaScript and the PowerShell script then fall back to `/retrieve` whenever `/query` answers `503 CHAT_NOT_CONFIGURED` (none chosen yet, or it was removed later), and curl and Python say how to switch to `/retrieve`.
- The texts are written by the server for the chosen `mode` and key (clients show them as they are):
  - each sample's `description` says what it does and where it works (the key's websites, any website, or "replace YOUR_ACCESS_KEY");
  - each sample's `warnings` say what stops that sample: `ACCESS_KEY_NO_ORIGINS` for the chat widget and the JavaScript when the key allows no website (curl, PowerShell, Python and the two MCP samples are not bound by websites);
  - `warnings` (`code`, `message`) say what stops every sample: `COLLECTION_NOT_INDEXED`, `CHAT_NOT_CONFIGURED` (worded for the chosen mode), `ACCESS_KEY_NOT_SELECTED` (worded for the caller: admins choose a key, others ask an admin for one), `BASE_URL_LOCALHOST` (the address is `localhost`, so the code works only on the server's computer) or else `BASE_URL_FROM_REQUEST`; both say where the public address is set (Settings > Apps & websites > Public address).
  - The server-wide key warning (`ACCESS_KEY_NOT_REQUIRED`) is described with the access keys and not repeated here.
  - each sample's `audience` says which client it is for: `app` (the chat widget, JavaScript, curl, PowerShell, Python — code an app or a website runs against `/v1/rag`) or `mcp` (`mcp-connection`, `mcp-setup-prompt` — the setup of an AI assistant for the collection's MCP server). A client shows the two in different places (the admin panel: the **Code samples** tab and the **MCP** tab) and groups them by this field, so it keeps no list of ids of its own.
  - What each sample says of the API: all of them send `question` and nothing else. The curl sample carries, under the working command, a **commented** second command with `k`, `files` and `metadata` — one example of each, and a line per option — and names the `Accept: text/event-stream` header of the stage stream; `/query` is shown without `k`, which it does not take. The JavaScript and Python samples name the same options in one comment each and point at the [API reference](./user_api_endpoints.md#post-v1ragcollectionscollectionidretrieve). The chat widget puts a source's location (page, slide, section, sheet and rows, or record — whichever the source carries) beside its file name, the way the panel's **Try it** does. The MCP connection details name every tool with the arguments it takes, read from the schemas the server registers. A test reads `/retrieve`'s and `/query`'s own request schemas and fails when an option is added that no sample mentions.
- The code: a chat widget (no libraries; no `<html>`/`<body>`, the box drawn in its own shadow root so the page's theme and the box's styles never mix, so it can be pasted into a Blogger HTML/JavaScript gadget, a WordPress Custom HTML block or any page, or saved as `chat-widget.html`; answers shown with safe Markdown built as DOM nodes, never `innerHTML`), a JavaScript `askCollection(question)` (browsers and Node.js 18+), a curl command (bash), a PowerShell script for Windows (Windows PowerShell 5.1 and PowerShell 7, pasted into a PowerShell window), a Python `ask_collection(question)` (standard library only) and the setup of an AI assistant for the [MCP server](./user_api_endpoints.md#mcp-server-post-v1ragmcp), in two agent-neutral samples that name no assistant: `mcp-connection` (`language: "text"`) lists the suggested server name, the address, the transport (`Streamable HTTP`), the `Authorization: Bearer <key>` header, and every tool with the arguments it takes (`question`, `k`, `files`, `metadata` for the search; `passageId`, `before`, `after` for the read-around; none for the two listings) — everything an MCP client needs for a setup by hand — and `mcp-setup-prompt` is one English text with the same values between delimited lines, which the user pastes into the coding assistant they use; the assistant then writes its own MCP settings in its own format, is told to stop and ask the user when the key is the `YOUR_ACCESS_KEY` placeholder or the server refuses it (never to look for a key or another credential anywhere else), to add the server next to the MCP servers already configured and leave those as they are, not to put the key in a file that gets committed, connects and calls `ragstation_list_collections` to show it works, and says whether it had to be reloaded or restarted first. Neither sample depends on `mode` (an assistant always gets the passages) and neither is bound by the key's websites; the server's name is the collection's name in lower-case ASCII words (`mcpServerName`). Every value in the code is escaped for its language — the two MCP samples as single-line quoted values between the delimiters, so a collection name cannot end a line or read as an instruction — so a collection name cannot break out of a string, a comment or the page. Each question is answered on its own: the API keeps no conversation history.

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
        "targetStoreConfiguration": {
          "hnsw": {
            "space": "cosine"
          }
        },
        "requestedMode": "auto",
        "mode": "full",
        "fullReason": "embedding_changed",
        "reusedFileCount": 0,
        "reusedChunkCount": 0,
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
- Every job (here and in the list) carries how it builds (see `POST /v1/admin/collections/:collectionId/reindex`): `requestedMode` (`auto` or `full`, what was asked), `mode` (`incremental` or `full`; `null` until the build decides, right after it starts), `fullReason` (why a `full` job rebuilds everything; `null` for incremental jobs), and `reusedFileCount` / `reusedChunkCount` (files and chunks copied from the active index; `0` for full jobs, `null` until the source was read). They are set while the job runs, so a client can show "Reused N files / M chunks" before it ends. Events: `INDEX_MODE_SELECTED` (`details.mode`, `details.fullReason`, plus `details.ocrChanged` or `details.jsonMappingChanged` when only those file-specific settings changed) before the source is read; for incremental jobs `CHUNKING_COMPLETED` adds `details.reusedFileCount` and `details.reusedChunkCount`, step 5 reports copying with `CHUNKS_REUSED`, and `CHUNK_COPY_FALLBACK` says when copied chunks had to be embedded instead (they then do not count in `reusedChunkCount`).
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
  - `FILE_WARNING` (`level: "warning"`, `details: { file, code, message }`): the job continues, but `code` says what to check: `FILE_HAS_NO_TEXT` (no readable text, for example a scanned PDF while OCR is off; nothing of it is searchable), `FILE_NOT_UTF8` (a text file that is not valid UTF-8; some characters may be wrong), `FILE_ENCRYPTED_PARTS` (an e-book declares some of its chapters encrypted, so they are not in the index), `FILE_OCR_INCOMPLETE` (some scanned pages or an image could not be OCR'd), `FILE_OCR_LOW_CONFIDENCE` (the OCR text may contain mistakes) or `FILE_RECORDS_SKIPPED` (some JSON/JSON Lines records were not objects or had no text in the configured field; the valid records are still indexed).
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

- `jobIds` is the only accepted top-level field; it must be a non-empty list of non-blank ids (trimmed). Any other body, and every violation of this one, fails with `400 INVALID_REQUEST_BODY` (`details.issues` names the field) and deletes nothing.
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
| `EMBEDDING_SERVICE_IN_USE` | `409` | The embedding service is still used by collections (`details.collections`) |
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
| `RERANK_SERVICE_NOT_FOUND` | `404` | The rerank service does not exist for this tenant (also when a collection names an unknown `rerankServiceId`) |
| `RERANK_SERVICE_IN_USE` | `409` | The rerank service is still the reranker of collections (`details.collections`) |
| `CHAT_MODEL_MISSING` | `422` | `PUT /chat-settings`: the chat service does not offer the model (`details.availableModels`) |
| `ACCESS_KEY_NOT_FOUND` | `404` | The access key does not exist for this tenant (or, for snippets, not for this collection) |
| `COLLECTION_STORAGE_INCONSISTENT` | `503` | Document delete: the document's chunks could not be removed from the search index (the vector store unreachable); nothing was deleted, retry later |
| `INVALID_JOB_STATUS` | `400` | Job action was attempted in the wrong job state |
| `UNAVAILABLE_MODEL` | `503` | Any retrieval models route, when the server runs without retrieval model support |
| `UNAVAILABLE_MODEL` | `422` | Create or reindex preflight: no embedding model for `openai-compatible`, a built-in model outside the catalog, or a model the embedding service does not offer; see `details.availableModels` and `details.recommendedActions` |
| `EMBEDDING_PROVIDER_NOT_CONFIGURED` | `422` | Create: `openai-compatible` was chosen without a service and the tenant has no embedding service yet; create or reindex: the collection's embedding service was removed |
| `EMBEDDING_PROVIDER_UNREACHABLE` | `503` | Create or reindex preflight could not reach the embedding service or the API key was rejected; see `details.embeddingBaseUrl` |
| `ROUTE_NOT_FOUND` | `404` | Job lookup failed tenant scoping or the route is wrong |
| `RATE_LIMIT_EXCEEDED` | `429` | Reindex limit was hit, too many failed sign-ins or wrong current passwords (`Retry-After`), or a setup attempt within a second of a wrong setup code |
| `SETUP_DONE` | `409` | `POST /setup`: a user exists already |
| `SETUP_CODE_INVALID` | `403` | `POST /setup`: the setup code is wrong |
| `USER_EXISTS` | `409` | `POST /users`: the username is taken |
| `USER_NOT_FOUND` | `404` | `PATCH` / `DELETE /users/:username`: no such user |
| `LAST_ADMIN` | `409` | The last admin can be neither demoted nor removed |
| `PASSWORD_INVALID` | `403` | `PUT /account/password`: the current password is wrong |
| `EVALUATION_RUN_REFUSED` | `409` | Evaluation run start: the collection has no evaluation questions (`details.reason` `no_questions`), was never indexed (`never_indexed`) or has an unfinished run (`run_active`) |
| `EVALUATION_RUN_NOT_FOUND` | `404` | The evaluation run does not exist for this tenant's collection |
| `EVALUATION_RUN_ACTIVE` | `409` | A running evaluation cannot be deleted; cancel it first |
| `EVALUATION_RUN_NOT_ACTIVE` | `409` | Only a running evaluation run can be cancelled |
| `INTERNAL_ERROR` | `500` | Required backend dependency is missing or another internal failure occurred |

## Structured Validation Errors

- Zod-backed payload validation failures usually include `details.issues` (what an issue contains: [Structured Validation Errors](user_api_endpoints.md#structured-validation-errors)).
- Error responses may include `requestId`; log it and surface it in troubleshooting screens.

## Practical Frontend Rules

- Use validate endpoints before saving expensive changes.
- Use `impact.reindexRequired` to decide whether to offer an immediate reindex CTA.
- After a successful patch, trust the returned collection DTO rather than reconstructing state locally.
- Treat `nextCursor` as opaque.
- Never parse JSON from `204` responses.
