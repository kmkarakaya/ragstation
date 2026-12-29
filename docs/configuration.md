# Configuration

One server serves one organisation: the admin is the server's owner. Settings live in two places, with one rule: **`.env` is the machine; the admin panel is everything else.**

1. **`.env`** (or the process environment): the machine the server runs on (port, vector database and its address, folders, CPU threads). Set once at install, read at start; a change needs a restart. Every variable is optional.
2. **The admin panel** (**Settings**, **Users**, **Embedding services**, **Chat services**, a collection's **Access keys**): everything else. It is stored in the registry (`data/registry.sqlite`) and applies at once, without a restart.

There is no config file. Every setting has a default, so a fresh server runs without any setup; the first start only asks you to create the first admin (see [admin_auth.md](./admin_auth.md)).

## The machine: `.env`

| Variable | Default | Meaning |
| -------- | ------- | ------- |
| `RAG_PORT` | `3010` | HTTP port of the backend |
| `RAG_REGISTRY_PATH` | `data/registry.sqlite` | SQLite registry: collections, jobs, users, settings, logs |
| `RAG_VECTOR_STORE` | `chroma` | The vector database of this server: `chroma`, `pgvector`, `qdrant`, `weaviate` or `opensearch`. One per server; see [The vector database](#the-vector-database) |
| `RAG_VECTOR_STORE_PREVIOUS` | empty | Only while switching databases: the one switched from (`chroma`, `pgvector`, `qdrant`, `weaviate` or `opensearch`, not the same as `RAG_VECTOR_STORE`; its address stays set). Collections not yet re-indexed are searched there; see [Switching a server to another database](#switching-a-server-to-another-database) |
| `RAG_CHROMA_URL` | `http://localhost:8000` | Chroma address (`http://chroma:8000` in Docker, set by `docker-compose.yml`) |
| `RAG_PGVECTOR_URL` | empty | With `RAG_VECTOR_STORE=pgvector` or `RAG_VECTOR_STORE_PREVIOUS=pgvector` (and required then): the PostgreSQL connection string, such as `postgres://user:password@localhost:5432/ragstation`. Ignored otherwise |
| `RAG_QDRANT_URL` | empty | With `RAG_VECTOR_STORE=qdrant` or `RAG_VECTOR_STORE_PREVIOUS=qdrant` (and required then): the address of Qdrant's REST API, such as `http://localhost:6333`. Ignored otherwise |
| `RAG_WEAVIATE_URL` | empty | With `RAG_VECTOR_STORE=weaviate` or `RAG_VECTOR_STORE_PREVIOUS=weaviate` (and required then): the address of Weaviate's REST API, such as `http://localhost:8080`. Ignored otherwise |
| `RAG_WEAVIATE_GRPC_URL` | the host of `RAG_WEAVIATE_URL`, port `50051` | With `RAG_VECTOR_STORE=weaviate` or `RAG_VECTOR_STORE_PREVIOUS=weaviate`: the address of Weaviate's gRPC API, such as `http://localhost:50051` (`https://` for TLS). Ignored otherwise |
| `RAG_OPENSEARCH_URL` | empty | With `RAG_VECTOR_STORE=opensearch` or `RAG_VECTOR_STORE_PREVIOUS=opensearch` (and required then): the address of OpenSearch's API, such as `http://localhost:9200` (`https://` for TLS; basic-auth credentials may be carried in the URL). Ignored otherwise |
| `RAG_EMBEDDING_CACHE_DIR` | `models` | Where the built-in embedding model is downloaded; the reranker model, the [retrieval models](./admin_api_endpoints.md#retrieval-models) added in the panel and OCR language data (`models/ocr`) are stored here too |
| `RAG_EMBEDDING_BUILTIN_THREADS` | `0` | CPU threads of the built-in model; `0` = automatic |
| `RAG_SAMPLE_COLLECTION` | `true` | `false` skips the "Sample documents" collection on the very first start |
| `RAG_SOURCE_FOLDERS_DIR` | empty | Root of the server folders a collection can read instead of uploads (folder sources). Empty = the feature is off. Only admins choose a subfolder, and only inside this root; it is read, never written |
| `RAG_TRUST_PROXY` | empty | Behind a reverse proxy: which proxies' `X-Forwarded-For` names the client. Empty = off (the address is the one that connects). A number = that many proxies in front (`1`); otherwise a comma-separated list of `loopback`, `linklocal`, `uniquelocal`, addresses or CIDR ranges. `true` and `/0` ranges are refused, and a wrong value stops the server. See [Behind a reverse proxy](#behind-a-reverse-proxy) |

Docker-only variables, read by `docker-compose.yml`: `BACKEND_HOST_PORT` (default `3010`), `CHROMA_HOST_PORT` (default `8000`), `RAG_SOURCE_FOLDERS_HOST_DIR` (default `./source-folders`, the host folder mounted as the root of the server folders), for the optional `pgvector` service `PGVECTOR_PASSWORD` (no default: the service refuses to start without one) and `PGVECTOR_HOST_PORT` (default `5432`, on the loopback only), for the optional `qdrant` service `QDRANT_HOST_PORT` (default `6333`, on the loopback only), for the optional `weaviate` service `WEAVIATE_HOST_PORT` and `WEAVIATE_GRPC_HOST_PORT` (default `8080` and `50051`, on the loopback only), and for the optional `opensearch` service `OPENSEARCH_HOST_PORT` (default `9200`, on the loopback only).

An empty variable counts as unset. A relative path is resolved from the folder the server starts in (the project root for the npm scripts).

Where `.env` is read:

- **Docker**: the `.env` next to `docker-compose.yml`. the install steps download it as `.env` (the release asset `env.example`, a copy of [.env.example](../.env.example), which lists the variables; in a clone, copy that file). Fill in what you need and run `docker compose up -d` again. Only `RAG_EMBEDDING_BUILTIN_THREADS`, `RAG_SAMPLE_COLLECTION`, `RAG_VECTOR_STORE`, `RAG_VECTOR_STORE_PREVIOUS`, `RAG_PGVECTOR_URL`, `RAG_QDRANT_URL`, `RAG_WEAVIATE_URL`, `RAG_WEAVIATE_GRPC_URL`, `RAG_OPENSEARCH_URL`, `RAG_TRUST_PROXY` and the host ports reach the server this way; `docker-compose.yml` sets `RAG_CHROMA_URL` and `RAG_SOURCE_FOLDERS_DIR` itself, and `RAG_PORT`, `RAG_REGISTRY_PATH`, `RAG_EMBEDDING_CACHE_DIR` and `RAG_SOURCE_FOLDERS_DIR` in `.env` are ignored under Docker. Inside a container, `localhost` is the container itself: use `host.docker.internal` for services running on your computer.
- **Without Docker**: `npm run dev`, `npm start`, `npm run index` and `npm run admin:reset-password` read a `.env` in the project folder (`--env-file-if-exists=.env`, Node 22.9 or newer). Without a `.env` file the defaults are used.

`RAG_EMBEDDING_BUILTIN_THREADS` sets how many CPU threads the built-in model uses for one inference call (onnxruntime intra-op threads). `0` means automatic (values up to 256 are accepted, a higher one stops the server): half of the available CPUs, at least 1 and at most 8 (6 on a 12-thread machine). In a container the CPU limit counts (cgroup v2 `cpu.max` or cgroup v1 `cpu.cfs_quota_us`/`cpu.cfs_period_us`, so `--cpus 2` gives 1 thread); without a limit, or on Windows and macOS, it is the machine's CPU count. Without a limit onnxruntime uses every core, which competes with the HTTP thread, the document parsing worker and Chroma. A number above 0 is used as given; it is read when the model starts, so a change needs a restart. The effective value is shown as `threads` in `GET /v1/admin/runtime` and as `builtinThreads` in `GET /v1/admin/server-info`. It has no effect on external (`openai-compatible`) embedding services.

### The vector database

A server keeps its vectors in one database, chosen in `.env` with `RAG_VECTOR_STORE`, because it is part of the machine (like the port), not a panel setting:

- **`chroma`** (the default): Chroma at `RAG_CHROMA_URL`. `docker compose up -d` starts it; nothing to set.
- **`pgvector`**: PostgreSQL with the [pgvector](https://github.com/pgvector/pgvector) extension, at the connection string `RAG_PGVECTOR_URL`. Your own PostgreSQL (version 13 or newer, pgvector 0.5 or newer), or the optional `pgvector` service of `docker-compose.yml`: set `PGVECTOR_PASSWORD` in `.env` before its first start (the service has no default password and refuses to start without one), run `docker compose --profile pgvector up -d`, and set `RAG_PGVECTOR_URL=postgres://ragstation:<PGVECTOR_PASSWORD>@pgvector:5432/ragstation`. The user needs the right to create tables in its schema, and the extension must be installed (`CREATE EXTENSION vector`; the server runs it on the first collection when the user may). Each physical collection is one table, in the first schema of the connection's `search_path` (another schema: add `?options=-c%20search_path%3Dmyschema` to the URL). The connection string carries a password: keep `.env` private. `GET /ready` shows the address without the user, the password and the query.
- **`qdrant`**: [Qdrant](https://qdrant.tech) at `RAG_QDRANT_URL`, the address of its REST API (`http://host:6333`; a path is kept, for a proxy). Your own Qdrant (1.10 or newer), or the optional `qdrant` service of `docker-compose.yml`: run `docker compose --profile qdrant up -d` and set `RAG_QDRANT_URL=http://qdrant:6333` (with `npm run dev` on this computer, where that service is published on the loopback, it is `http://localhost:6333`). From inside the container your Qdrant is not `localhost` but `host.docker.internal`. Each physical collection is one Qdrant collection. A Qdrant that requires an API key is not supported yet.
- **`weaviate`**: [Weaviate](https://weaviate.io) at `RAG_WEAVIATE_URL`, the address of its REST API (`http://host:8080`; a path is kept, for a proxy), and its gRPC API at `RAG_WEAVIATE_GRPC_URL` (default: the same host, port 50051), which the client uses for writes and searches. Your own Weaviate (CI tests 1.41; no vectorizer module needed: RAGStation sends its own vectors), or the optional `weaviate` service of `docker-compose.yml`: run `docker compose --profile weaviate up -d` and set `RAG_WEAVIATE_URL=http://weaviate:8080` (with `npm run dev` on this computer, where that service is published on the loopback, it is `http://localhost:8080`). From inside the container your Weaviate is not `localhost` but `host.docker.internal`. Each physical collection is one Weaviate collection (named `Rs_<name>_<hash>`, since Weaviate names start with a capital letter); its auto-schema must stay on (the default), because metadata keys become properties. A Weaviate that requires an API key is not supported yet.
- **`opensearch`**: [OpenSearch](https://opensearch.org) at `RAG_OPENSEARCH_URL` (`http://host:9200` or `https://host:9200`; a path is kept, for a proxy). Your own OpenSearch (CI tests 3.10), or the optional `opensearch` service of `docker-compose.yml`: run `docker compose --profile opensearch up -d` and set `RAG_OPENSEARCH_URL=http://opensearch:9200` (with `npm run dev` on this computer, where that service is published on the loopback, it is `http://localhost:9200`). From inside the container your OpenSearch is not `localhost` but `host.docker.internal`. Each physical collection is one OpenSearch index. The compose service is a single node with the security plugin disabled, for local development and trusted private networks: its API port is published on the loopback only, it needs no user or password, and its heap is bounded at 1 GiB (total memory use is higher). A one-shot `opensearch-init` service first gives the bind-mounted data folder to OpenSearch's uid/gid 1000; Linux Docker otherwise creates a missing host folder root-owned, which the database cannot write. A secured OpenSearch of your own can use basic-auth credentials in the URL (`https://user:password@host:9200`); TLS certificate checking is Node's normal one, with no insecure mode (a private CA can be trusted through `NODE_EXTRA_CA_CERTS`). The URL carries a password then: keep `.env` private. `GET /ready` shows the address without the user, the password and the query.

The search, its scores, the distance threshold, hybrid search, MMR diversity, neighbouring passages and re-indexing behave the same on all of them: every database's distances are converted to one scale ([architecture.md](./architecture.md#vector-store-adapter)).

#### Updating a database image

`docker compose pull` and then `docker compose --profile <database> up -d <database>` move a server to the version `docker-compose.yml` names. The data folder is kept: nothing is deleted and no collection is marked for a re-index. What the data of a folder written by the previous version does under the new one was checked for each database — the folder written by the old image, opened by the new one, and the database's integration test run against it:

- **Qdrant and Weaviate: nothing to do.** The collections, their chunks and their vectors come back as they were, and the database's integration test passes.
- **PostgreSQL with pgvector: two statements to run once**, when the server keeps its vectors in pgvector **and** already has a `pgvector_data/` folder. The data comes back and the searches work without them, but the image moved from PostgreSQL 17 on Debian 12 to PostgreSQL 17 on Debian 13, and the two things that follow from that are the operator's, not the server's:

  ```sh
  docker compose --profile pgvector exec pgvector psql -U ragstation -d ragstation \
    -c "ALTER EXTENSION vector UPDATE;" \
    -c "REINDEX DATABASE ragstation;" \
    -c "ALTER DATABASE ragstation REFRESH COLLATION VERSION;"
  ```

  - `ALTER EXTENSION vector UPDATE;` brings the `vector` extension of an existing database up to the version the image carries (from 0.8.1 to 1.0.0). RAGStation runs `CREATE EXTENSION IF NOT EXISTS vector` and nothing else, which does nothing when the extension is already there, so the server never updates it. `SELECT extversion FROM pg_extension WHERE extname = 'vector';` shows the version.
  - The collation statements answer the warning PostgreSQL writes on **every connection** to a database whose folder was made under another C library ("the database was created using collation version 2.36, but the operating system provides version 2.41") and rebuild the indexes whose ordering depends on that version. RAGStation's own text indexes — the ones on a chunk's `sourcePath` and `chunkIndex`, which is what a search within given documents reads — are among them. This is the risk PostgreSQL itself names for a database left as it is, not something seen here: with the three chunks of a test index the searches came back right before the statements were run. A database RAGStation does not own: the same three statements, with its own user and database name.

A fresh `pgvector_data/` folder needs none of this: the extension is installed at the image's version and the folder is made under the image's own C library.

#### Switching a server to another database

A server writes to one database. To move it to another one (from a trial on Chroma to the company's PostgreSQL, say) without taking the collections offline, keep the old database running and readable for the time of the switch:

1. Set `RAG_VECTOR_STORE` to the new database with its address, and `RAG_VECTOR_STORE_PREVIOUS` to the old one, whose address stays as it was (for example `RAG_VECTOR_STORE=pgvector`, `RAG_PGVECTOR_URL=...`, `RAG_VECTOR_STORE_PREVIOUS=chroma`, `RAG_CHROMA_URL` unchanged). Restart.
2. Every collection shows `indexState.status: reindex_required` with `changedFields: ["vectorStore"]` and `readsPreviousVectorStore: true`, and **keeps answering searches from its index in the old database**. The switch itself writes nothing there.
3. Re-index the collections, one by one or all at once (they wait in the usual queue, `maxConcurrentIndexJobs`). Each re-index builds in the new database as an ordinary blue/green build and is **incremental**: the unchanged files' texts and vectors are copied from the old database instead of being embedded again, so a switch costs about a copy, not a full embedding run; a changed setting that shapes chunks or vectors (embedding, chunking, metric) still rebuilds everything. When the build succeeds the collection is swapped to it at once; if it fails, the collection keeps answering from the old database. The old index is dropped from the old database after the retention of retired indexes (`retiredIndexRetentionMinutes`).
4. `GET /ready` checks the old database too (`dependencies.previousVectorStore`, its address without a password) and counts the collections still in it (`collectionsRemaining`; the Health view shows both). An old database that does not answer is a warning (`PREVIOUS_VECTOR_STORE_UNREACHABLE`), not a blocker: only the collections not yet moved cannot be searched. At 0 the check says so (`PREVIOUS_VECTOR_STORE_UNUSED`): remove `RAG_VECTOR_STORE_PREVIOUS` and restart.

Two writes still reach the old database during a switch: deleting a document from a collection not yet moved removes its chunks there (as it would in its own database, so the deleted file stops being found), and a retired old index is dropped there. A new collection is always built in the new database.

**The old database can be stopped at any time.** Collections not yet moved answer their searches with 503 `MODEL_BACKPRESSURE`, `GET /ready` keeps its `PREVIOUS_VECTOR_STORE_UNREACHABLE` warning, a re-index finds nothing to copy and rebuilds everything (`fullReason: active_index_unreadable`), and a retired index the cleanup cannot drop is retried later. Deleting a document from a collection still in it answers 503 `COLLECTION_STORAGE_INCONSISTENT` and keeps the file. Only the search and the document deletes of a collection still in it are lost, and the collection is not damaged: re-index it once the old database is back, or accept the rebuild.

**Without `RAG_VECTOR_STORE_PREVIOUS`**, changing `RAG_VECTOR_STORE` alone works as before: every collection shows `reindex_required`, searches answer 503 until it is re-indexed (the old database is not read), and the re-index is a full rebuild in the new database (`fullReason: vector_store_changed`); the documents stay in the collection's folder. The indexes left in the old database are not deleted; drop them there when you no longer need them.

### Behind a reverse proxy

Behind a proxy (nginx, Caddy, Cloudflare, HTTPS with a domain) every request comes from the proxy's address. Set `RAG_TRUST_PROXY` so the server reads the real client address from `X-Forwarded-For`; it is used for the audit log's `clientIp` and for the [sign-in lockout](./admin_auth.md#sign-in-throttling). Without it, the audit log shows the proxy's address, and the lockout counts every user as the same client. Set it only when a proxy really is in front: otherwise a client could claim any address. Name the proxies as exactly as you can (their number, or their addresses); `true` and ranges that match everything (`/0`) are refused. `docker-compose.yml` passes it on from `.env`.

### Server folders (folder sources)

A collection normally reads the documents uploaded to its own folder. With `RAG_SOURCE_FOLDERS_DIR` set, an admin can instead point a collection at a subfolder of that root; the server only reads it, and a change in the folder is picked up by the folder check (*Folder check interval* below) or by a re-index. Without Docker, set the variable to an existing folder (a relative path starts at the project root). With Docker, `docker-compose.yml` mounts `${RAG_SOURCE_FOLDERS_HOST_DIR:-./source-folders}` into the container as `/app/source-folders`, **read-only**, and sets `RAG_SOURCE_FOLDERS_DIR` to it: put the folders in `./source-folders` next to `docker-compose.yml`, or set `RAG_SOURCE_FOLDERS_HOST_DIR` in `.env` to an existing folder on the host (`C:/Users/<you>/Documents` on Windows, with forward slashes; `/Users/<you>/Documents` on macOS; `/home/<you>/Documents` on Linux), then run `docker compose up -d` again. The panel cannot choose a folder on your computer itself: a browser cannot give a server a folder path, and Docker mounts folders only at start. This is also the safety line: whoever runs the server decides what may be read, and an admin account (or a stolen session) can never reach anything outside that root. Folders created inside the root later appear in the picker at once, without a restart. There is one root: share a folder such as Documents, not a whole user folder (`C:/Users/<you>`, `/home/<you>`), whose application data (`AppData`, browser profiles, saved sign-ins) would then be listed too; hidden folders starting with a dot are left out, but Windows' hidden folders are not hidden inside the container. In a synced folder (OneDrive, iCloud, Dropbox), files that are only online cannot be read; keep them on the device. The API (`sourceFolder`, `GET /v1/admin/source-folders`) is in [admin_api_endpoints.md](./admin_api_endpoints.md); why it is built this way: [architecture.md](./architecture.md#55-indexing-layer).

## Everything else: the admin panel

**Settings** shows every setting by group with its description, unit, limits, default and who changed it last. Everyone who is signed in can read them; admins change them. Save only what changed, or reset one setting to its default. The values are checked as a whole (for example the chunk overlap must stay smaller than the chunk size) and apply at once; waiting index jobs start when you raise the limit of jobs at once. Changes are written to the audit log (`settings_update`, naming the changed settings).

API: `GET /v1/admin/settings` and `PUT /v1/admin/settings`, see [admin_api_endpoints.md](./admin_api_endpoints.md#server-settings).

| Group | Setting (key) | Default | Range / meaning |
| ----- | ------------- | ------- | --------------- |
| Apps & websites | Public address (`publicBaseUrl`) | empty | The address apps and websites reach the server at, e.g. `https://rag.example.com` behind a proxy; http or https, no query. Written into the code samples (`GET /v1/admin/collections/:id/snippets`) and used to recognise the server's own pages (CORS). Empty: the `Host` of each request, which behind a proxy or a domain may be the wrong address |
| Apps & websites | Public API needs an access key (`requireAccessKey`) | **on** | On: every `/v1/rag` request needs a collection access key or an admin session. Off: anyone who can reach the server reads every collection of any tenant with just an `x-tenant-id` header; fine on your own computer or a closed network, not on the internet. The [MCP server](./user_api_endpoints.md#mcp-server-post-v1ragmcp) needs a key either way. While it is off, the access key list and the code samples warn with `ACCESS_KEY_NOT_REQUIRED`. How keys and CORS work: [Access keys](./user_api_endpoints.md#access-keys-websites-and-cors) |
| Apps & websites | Files per search (`maxSearchFiles`) | 20 | 1 to 200. The most documents one search may read through its `files` option ([retrieve within given documents](./user_api_endpoints.md#retrieve-within-given-documents)); a folder named with a trailing slash counts every document under it, and a request over the limit is refused with 400 |
| Load | Longest wait in a queue (`queueTimeoutMs`) | 30000 ms | 1000 to 600000. A search or an answer waits at most this long for its embedding model or chat service, then 503 `MODEL_BACKPRESSURE` with `Retry-After` ([details](./concurrency.md#what-you-can-rely-on)) |
| Load | Index jobs at once (`maxConcurrentIndexJobs`) | 2 | 1 to 32. More jobs wait (`queued`) |
| Load | Requests per minute (`rateLimitPerMinute`) | 60 | 0 to 100000; 0 turns the limit off. Per user, collection and operation; an access key has its own limit |
| Load | Step timeout (`stepTimeoutMs`) | 180000 ms | 1000 to 3600000. Each step of a search or an answer (embedding, search, generation) |
| Uploads | Largest file (`maxUploadFileSizeMb`) | 50 MB | 1 to 1024. Larger uploads: 413 `FILE_TOO_LARGE` |
| New collections | Chunk size (`chunkSize`) | 500 characters | 50 to 20000 |
| New collections | Chunk overlap (`chunkOverlap`) | 200 characters | 0 to 19999, smaller than the chunk size |
| New collections | Passages per search (`retrievalK`) | 5 | 1 to 50 |
| New collections | Distance threshold (`retrievalDistanceThreshold`) | 1.2 | 0 to 10; passages farther than this are left out |
| New collections | Hybrid search (`hybridSearch`) | **on** | On: a new collection that names no `hybridSearch` also searches by keywords and merges the result with the vector search ([how](./user_api_endpoints.md#hybrid-search)). Applies at once, never needs a re-index |
| New collections | Neighbouring passages (`neighbourPassages`) | **on** | On: a new collection that names no `neighbourPassages` also returns each passage found with the chunks just before and after it, in the same file, for search (Retrieve) and answers (Query; the chat model gets them) (found passages and their order do not change) ([how](./user_api_endpoints.md#neighbouring-passages)). Applies at once, never needs a re-index |
| New collections | Distance metric (`distanceMetric`) | `l2` | `l2`, `cosine` or `ip`; fixed for a collection's index |
| Answers | Temperature (`temperature`) | empty | 0 to 2; empty = the model's default |
| Answers | Longest answer (`maxTokens`) | empty | 1 to 1000000; empty = the model's default |
| Answers | Most passage tokens sent (`maxContextTokens`) | empty | 100 to 10000000; empty = all retrieved passages; the system prompt counts against it, so a long prompt leaves room for fewer passages |
| Housekeeping | Keep replaced indexes (`retiredIndexRetentionMinutes`) | 60 minutes | 5 to 10080. After a re-index the old index is kept this long, then deleted |
| Housekeeping | Keep log entries (`logRetentionDays`) | empty | 1 to 3650; older operational and audit log entries are deleted daily. Empty = keep all |
| Housekeeping | Folder check interval (`folderScanIntervalMinutes`) | 5 minutes | 0 to 1440; 0 = never (re-index by hand). How often collections that read a server folder are checked for changed files and re-indexed ([how](./operations.md#index-lifecycle-and-cleanup)); has no effect while `RAG_SOURCE_FOLDERS_DIR` is not set |
| Housekeeping | Check for new versions (`checkForUpdates`) | **on** | Admins see in the panel when a newer RAGStation release is available. The admin's browser asks GitHub's public releases API (once per page load); the server sends nothing. Off: the panel does not ask |
| Audit log | Keep questions (`auditQuestionText`) | **off** | On: the audit log keeps the question of each query and retrieve (apps, websites and the panel's Try it tab), the first 500 characters. Questions can contain personal data (GDPR / KVKK). Answers are never kept |
| Audit log | Keep users' addresses and browsers (`auditClientDetails`) | **off** | On: the audit log keeps the IP address and the user agent (first 200 characters) of each request from apps and websites. Personal data. Refused requests, sign-ins and admin actions always keep the address (see [Behind a reverse proxy](#behind-a-reverse-proxy)) |

The "New collections" values are only what a new collection starts with; each collection keeps its own (change it in the collection's settings). The "Answers" values apply to every chat service. A stored value that is no longer valid (for example after an upgrade changed a range) is ignored with a log line and its default is used.

Other things managed in the panel, each with its own API:

- **Users** and the sign-in: [admin_auth.md](./admin_auth.md).
- **Embedding services** and **Chat services**: the connections to an embedding or chat API (Ollama, OpenAI, ...), with their API keys. Added at runtime, stored per tenant, no restart. The built-in model needs no service. Which service and model answer `/query` is chosen under **Chat services**.
- **Access keys**: the collection's access keys, and the code samples that carry one (**Code samples**).
- **MCP**: the same collection's setup for an AI assistant over the [MCP server](./user_api_endpoints.md#mcp-server-post-v1ragmcp) — the one access key the tab works with, the connection details, the setup prompt and a test of the server. What a key did over MCP is in the **Audit log** view.

API keys of services are stored in the registry, never returned by the API and redacted from errors.

## Concurrency settings: who sets what

RAGStation serves many collections, users and jobs from one process (how: [concurrency.md](./concurrency.md)). Its concurrency settings are of three kinds:

- **Machine**: `RAG_EMBEDDING_BUILTIN_THREADS` (`.env`, restart). `GET /v1/admin/server-info` returns it as `builtinThreads`.
- **Server-wide, in Settings**: Longest wait in a queue, Index jobs at once, Requests per minute and Step timeout. They apply to every tenant and at once. Admins change them under **Settings** > **Load**.
- **Per service** (`maxParallelRequests`, 1 to 64, default 1): how many requests an external embedding or chat service really handles at once. The admin who adds the service sets it in the panel (**Embedding services**, **Chat services**) or with `POST` / `PATCH /v1/admin/embedding-services` and `/v1/admin/chat-services`; a change applies to the next request, without a restart. RAGStation cannot check the value: with 1 (the default), extra requests wait in RAGStation's queue, where the wait is visible and bounded by the queue wait setting; a value higher than the service really handles moves the wait into the service, where RAGStation cannot see it. For an embedding service it is the number of indexing calls at once, also within a single index job; for a chat service, the number of answers generated at once. Set a chat service's value to what its LLM server really handles (see [Query and the LLM](./concurrency.md#query-and-the-llm)). The built-in model has no such setting: it runs one call at a time with the configured CPU threads.

## Embedding and chat services

No embedding or chat service comes from `.env` any more. Add them in the admin panel (**Embedding services**, **Chat services**) or with `/v1/admin/embedding-services` and `/v1/admin/chat-services`. Which service a new collection gets, the read-only `builtin` entry and how `/query` picks its chat service (`/v1/admin/chat-settings`) are in [Embedding services](./admin_api_endpoints.md#embedding-services) and [Chat services and the chat choice](./admin_api_endpoints.md#chat-services-and-the-chat-choice). In short: a collection that names no embedding uses the built-in model, and `/query` answers only after an admin has chosen a chat service and a model (otherwise 503 `CHAT_NOT_CONFIGURED`; `/retrieve` always works).

See the README, Level 4 and Level 5.

Access keys for apps and websites are created per collection (admin panel: **Access keys**); see [Access keys](./user_api_endpoints.md#access-keys-websites-and-cors).

## Settings that moved or were removed

If a removed variable is still set (non-empty) or `config/rag.config.yaml` still exists, the server and `npm run index` stop at start with a list naming where each setting went. Remove the variable or the file, set the value in the panel where it applies, and start again. With Docker also remove the `./config` mount from `docker-compose.yml` if you added it. Note that the current `docker-compose.yml` passes only the machine variables into the container, so an old variable left in `.env` is not seen (and not reported) there: take the old values from `.env` and set them in the panel.

| Removed | Now |
| ------- | --- |
| `config/rag.config.yaml`, `RAG_CONFIG_PATH` | Nothing: there is no config file; settings are in the admin panel (Settings) |
| `RAG_PUBLIC_BASE_URL` | Settings > Apps & websites > Public address |
| `RAG_REQUIRE_ACCESS_KEY` | Settings > Apps & websites > Public API needs an access key (on by default) |
| `RAG_QUEUE_TIMEOUT_MS`, `RAG_MAX_CONCURRENT_INDEX_JOBS`, `RAG_RATE_LIMIT_PER_MINUTE` | Settings > Load |
| `RAG_EMBEDDING_PROVIDER`, `RAG_EMBEDDING_MODEL` | Nothing: new collections use the built-in model unless they name an embedding service |
| `RAG_EMBEDDING_BASE_URL`, `RAG_EMBEDDING_API_KEY` | Embedding services |
| `RAG_EMBEDDING_MAX_PARALLEL_REQUESTS` | Embedding services (each service's limit) |
| `RAG_CHAT_BASE_URL`, `RAG_CHAT_API_KEY` | Chat services |
| `RAG_CHAT_MODEL` | Chat services (choose a service and a model) |
| `RAG_CHAT_MAX_PARALLEL_REQUESTS` | Chat services (each service's limit) |
| `RAG_ADMIN_SESSION_SECRET` | Nothing: the session secret is made at every start (a restart signs everyone out) |

The `.local/*.secret` files (chat and embedding API keys, session secret) are not read any more. The settings of the old YAML (`adminAuth`, `readiness`, `chat.*`, `collectionDefaults`, `cleanup`, and so on) are gone; the ones that remain are in the Settings table above. `npm run onboard` and `npm run admin:hash-password` are gone: the first admin is created in the browser, and users are managed in the panel.

## Running on another machine

The registry stores no paths, so you can clone or move the repo anywhere and run it from the project root (relative machine paths from `.env` resolve from the folder the server starts in): each collection's uploaded documents are in `data/collections/<collection id>`, worked out from the id. To move a server, copy `data/` (registry and documents) and `models/`; users, settings, services and access keys travel inside the registry.
