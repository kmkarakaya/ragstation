# HTTP Workflows

This file provides end-to-end request examples for the most important backend workflows.

Set these environment variables first:

```powershell
$BASE_URL = "http://localhost:3010"
$TENANT_ID = "default"
$USER_ID = "frontend-user"
$REQUEST_ID = [guid]::NewGuid().ToString()
$PUBLIC_HEADERS = @{ "x-tenant-id" = $TENANT_ID; "x-user-id" = $USER_ID; "x-request-id" = $REQUEST_ID }

# Send text to native programs (curl.exe) as UTF-8.
$OutputEncoding = [Text.UTF8Encoding]::new($false)

# Send a JSON body (built by the caller with a hashtable) as UTF-8 bytes. -SignedIn sends the session
# from "Log in" below ($ADMIN); -Token sends an action token ("Mint a signed action token").
function Send-Json {
  param($Method, $Url, $Data = $null, $Headers = @{}, [switch]$SignedIn, $Token = $null)
  $p = @{ Method = $Method; Uri = $Url; Headers = $Headers.Clone() }
  if ($SignedIn) { $p.WebSession = $ADMIN }
  if ($Token) { $p.Headers["x-admin-action-token"] = $Token }
  if ($null -ne $Data) {
    $p.ContentType = "application/json; charset=utf-8"
    $p.Body = [Text.Encoding]::UTF8.GetBytes(($Data | ConvertTo-Json -Depth 10 -Compress))
  }
  Invoke-RestMethod @p
}

# Mint a single-use action token for one method + path (the path without a query string).
function New-ActionToken($Method, $Path) {
  (Send-Json POST "$BASE_URL/v1/admin/auth/action-token" @{ method = $Method; path = $Path } -SignedIn).actionToken
}
```

The examples are written for Windows PowerShell 5.1 and PowerShell 7. JSON bodies are not passed to `curl.exe` inline, because PowerShell drops the double quotes inside native-program arguments (the server would get invalid JSON and answer `400`); they are built with `ConvertTo-Json` and sent with `Invoke-RestMethod`, or piped to `curl.exe` on stdin (`--data-binary "@-"`) where the status line and headers matter. Requests without a body use `curl.exe` or `Invoke-RestMethod` directly. Windows PowerShell 5.1 cannot upload files with `Invoke-RestMethod`, so only the upload uses `curl.exe` with the session cookie. Admin examples need the sign-in of section 2 first (it creates `$ADMIN`).

## 0. System Readiness Diagnostics

With *Public API needs an access key* on (the default), an anonymous `/ready` answers only `{ status, ready, message }`. The fields below need an admin session (or the setting turned off). The examples send the session.

### Summary readiness

```powershell
Invoke-RestMethod -WebSession $ADMIN "$BASE_URL/ready"
```

### Full readiness details

```powershell
Invoke-RestMethod -WebSession $ADMIN "$BASE_URL/ready?details=true"
```

### Strict readiness for deployment checks

```powershell
# A probe is anonymous: the overall state only, 503 when not ready.
curl.exe -i "$BASE_URL/ready?strict=true"
```

Use `/ready` for environment or deployment diagnostics. For collection-specific UI behavior, use `GET /v1/rag/collections/:collectionId/ready`. The fields, the retrieve-only state without a chat LLM and the readiness codes are in the [public API](./user_api_endpoints.md#get-ready).

## 1. Public RAG Flow

The examples send `x-tenant-id` (no access key). An app with a collection access key sends `-H "Authorization: Bearer $ACCESS_KEY"` instead; the key then decides the tenant and allows only its collection. A server with *Public API needs an access key* on (Settings > Apps & websites; the default) answers only requests with a key (or an admin session), so the `x-tenant-id` examples only work after an admin turned it off. Ready-to-use code for a collection: `GET /v1/admin/collections/:collectionId/snippets` (admin panel: **Use in your app**).

### List visible collections

```powershell
curl.exe -s `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/rag/collections"
```

### Load one public collection

```powershell
$COLLECTION_ID = "your-collection-id"

curl.exe -s `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/rag/collections/$COLLECTION_ID"
```

### Inspect one collection's readiness

```powershell
curl.exe -s `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/rag/collections/$COLLECTION_ID/ready"
```

A `200` response does not mean query is enabled: check `capabilities.query`, `capabilities.retrieve`, `blockers` and `warnings` (see [collection readiness](./user_api_endpoints.md#get-v1ragcollectionscollectionidready)). Without a chat LLM, `capabilities.query` is `false` and `warnings` contains `CHAT_NOT_CONFIGURED`; `capabilities.retrieve` is unaffected.

### Retrieve evidence only

```powershell
Send-Json POST "$BASE_URL/v1/rag/collections/$COLLECTION_ID/retrieve" `
  @{ question = "What rulings exist on this topic?"; k = 5 } `
  -Headers $PUBLIC_HEADERS
```

The response is described in the [public API](./user_api_endpoints.md#post-v1ragcollectionscollectionidretrieve).

To follow the request while it runs, ask for the stage stream (`-N` turns off curl's buffering):

```powershell
@{ question = "What rulings exist on this topic?" } | ConvertTo-Json -Compress | curl.exe -s -N `
  -X POST `
  -H "content-type: application/json" `
  -H "accept: text/event-stream" `
  -H "x-tenant-id: $TENANT_ID" `
  --data-binary "@-" `
  "$BASE_URL/v1/rag/collections/$COLLECTION_ID/retrieve"
```

```text
event: stage
data: {"stage":"queued","waitingFor":"indexing"}

event: stage
data: {"stage":"embedding"}

event: stage
data: {"stage":"searching"}

event: result
data: {"question":"What rulings exist on this topic?", ... ,"timings":{"queueMs":812,"embeddingMs":95,"searchMs":14,"totalMs":930}}
```

`waitingFor: "indexing"` means the embedding model was busy with an index job's batch. All events and the end of the stream: [Request stages and timings](./user_api_endpoints.md#request-stages-and-timings). `/query` streams the same way.

To see what the server is busy with (embedding queues, index jobs, slots in use):

```powershell
Invoke-RestMethod -WebSession $ADMIN "$BASE_URL/v1/admin/runtime"
```

Embedding failures (`EMBEDDING_PROVIDER_*`, `EMBEDDING_DIMENSION_MISMATCH`) are possible here and on `/query`; see the [public error codes](./user_api_endpoints.md#public-error-codes).

### Ask a grounded question

```powershell
Send-Json POST "$BASE_URL/v1/rag/collections/$COLLECTION_ID/query" `
  @{ question = "Does withholding tax apply in this case?" } `
  -Headers $PUBLIC_HEADERS
```

The response is described in the [public API](./user_api_endpoints.md#post-v1ragcollectionscollectionidquery).

This endpoint needs the optional chat LLM: the tenant's choice ([Choose the chat LLM for /query](#choose-the-chat-llm-for-query)); without one it returns `503 CHAT_NOT_CONFIGURED` (use `/retrieve` instead). The other chat failures (`CHAT_PROVIDER_UNREACHABLE`, `CHAT_PROVIDER_ERROR`) are in the [public error codes](./user_api_endpoints.md#public-error-codes).

## 2. Admin Auth Flow

Sign-in is always on ([how it works](./admin_auth.md)): `/v1/admin/**` routes require a session cookie, and protected mutations also require `x-admin-action-token`.

`/v1/admin/**` ignores caller-supplied tenant/user headers and derives both values from the session, so the admin examples send none. The sign-in (setup or login) keeps the session cookie in `$ADMIN`; every admin example sends it with `-WebSession $ADMIN` (through `Send-Json -SignedIn`).

### Create the first admin (new server)

While the server has no user it prints a one-time setup code to its log (`docker compose logs backend`). After the first admin, installing databases and models is `POST /v1/admin/installations`; see [admin_api_endpoints.md](./admin_api_endpoints.md).

```powershell
Invoke-RestMethod "$BASE_URL/v1/admin/setup"        # required : True

$json = @{
  setupCode = "<code from the log>"
  username  = "owner"
  password  = "a password of 12 or more characters"
} | ConvertTo-Json -Compress
Invoke-RestMethod -Method Post -Uri "$BASE_URL/v1/admin/setup" -SessionVariable ADMIN `
  -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($json))
```

`201` signs the new admin in (the cookie is kept in `$ADMIN`). Errors and later users: [admin_api_endpoints.md](./admin_api_endpoints.md#first-admin-and-users).

### Log in

```powershell
$json = @{ username = "owner"; password = "your-password" } | ConvertTo-Json -Compress
Invoke-RestMethod -Method Post -Uri "$BASE_URL/v1/admin/auth/login" -SessionVariable ADMIN `
  -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($json))
```

### Inspect current admin session

```powershell
Invoke-RestMethod -WebSession $ADMIN "$BASE_URL/v1/admin/auth/session"
```

### Mint a signed action token for one mutating route

```powershell
$ACTION_TOKEN = New-ActionToken POST "/v1/admin/collections/example/reindex"
```

The token is bound to that method and path and works once; send it as the `x-admin-action-token` header (`Send-Json ... -Token $ACTION_TOKEN`). The examples below mint one just before each mutating call.

### Log out

```powershell
Invoke-RestMethod -Method Post -WebSession $ADMIN "$BASE_URL/v1/admin/auth/logout"
```

### Read and change server settings

Everyone signed in reads the settings; admins change them (capability `manageSettings`, action token). Send only what changed; `null` goes back to the default.

```powershell
Invoke-RestMethod -WebSession $ADMIN "$BASE_URL/v1/admin/settings"

$ACTION_TOKEN = New-ActionToken PUT "/v1/admin/settings"
Send-Json PUT "$BASE_URL/v1/admin/settings" `
  @{ values = @{ rateLimitPerMinute = 120; publicBaseUrl = "https://rag.example.com" } } `
  -SignedIn -Token $ACTION_TOKEN
```

The change applies at once. Errors: [Server settings](./admin_api_endpoints.md#server-settings); every setting and its range: [configuration.md](./configuration.md#everything-else-the-admin-panel).

## 3. Admin Collection Creation Flow

### Inspect backend defaults for the create form

```powershell
Invoke-RestMethod -WebSession $ADMIN "$BASE_URL/v1/admin/config/defaults"
```

Use this response to show the backend defaults in the create form before the user saves anything (fields: [admin API](./admin_api_endpoints.md#get-v1adminconfigdefaults)).

### Inspect model discovery for the create form

```powershell
Invoke-RestMethod -WebSession $ADMIN "$BASE_URL/v1/admin/models"
```

Use this response to populate the embedding provider select and the embedding model autocomplete or datalist suggestions while still allowing free text input (shape: [admin API](./admin_api_endpoints.md#get-v1adminmodels)).

### Create a collection

```powershell
$ACTION_TOKEN = New-ActionToken POST "/v1/admin/collections"
Send-Json POST "$BASE_URL/v1/admin/collections" `
  @{ displayName = "Example Collection" } `
  -SignedIn -Token $ACTION_TOKEN
```

The collection gets its own folder, and you add its documents with the files endpoints (see "Upload documents to a collection" below). Fields, defaults and errors of create: [Create request](./admin_api_endpoints.md#create-request).

Omitted `embeddingProvider` / `embeddingModel` mean the built-in model. To use another provider, send for example `"embeddingProvider":"openai-compatible","embeddingServiceId":"<service-id>","embeddingModel":"bge-m3"` (the service id comes from `GET /v1/admin/embedding-services`).

### Validate before saving or reindexing

```powershell
# The service id comes from GET /v1/admin/embedding-services.
Send-Json POST "$BASE_URL/v1/admin/collections/$COLLECTION_ID/validate" `
  @{ chunkSize = 512; chunkOverlap = 64; embeddingProvider = "openai-compatible"; embeddingServiceId = "<service-id>"; embeddingModel = "bge-m3" } `
  -SignedIn
```

Validation needs the session but no action token.

`impact.immediateFields` take effect without reindex; `impact.reindexFields` need one ([Immediate vs Reindex-Bound Fields](./admin_api_endpoints.md#immediate-vs-reindex-bound-fields)).

### Save a patch

```powershell
$PATCH_PATH = "/v1/admin/collections/$COLLECTION_ID"
$ACTION_TOKEN = New-ActionToken PATCH $PATCH_PATH
Send-Json PATCH "$BASE_URL$PATCH_PATH" `
  @{ retrievalK = 8; retrievalDistanceThreshold = 0.35 } `
  -SignedIn -Token $ACTION_TOKEN
```

### Switch hybrid search on

Hybrid search also searches by keywords, which helps with exact terms such as product codes, article numbers and names. New collections have it on already; this step is for a collection created before hybrid search existed (or, with `$false`, to switch it off). It applies at once, with no re-index. `keywordWeight` `null` means 1.

```powershell
$PATCH_PATH = "/v1/admin/collections/$COLLECTION_ID"
$ACTION_TOKEN = New-ActionToken PATCH $PATCH_PATH
Send-Json PATCH "$BASE_URL$PATCH_PATH" `
  @{ hybridSearch = $true; keywordWeight = $null } `
  -SignedIn -Token $ACTION_TOKEN
```

A `retrieve` response of this collection then carries `keyword`, for example `{"applied":true,"matches":12,"weight":1}`. `applied: false` with a `reason` (`keyword_index_missing`: an index built before hybrid search needs one incremental re-index, no re-embedding) means the passages came from the vector search alone. All fields: [Hybrid search](./user_api_endpoints.md#hybrid-search) and [collection fields](./admin_api_endpoints.md#hybrid-search).

### Widen or switch off neighbouring passages

Neighbouring passages return each passage found together with the chunks around it, in the same file, merged into context passages (`context`); both `retrieve` and `query` use them, and `query` gives them to the chat model. New collections have them on already with 1 chunk on each side; this step widens the window or switches them off. It applies at once, with no re-index. `neighbourWindow` `null` means 1.

```powershell
$PATCH_PATH = "/v1/admin/collections/$COLLECTION_ID"
$ACTION_TOKEN = New-ActionToken PATCH $PATCH_PATH
Send-Json PATCH "$BASE_URL$PATCH_PATH" `
  @{ neighbourWindow = 2 } `
  -SignedIn -Token $ACTION_TOKEN
```

A `retrieve` or `query` response of this collection then carries `context` and `neighbours`, for example `{"applied":true,"window":2,"added":4}`. With `neighbourPassages = $false` (same PATCH shape) the answers no longer get them. All fields: [Neighbouring passages](./user_api_endpoints.md#neighbouring-passages) and [collection fields](./admin_api_endpoints.md#neighbouring-passages).

### Inspect physical collection lifecycle visibility

```powershell
Invoke-RestMethod -WebSession $ADMIN "$BASE_URL/v1/admin/collections/$COLLECTION_ID/physical-collections"
```

Use this response to inspect which physical collection is currently active, which older rebuilds are waiting for cleanup, and whether any target build failed before activation.

### Upload documents to a collection

Every collection has its own folder. Upload its documents as `multipart/form-data`, one `files` part per document (at most 20 per request). A file with an existing name replaces it.

```powershell
# curl.exe takes the session cookie from $ADMIN (no JSON body here, so no quoting problem).
$SESSION_COOKIE = $ADMIN.Cookies.GetCookies($BASE_URL)["rag_admin_session"].Value
$UPLOAD_PATH = "/v1/admin/collections/$COLLECTION_ID/files"
$ACTION_TOKEN = New-ActionToken POST $UPLOAD_PATH

curl.exe -s `
  -b "rag_admin_session=$SESSION_COOKIE" `
  -H "x-admin-action-token: $ACTION_TOKEN" `
  -F "files=@handbook.pdf" `
  -F "files=@notes.md" `
  "$BASE_URL$UPLOAD_PATH"
```

Success is `201 Created`; the response and the errors are in [Documents of a collection](./admin_api_endpoints.md#documents-of-a-collection). Then trigger a reindex (section 4); searches use the new documents once the job succeeds. (Deletes, below, need no reindex.)

### List documents

```powershell
Invoke-RestMethod -WebSession $ADMIN "$BASE_URL/v1/admin/collections/$COLLECTION_ID/files"
```

Works for every collection.

### Delete a document

```powershell
$FILE_NAME = [uri]::EscapeDataString("notes.md")
$DELETE_PATH = "/v1/admin/collections/$COLLECTION_ID/files/$FILE_NAME"
$ACTION_TOKEN = New-ActionToken DELETE $DELETE_PATH
Send-Json DELETE "$BASE_URL$DELETE_PATH" -SignedIn -Token $ACTION_TOKEN
```

Success is `204 No Content`; the document leaves search results at once, without a reindex. Errors: [admin API](./admin_api_endpoints.md#delete-v1admincollectionscollectionidfilesfilename).

### Add an embedding service and use it in a collection

Embedding services are connections to OpenAI-compatible embedding APIs (Ollama, OpenAI, LM Studio...); see [Embedding services](./admin_api_endpoints.md#embedding-services).

```powershell
$ACTION_TOKEN = New-ActionToken POST "/v1/admin/embedding-services"
Send-Json POST "$BASE_URL/v1/admin/embedding-services" `
  @{ name = "Ollama"; baseUrl = "http://host.docker.internal:11434/v1" } `
  -SignedIn -Token $ACTION_TOKEN
```

Notes:

- Check a service before using it: `POST /v1/admin/embedding-services/test` with `{"serviceId":"<service-id>"}` (or `{"baseUrl":"...","apiKey":"..."}` before saving) lists its models with a free `GET /models`; it needs no action token.
- Create a collection with `"embeddingProvider":"openai-compatible","embeddingServiceId":"<service-id>","embeddingModel":"bge-m3"`. Change a service's URL or key with `PATCH /v1/admin/embedding-services/<service-id>`; `DELETE` refuses a service that collections still use.

### Choose the chat LLM for /query

`/query` needs a chat LLM. Add a chat service, look at its models, then choose the service and model for the tenant ([Chat services and the chat choice](./admin_api_endpoints.md#chat-services-and-the-chat-choice)). Every call sends the session; the mutating ones (steps 1 and 3) also send a token minted for their method and path (`POST /v1/admin/chat-services`, `PUT /v1/admin/chat-settings`). Listing the models (step 2) and reading the choice (step 4) need no token.

```powershell
# 1. Add the chat service (an Ollama on the Docker host here; add "apiKey" for cloud APIs).
$ACTION_TOKEN = New-ActionToken POST "/v1/admin/chat-services"
$CHAT_SERVICE_ID = (Send-Json POST "$BASE_URL/v1/admin/chat-services" `
  @{ name = "Ollama chat"; baseUrl = "http://host.docker.internal:11434/v1" } `
  -SignedIn -Token $ACTION_TOKEN).service.id

# 2. List its models (a free GET /models; nothing is generated).
Send-Json POST "$BASE_URL/v1/admin/chat-services/test" @{ serviceId = $CHAT_SERVICE_ID } -SignedIn

# 3. Choose the service and a model for this tenant.
$ACTION_TOKEN = New-ActionToken PUT "/v1/admin/chat-settings"
Send-Json PUT "$BASE_URL/v1/admin/chat-settings" `
  @{ serviceId = $CHAT_SERVICE_ID; model = "gemma3:4b" } `
  -SignedIn -Token $ACTION_TOKEN

# 4. Check it: source "tenant", status.code "CHAT_MODEL_AVAILABLE".
Invoke-RestMethod -WebSession $ADMIN "$BASE_URL/v1/admin/chat-settings"
```

Notes:

- `PUT` refuses a model the service does not list (`422 CHAT_MODEL_MISSING`); `DELETE /v1/admin/chat-settings` turns answers off again (retrieve-only). Other rules and errors: the admin API section above.
- Public clients see the result without the admin API: an app with a collection access key reads `capabilities.query` from `GET /v1/rag/collections/<id>/ready` (`Authorization: Bearer $ACCESS_KEY`). What an anonymous `GET /ready` shows depends on the access-key setting ([public API](./user_api_endpoints.md#access-keys-websites-and-cors)).

## 4. Reindex Flow

### Trigger reindex

```powershell
$REINDEX_PATH = "/v1/admin/collections/$COLLECTION_ID/reindex"
$ACTION_TOKEN = New-ActionToken POST $REINDEX_PATH
Send-Json POST "$BASE_URL$REINDEX_PATH" -SignedIn -Token $ACTION_TOKEN
```

To rebuild everything instead of copying unchanged files from the active index, send a body (with a new token: a token works once):

```powershell
$ACTION_TOKEN = New-ActionToken POST $REINDEX_PATH
Send-Json POST "$BASE_URL$REINDEX_PATH" @{ mode = "full" } -SignedIn -Token $ACTION_TOKEN
```

Success is `202 Accepted` with a `job.id` and `job.requestedMode`. Without a body the mode is `auto` (incremental when possible); the job detail then shows `mode`, `fullReason` and `reusedFileCount` / `reusedChunkCount`. Modes, preflight errors and `409 COLLECTION_INDEX_ALREADY_RUNNING`: [reindex endpoint](./admin_api_endpoints.md#post-v1admincollectionscollectionidreindex). Rate-limit headers are present on success and on `429`.

With the `builtin` provider, the first job downloads the model once (about 346 MB) before embedding, so it takes longer than later jobs. With less than about 600 MB free in the model folder the job fails with "Not enough free disk space…" before downloading anything.

### Move a collection to another vector database

Two calls: save the wanted database, then re-index. `vectorStoreId` is the id of an installed database (`vectorStores` in `GET /v1/admin/server-info`).

```powershell
$PATCH_PATH = "/v1/admin/collections/$COLLECTION_ID"
$ACTION_TOKEN = New-ActionToken PATCH $PATCH_PATH
Send-Json PATCH "$BASE_URL$PATCH_PATH" @{ vectorStoreId = "qdrant" } -SignedIn -Token $ACTION_TOKEN

$REINDEX_PATH = "/v1/admin/collections/$COLLECTION_ID/reindex"
$ACTION_TOKEN = New-ActionToken POST $REINDEX_PATH
Send-Json POST "$BASE_URL$REINDEX_PATH" -SignedIn -Token $ACTION_TOKEN
```

- After the `PATCH` the collection has `vectorStoreId` (the wanted database) and `activeVectorStoreId` (where its index is), and `indexState.status` is `reindex_required` with `changedFields: ["vectorStoreId"]`. Searches keep using the index in the old database. A `PATCH` back to the old database takes the move back.
- The re-index builds the new index in the wanted database (the job's `targetVectorStoreId`). It copies the stored chunks and vectors of unchanged files from the old database (job `mode: "incremental"`, `reusedChunkCount`) and embeds only the files that changed. An index that cannot be copied (the embedding, chunking or metric changed too, or it was made by an older version) is rebuilt in full once; the job's `fullReason` says why.
- When the job succeeds, searches use the new index. The old index is deleted in its own database by the maintenance cycle once `retiredIndexRetentionMinutes` has passed (Settings > Housekeeping; 60 minutes by default, at least 5).

In the admin panel this is one step: choose the database in the collection's **Settings** tab and save. Field rules: [Immediate vs Reindex-Bound Fields](./admin_api_endpoints.md#immediate-vs-reindex-bound-fields).

### Poll job detail

```powershell
$JOB_ID = "your-job-id"

Invoke-RestMethod -WebSession $ADMIN "$BASE_URL/v1/admin/jobs/$JOB_ID"
```

### Poll job event timeline

```powershell
Invoke-RestMethod -WebSession $ADMIN "$BASE_URL/v1/admin/jobs/$JOB_ID/events"
```

Use this response for stage-aware progress UIs (fields: [job events](./admin_api_endpoints.md#get-v1adminjobsjobidevents)).

### Poll job list

```powershell
Invoke-RestMethod -WebSession $ADMIN "$BASE_URL/v1/admin/jobs?collectionId=$COLLECTION_ID&status=queued,running&limit=10"
```

`status` can be repeated or comma-separated; pass `nextCursor` back unchanged if you paginate.

### Re-check public readiness after indexing

```powershell
curl.exe -s `
  -H "x-tenant-id: $TENANT_ID" `
  -H "x-user-id: $USER_ID" `
  -H "x-request-id: $REQUEST_ID" `
  "$BASE_URL/v1/rag/collections/$COLLECTION_ID/ready"
```

## 5. Audit History Flow

### List newest-first history for one collection

```powershell
Invoke-RestMethod -WebSession $ADMIN "$BASE_URL/v1/admin/audit-log?collectionId=$COLLECTION_ID&limit=25"
```

### Filter audit history across multiple collections

```powershell
$COLLECTION_ID_2 = "another-collection-id"

Invoke-RestMethod -WebSession $ADMIN "$BASE_URL/v1/admin/audit-log?collectionId=$COLLECTION_ID&collectionId=$COLLECTION_ID_2&limit=25"
```

### Filter audit history across multiple operations

```powershell
Invoke-RestMethod -WebSession $ADMIN "$BASE_URL/v1/admin/audit-log?collectionId=$COLLECTION_ID&operation=query&operation=retrieve&limit=25"
```

`collectionId` and `operation` are repeatable query params for multi-select filters. Results are newest-first; pass `nextCursor` back unchanged if you paginate. Errors and the recorded operations: [audit log](./admin_api_endpoints.md#get-v1adminaudit-log).

## 6. Job Cancel And Delete Flow

These mutations require the session cookie **and** a freshly minted `x-admin-action-token` (bound to the exact method + path), exactly like the reindex flow. The snippets below mint the token just in time.

### Cancel a queued or running job

```powershell
$CANCEL_PATH = "/v1/admin/jobs/$JOB_ID/cancel"
$ACTION_TOKEN = New-ActionToken POST $CANCEL_PATH
Send-Json POST "$BASE_URL$CANCEL_PATH" -SignedIn -Token $ACTION_TOKEN
```

Expected result:

- `204 No Content` (no output from `Invoke-RestMethod`)

### Delete a terminal job

```powershell
$JOB_PATH = "/v1/admin/jobs/$JOB_ID"
$ACTION_TOKEN = New-ActionToken DELETE $JOB_PATH
Send-Json DELETE "$BASE_URL$JOB_PATH" -SignedIn -Token $ACTION_TOKEN
```

Expected result:

- `204 No Content` (no output from `Invoke-RestMethod`)

### Bulk-delete terminal jobs

```powershell
$ACTION_TOKEN = New-ActionToken POST "/v1/admin/jobs/bulk-delete"
Send-Json POST "$BASE_URL/v1/admin/jobs/bulk-delete" `
  @{ jobIds = @("job_001", "job_002") } `
  -SignedIn -Token $ACTION_TOKEN
```

## 7. Rate Limit Failure Example

An app calls the public API with a collection access key (`$ACCESS_KEY`, `rsk_...`). Without a key or an admin session the default setting answers `401` before the rate limiter. The body goes to `curl.exe` on stdin so the status line and headers stay visible:

```powershell
$ACCESS_KEY = "rsk_..."
@{ question = "limited?" } | ConvertTo-Json -Compress | curl.exe -i `
  -X POST `
  -H "content-type: application/json" `
  -H "Authorization: Bearer $ACCESS_KEY" `
  -H "x-request-id: $REQUEST_ID" `
  --data-binary "@-" `
  "$BASE_URL/v1/rag/collections/$COLLECTION_ID/query"
```

If rate-limited, expect:

- `429 RATE_LIMIT_EXCEEDED`
- `Retry-After`
- `X-RateLimit-Limit`
- `X-RateLimit-Remaining`
- `X-RateLimit-Reset`

## 8. Invalid Request Example

A signed-in session and a fresh action token are needed to get past authentication; without them the answer is `401` or `403`, not `400`. The body goes to `curl.exe` on stdin; the cookie is the one from "Upload documents to a collection".

```powershell
$SESSION_COOKIE = $ADMIN.Cookies.GetCookies($BASE_URL)["rag_admin_session"].Value
$PATCH_PATH = "/v1/admin/collections/$COLLECTION_ID"
$ACTION_TOKEN = New-ActionToken PATCH $PATCH_PATH

@{ unknownPatchKey = $true } | ConvertTo-Json -Compress | curl.exe -s `
  -X PATCH `
  -b "rag_admin_session=$SESSION_COOKIE" `
  -H "content-type: application/json" `
  -H "x-admin-action-token: $ACTION_TOKEN" `
  --data-binary "@-" `
  "$BASE_URL$PATCH_PATH"
```

Expect:

- `400 INVALID_REQUEST_BODY`
- often `details.issues`

## 9. Recommended Frontend Polling Strategy

- Poll `/v1/admin/jobs/:jobId` or `/v1/admin/jobs` every `2-5s` while reindex is queued or running.
- Poll `/v1/admin/jobs/:jobId/events` every `2-5s` when the current UI needs stage-level progress detail.
- Poll `/v1/rag/collections/:collectionId/ready` every `2-5s` while the selected collection has an active job.
- Refresh `/v1/admin/collections/:collectionId/physical-collections` and `/v1/admin/audit-log` when the current admin view depends on lifecycle or persisted history.
- Stop polling once the job is terminal or readiness no longer reports an active queued/running job.
- On `429`, wait for `Retry-After` before polling again.
