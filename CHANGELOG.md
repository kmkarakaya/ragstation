# Changelog

What each release changed. The Docker image `ghcr.io/kmkarakaya/ragstation:latest` is the newest release; every release also has its own image tag (for example `0.1.0`), and `edge` follows the main branch between releases. How to update: [README, Level 1](README.md#level-1--try-it-in-5-minutes). Planned features: [docs/roadmap.md](docs/roadmap.md).

Before 1.0, a release may change the API or settings in ways that need action; its notes then say what to do (for example re-index a collection).

## Unreleased

- **The prompt's source labels no longer end with the reader type.** Each passage sent to the chat model in `/query` was labelled `Source 1 | file=... | location=... | type=markdown`. A small chat model answered "Which file formats can I index?", the question the sample documents suggest, with that label ("type=markdown"). The file name already says as much, so the label is now `Source 1 | file=... | location=...`. Only the prompt changes: `sources[].sourceType` stays in the API responses, and no collection needs a re-index.
- **Fixed: a failed index job no longer leaves a half-built index in the vector database.** A job that fails, is cancelled or is interrupted removes the index it was building, but it could not when the vector store did not answer at that moment (often the reason the job failed) or the server stopped; the half-built index then stayed in Chroma until the collection was deleted. The cleanup cycle now makes one pass over every such build (`failed_build`), retries a pass that fails with the same back-off as a retired index, and keeps the record `failed_build` with the job's error. An index left by a job that failed before this update is not picked up; it stays until its collection is deleted. Details: [docs/operations.md](docs/operations.md#index-lifecycle-and-cleanup).
- **OCR for scanned PDF pages and PNG/JPEG images, switched on per collection.** A collection gets `ocr` and `ocrLanguages` (up to five tesseract.js-data languages, default English). While indexing, PDF pages without a usable text layer are rendered and read with Tesseract inside RAGStation, and PNG/JPEG files become searchable documents. Language data is downloaded once into `models/ocr`; it is not part of the Docker image. OCR is off for new and existing collections. Switching it on or off, or changing its languages while it is on, rebuilds the next index fully (`fullReason: "ocr_changed"`), because unchanged files must not be copied without their scanned pages. Job warnings tell when OCR was incomplete (`FILE_OCR_INCOMPLETE`) or uncertain (`FILE_OCR_LOW_CONFIDENCE`); passages and context read by OCR carry `ocr` and `ocrConfidence`. OCR is bounded per file (30 s to render and 30 s to recognize a page, 100 pages, 15 minutes) and in memory (page renders up to 8 million pixels, images up to 40 million, checked before they are decoded). Uploaded collections are not re-indexed by themselves after updating. A collection that reads a server folder with PNG or JPEG files in it is re-indexed once by the folder check, because those files now count as documents; with OCR off they are not read (only a `FILE_HAS_NO_TEXT` warning each). Contributed by [@askeroglu](https://github.com/askeroglu) in [#66](https://github.com/kmkarakaya/ragstation/pull/66).

## 0.11.1 (2026-12-15)

Maintenance only: nothing to do after updating, and no collection needs a re-index.

- **Dependencies updated.** TypeScript 7 (the compiler only; the compiled server is the same), `better-sqlite3` 13 (the registry and keyword index driver; it now ships its prebuilt binaries itself), and a group of minor and patch updates.
- **For contributors: the PDF and DOC readers are ours; `@langchain/community` is gone from the project.** Reading a `.pdf` used the `PDFLoader` and a `.doc` the `DocxLoader` of `@langchain/community`, a package LangChain has sunset and which blocked a dependency update (its peer range on `better-sqlite3`). Both are now classes of our own on LangChain's `BaseDocumentLoader`, in `src/ingestion/readers/pdf.ts` and `src/ingestion/readers/doc.ts`, over the same parsers the community loaders used underneath (`pdf-parse` v2 and `word-extractor`). What the ingestion pipeline gets from a file does not change: the documents and the chunks of the PDF files tried (the eval corpus and local test files) and of a generated `.doc` file are byte-identical before and after, and `npm run eval` gives the same numbers, so **no collection needs a re-index**; the index format's package fingerprint loses one entry, so the next index job of a collection rebuilds it once, into the same chunks. Details: [docs/architecture.md](docs/architecture.md#55-indexing-layer).

## 0.11.0 (2026-12-14)

**Breaking for API clients: the names that said "Chroma" are neutral.** RAGStation will run more than one vector database, one per server, so every name a client or a panel user reads now says "vector store". **There are no aliases**: the old names stop at this release. **To do after updating:** rename the fields, codes and check names your code reads, from the table below. Nothing on the server changes: the same Chroma keeps running, the machine variable `RAG_CHROMA_URL` and the Docker service `chroma` stay, the stored index configuration keeps its shape (`{ "hnsw": { "space": ... } }`), and no collection needs a re-index.

| Now (0.10.x) | After (this release) | Where |
|---|---|---|
| `dependencies.chroma` | `dependencies.vectorStore` | `GET /ready` |
| *(new)* | `dependencies.vectorStore.type` (`"chroma"` today; the adapter's own value) | `GET /ready` |
| `chromaUrl`, `chromaLatencyMs` | `vectorStoreUrl`, `vectorStoreLatencyMs` | `GET /ready` (also in `config.vectorStoreUrl` of the short answer) |
| `CHROMA_REACHABLE`, `CHROMA_UNREACHABLE`, check name `"Chroma reachability"` | `VECTOR_STORE_REACHABLE`, `VECTOR_STORE_UNREACHABLE`, `"Vector store reachability"` | `GET /ready`, collection validate |
| `chromaReadable`, `chromaCount` | `vectorStoreReadable`, `vectorStoreChunkCount` | `GET /v1/rag/collections/{collectionId}/ready` |
| `chromaCollectionConfiguration` | `storeConfiguration` | admin collection responses, and the audit log's changed-field list |
| `chromaConfiguration` | `storeConfiguration` | admin physical collections |
| `targetChromaConfiguration` | `targetStoreConfiguration` | admin index jobs |
| `"Chroma"` inside a message | `"the vector store"` | 503 messages, `recommendedActions`, validate results |

The audit entries written before this release keep the old field name in their stored record; nothing reads those names back, but a client that compares audit `changedFields` with a field list should know. Details: [docs/architecture.md](docs/architecture.md#vector-store-adapter).

## 0.10.6 (2026-12-14)

Two fixes, no action after updating.

- **For contributors: Chroma is reached through our own vector store adapter instead of a sunset community class.** Writing and searching Chroma used the `Chroma` class of `@langchain/community` (sunset); it is now our own `ChromaVectorStore` on LangChain's `VectorStore` base class, over the official `chromadb` client, and the operations LangChain does not offer (collection lifecycle, chunk reads by id and `chunkIndex`, stored vectors, readability) sit behind a `VectorStoreAdapter` interface with one implementation per database — Chroma's in `src/vectorStores/chroma.ts`, plus an in-memory one for tests and a conformance suite every adapter must pass. The wire format stays identical (indexes written before are read without a re-index), and every adapter returns distances on one scale, so the distance threshold and `distanceScore` keep their meaning ([#44](https://github.com/kmkarakaya/ragstation/issues/44)). Details: [docs/architecture.md](docs/architecture.md#vector-store-adapter).
- **One case changes for users, and it is a fix: a search that reaches a collection the storage lost now says so.** The old class opened a collection by creating it when it was missing, so a physical collection dropped between the readability check and the search (the retired-index cleanup, or a delete made in Chroma itself) was silently recreated empty and `/retrieve` or `/query` answered `200` with no sources, as though the question had matched nothing. It now answers `503 COLLECTION_STORAGE_INCONSISTENT` (`details.physicalCollection`), which the client can retry; re-index the collection when it keeps happening. Errors from the vector store are mapped in one place, so no path answers `500` with the database's own message any more.
- **A vector store that cannot be reached now answers `503 MODEL_BACKPRESSURE`, the code the API has always promised.** When Chroma is not running, refused the connection or its address does not resolve, `/retrieve` and `/query` answered `500 INTERNAL_ERROR` carrying the Chroma client's own message; they now answer `503 MODEL_BACKPRESSURE` with a message that names the store and none of the database's words. The answer carries no `Retry-After` header and no `details` (the documented ones belong to a queue timeout and to a step that was cut off), so treat it as any other overload and try again. The health endpoints (`GET /ready`, a collection's readiness) and the collection validate preflights still report the reason they got, and deleting a document still answers `503 COLLECTION_STORAGE_INCONSISTENT` with it.

## 0.10.5 (2026-12-12)

One fix, no action after updating.

- **Fixed: a database that cannot be written is caught at start-up instead of in the middle of indexing.** Opening RAGStation's SQLite files (`data/registry.sqlite` and `data/keyword-index.sqlite`) never fails when the process cannot write them; the first write does, later — on the first `docker compose up -d` on Windows (most likely before Docker Desktop could write to the folder), the panel came up and indexing failed with "attempt to write a readonly database" until a restart ([#37](https://github.com/kmkarakaya/ragstation/issues/37)). Every process that opens them (the server, `npm run index`, `npm run admin:reset-password`) now proves right after opening that it can write, with one write in a transaction it rolls back (the files are left exactly as they were), and stops with a message naming the file, SQLite's reason and what to check. Docker restarts the container, so a late permission fixes itself on the next start. Details: [docs/operations.md](docs/operations.md#documents-on-disk).

## 0.10.4 (2026-12-11)

Library updates, no action after updating.

- **The admin panel is built with Tailwind CSS 4.** The panel's styles (Tailwind CSS, built into the image, no CDN) moved from version 3 to 4. The panel looks and behaves as before; the only visible difference is that the **New collection** form starts a little higher.
- **For contributors.** `npm run build:admin-css` uses `@tailwindcss/cli`, and the panel's Tailwind theme lives in `admin/tailwind.input.css` (`admin/tailwind.config.cjs` is gone). The code uses zod 4's current forms (`z.strictObject`, `z.url()`) instead of the deprecated ones; nothing changes in behaviour.

## 0.10.3 (2026-12-10)

Security update, no action after updating.

- **Security update of the validation library.** zod (the library that validates requests and settings) moved to version 4, which fixes a known vulnerability (memory exhaustion when validating oversized lists). Validation errors (`400 INVALID_REQUEST_BODY`) keep `details.issues` with the field (`path`, or `key` for settings) and `message` for each problem, but the wording of messages and other issue fields follow zod 4 (example: "Invalid input: expected string, received undefined" instead of "Required"); clients should show the message and not parse it.

## 0.10.2 (2026-12-10)

Security updates, no action after updating.

- **Security updates of libraries.** Libraries that RAGStation's own libraries use are updated to versions that fix known vulnerabilities: axios, body-parser, esbuild, follow-redirects, form-data, handlebars, js-yaml, proxy-addr, qs, uuid and ws (esbuild is used only by the development tool tsx, which is upgraded with it). Nothing changes in behaviour, the API or settings.
- **For contributors.** The repository has a contribution guide ([CONTRIBUTING.md](CONTRIBUTING.md)), a security policy ([SECURITY.md](SECURITY.md): report vulnerabilities privately), a code of conduct, and issue and pull request templates. Every change, the maintainer's too, comes as a pull request and is merged once the check `ci-ok` is green (unit, acceptance and integration tests and a Docker build) and every review conversation is resolved.

## 0.10.1 (2026-12-06)

Two small fixes, no action after updating.

- **The stage stream reports a `neighbours` stage.** While a retrieve or query loads the neighbouring passages (the chunks around each passage found), the stream (`Accept: text/event-stream`) now says so instead of staying on `searching`; the Playground shows it ("Loading the neighbouring passages…"). Only when the collection has neighbouring passages on. Clients that read `stage` strictly should accept the new value.
- **The Playground's Timings card is a bar.** The server's timing breakdown is no longer one line of text: every step is a coloured segment of a single bar, each its share of the total (the total itself is the bar, not a segment), with the ms values in a legend.

## 0.10.0 (2026-12-06)

When an answer runs across a chunk boundary, search and answers now also return the chunks around each passage found (in the same file; the chat model sees them), so answers have fewer gaps. **To do after updating:** nothing; existing collections keep neighbouring passages off until an admin switches them on.

- **Neighbouring passages.** A switch per collection (`neighbourPassages`, with `neighbourWindow` 1-3 for how many chunks on each side; the **Neighbouring passages** section of the collection's Settings tab), for `retrieve` and `query`, applies at once, and is on for new collections (the setting *Neighbouring passages*, New collections, turns that off); existing collections keep answering from the passages found until it is switched on. Both responses then carry `context` (context passages: each a passage found merged with its neighbouring chunks; in `query` what the chat model got; apps with their own LLM should give it `context` instead of `sources`), `neighbours` (`applied`, `window`, `added`) and `timings.neighboursMs` (clients that read responses strictly should accept them); `sources` are unchanged except that each shows the chunk range of its context passage (`contextChunkStart`/`contextChunkEnd`, when it was merged with others). Consecutive chunks are merged into one context passage, written without their overlap; with the setting `maxContextTokens` a neighbouring chunk is added only while there is room. On the test corpus with the built-in model the expected text is in the built context for 61/61 answerable questions with window 1 (the search table is unchanged: hit@1 92%, hit@5 100%); the mean context grows from 1584 to 2451 characters. `/retrieve` now returns `context` when neighbouring passages are on (the response is larger). The terms (chunk, passage found, neighbouring chunks, context passage) are in [Terms](docs/user_api_endpoints.md#terms). Details: [docs/user_api_endpoints.md](docs/user_api_endpoints.md#neighbouring-passages), [docs/admin_api_endpoints.md](docs/admin_api_endpoints.md#neighbouring-passages).

- **Fixed: the new-collection form follows the Hybrid search setting.** Since 0.8.0 the box was always unchecked there: the panel kept its own copy of the server defaults and left `hybridSearch` out of it, so a collection created in the panel got hybrid search off even though the setting is on. It now follows the setting, like the new **Neighbouring passages** box. Collections you made in the panel since 0.8.0 still have it off; switch it on in their Settings tab (one incremental re-index builds the keyword index).

## 0.9.0 (2026-12-06)

Chunking no longer leaves chunks of their own that are just a heading or mostly repeat the one before; a piece shorter than a fifth of the chunk size, or one whose new text is shorter than that beyond the previous piece's overlap, joins its neighbour. **To do after updating:** re-index a collection to get the new chunks (it shows `reading_improved`; searches keep using the old index until then).

- **No more chunks that are just a heading.** The text splitter left a heading, an intro line such as "Using the API:" or a short last line as a chunk of its own next to a paragraph too long to fit, and these poor passages took places among the results. Now a piece shorter than a fifth of the chunk size (100 characters at the default 500) joins the next piece (a short last piece joins the one before it); in Markdown only inside its section, so `section` stays right; spreadsheets and CSV files (rows) are unchanged. A chunk can therefore be somewhat longer than the chunk size, and PDF `pageNumber` / `pageEnd` follow the merged text. On `docs/README.md` (500/200) the chunks of 28, 14, 16, 64 and 65 characters are gone. The eval corpus has no such chunk (its short ones are whole sections or slides that are a single piece, which stay as they are), so `npm run eval` is unchanged at 53 chunks: hit@1 92%, hit@5 100%, MRR 0.95; with `--hybrid` 97%, 100%, 0.98; with the default reranker 97%, 100%, 0.98.

- **No more chunks that mostly repeat the one before.** When a long line or paragraph (a long table row, for example) was cut, its last piece could repeat up to the chunk overlap of the piece before it and add only a few new characters. Now a piece whose new text is shorter than a fifth of the chunk size joins the piece before it, with the repeated text written once. On `README.md` (500/200, as the server reads it) 190 chunks become 180, and the table row becomes one chunk with no repeated text. `npm run eval`: hit@1 92%, hit@5 100%, MRR 0.95 (before: 92%, 100%, 0.95); with `--hybrid` 97%, 100%, 0.98 (before: 97%, 100%, 0.98). The eval corpus has no such piece, so its 53 chunks are unchanged.

## 0.8.0 (2026-12-04)

Hybrid search, on for new collections; responses say what the distance threshold removed; `docs/openapi.yaml` is valid again. **To do after updating:** existing collections keep searching by meaning alone. To give one hybrid search, switch it on in the collection's Settings tab and run one incremental re-index, which builds its keyword index without embedding anything again. A client of your own that reads responses strictly must accept the new fields (`keyword`, `keywordRank`, `timings.keywordSearchMs`, `thresholdLeftOut`, `nearestLeftOutDistance`); with hybrid search on, `timings.searchMs` is the vector search alone.

- **Hybrid search.** A collection can search by keywords as well as by meaning, and merge the two: this finds exact terms such as product codes, article numbers, names and abbreviations that a search by meaning can miss. It is a switch per collection (`hybridSearch`, with `keywordWeight` for how much the keywords count; the **Hybrid search** section of the collection's Settings tab), applies at once, and is on for new collections (the setting *Hybrid search*, New collections, turns that off); existing collections keep searching by meaning alone until it is switched on. `retrieve` and `query` then carry `keyword` and, per passage, `keywordRank` (API clients that read responses strictly should accept them: new collections have them by default); `timings.keywordSearchMs` shows the keyword search's time next to `searchMs` (now the vector search alone). The keyword index (SQLite FTS5, `data/keyword-index.sqlite`) is built with every index; **to do after updating:** an existing collection needs one incremental re-index to get its keyword index (nothing is embedded again), and until then it searches by meaning alone. On the test corpus with the built-in model, hit@1 rose from 92% to 97% (80% to 87% on questions with exact terms). Details: [docs/user_api_endpoints.md](docs/user_api_endpoints.md#hybrid-search), [docs/admin_api_endpoints.md](docs/admin_api_endpoints.md#hybrid-search).
- **`npm run eval` can measure it.** New flags `--hybrid` and `--keyword-weight`, and the eval set has 65 questions: 15 new ones ask for exact terms (codes, names, commands, Turkish suffixes and ASCII spellings).
- **Responses say what the distance threshold removed.** `retrieve` and `query` now carry `thresholdLeftOut` (how many passages were farther than the threshold) and, when there were some, `nearestLeftOutDistance`; the `NO_RELEVANT_CONTEXT` error carries both in `details` and its message names the nearest distance, so a threshold that is too strict can be told from a topic the documents do not cover. The Playground shows them too. Details: [docs/user_api_endpoints.md](docs/user_api_endpoints.md).
- **`docs/openapi.yaml` opens in Swagger UI, Redoc and client generators again.** Since 0.5.0 one description held an unquoted colon, which made the whole file invalid YAML for strict parsers, and the `GET /v1/admin/source-folders` response pointed at a schema that was missing (`SourceFoldersResponse`, now added). A test now parses the file strictly and checks every `$ref`.

## 0.7.0 (2026-12-04)

Two fixes, one of which changes the admin API. **To do after updating:** a client of your own that reads the reranker choices from `GET /v1/admin/server-info` (`reranking.models`) must read them from `GET /v1/admin/models` (`rerankModels`) instead. The admin panel and the public `/v1/rag` API need nothing.

- **A folder in the wrong `.env` line is explained.** When `RAG_TRUST_PROXY` holds a folder path (such as `C:\Users\<you>\Desktop`), the error that stops the server now says it belongs in `RAG_SOURCE_FOLDERS_HOST_DIR`. In `env.example` the reverse proxy setting moved to the end, away from the folder setting.
- **A reranker added under Retrieval models shows in the collection form without a page reload.** The form's reranker list was read once, when the panel opened, so a model that became ready later was missing until the page was reloaded. The list now loads each time a collection is opened or created. API: the rerankers a collection can choose moved from `GET /v1/admin/server-info` (`reranking.models`, removed) to `GET /v1/admin/models` (`rerankModels`, same entries); `reranking` in server-info keeps the `rerankCandidates` limits. Details: [docs/admin_api_endpoints.md](docs/admin_api_endpoints.md#get-v1adminmodels).

## 0.6.0 (2026-12-03)

A fuller audit log: who, from where, what happened, and what changed.

- **Who and from where.** Rows of apps and websites carry the access key (`accessKeyId`; its name and the website in `details`) instead of the fake user `access-key`. Rows carry the client address (`clientIp`): always for panel requests, refusals and sign-ins, and for public requests only with the new setting *Keep users' addresses and browsers* (`auditClientDetails`, off by default; it also keeps the user agent). Behind a reverse proxy set `RAG_TRUST_PROXY` in `.env` (empty = off; a number of proxies, or `loopback` / addresses / CIDR ranges) so the address is the client's own; it also makes the sign-in lockout count per real client. Without it the proxy's address is used for everyone, as before.
- **One row per query or retrieve, with its outcome.** Timings, passages found and used, best distance, rerank result, whether it was answered, the chat model and its token counts, and the cause of a failure. A question the documents could not answer is `succeeded` with `answered: false` (not a failure; the reason in `noAnswerReason`), and `answered=false` lists them, to find what the documents lack. A client that disconnects gives a `499` row (`CLIENT_CLOSED_REQUEST`). The question text is kept only with the new setting *Keep questions* (`auditQuestionText`, off by default: personal data); answers never.
- **Refusals and sign-ins are audited.** New operations `access_denied` (wrong or deleted key, website not allowed, key missing, a key asking for another collection; an unknown token appears only as a short fingerprint), `login_succeeded`, `login_failed`, `login_locked` and `logout`, and every `429` (`rejected`). Flood guards write at most one row a minute per caller and the next row says how many were left out (`details.suppressed`).
- **Changes show old and new values.** `settings_update`, `collection_update`, embedding and chat service updates and `chat_settings_update` record `changes` with `from` and `to`; API keys, passwords, prompts and descriptions are never written.
- **API.** `GET /v1/admin/audit-log` takes `accessKeyId`, `status` and `answered` filters; `GET /v1/admin/audit-log/access-keys` lists the keys seen in the log (deleted ones included). Panel: the **Audit** tab has a Source column, a summary line for queries and filters for key, status and answers. Details: [docs/admin_api_endpoints.md](docs/admin_api_endpoints.md), [docs/configuration.md](docs/configuration.md).

## 0.5.0 (2026-12-03)

Search folders you already have, without uploading them.

- **Server folders.** An admin can create a collection that reads a subfolder of a folder the machine owner chose (`RAG_SOURCE_FOLDERS_DIR`; Docker: `./source-folders`, mounted read-only, or `RAG_SOURCE_FOLDERS_HOST_DIR`). The admin picks the subfolder in **New collection** (collection field `sourceFolder`, `GET /v1/admin/source-folders`); only admins can (capability `manageSourceFolders`), and the real path, symlinks resolved, must stay inside the root. This is not the old `sourcePath`: no operator can point a collection at any server folder.
- **Read-only, and checked for changes.** Uploads and deletes on such a collection are refused (`409 COLLECTION_FILES_READ_ONLY`), and deleting the collection never touches your folder. Every few minutes the server compares the folder with the last index and starts an incremental re-index when files changed (Settings > Housekeeping > *Folder check interval*, `folderScanIntervalMinutes`, default 5, 0 = only by hand). Sources show the path inside the folder (`hr/policies/leave.pdf`), never a server path.
- **See what changed.** Jobs show who started them (a person, "Folder check" or "System") and which files were added, changed or removed since the last index (`requestedBy` and `changes` on every job). The Documents tab of a folder collection says whether the index matches the folder (`folderIndex` in the files response) and marks files that are not indexed yet or changed since indexing.
- **To use it in Docker,** set `RAG_SOURCE_FOLDERS_HOST_DIR` in `.env` to a folder on your computer (for example `C:/Users/<you>/Documents`), or put folders into `./source-folders` next to `docker-compose.yml`, and run `docker compose up -d` again (an existing install also needs the new `docker-compose.yml`). When no folder is shared yet, the panel explains these steps.
- **`.env` comes with the release.** Every release now includes `env.example` (a copy of `.env.example`), and the install steps download it as `.env` next to `docker-compose.yml`. An existing install can download it under another name to see the new variables; updating never overwrites your `.env`. Details: [docs/configuration.md](docs/configuration.md), [docs/admin_api_endpoints.md](docs/admin_api_endpoints.md).

## 0.4.0 (2026-12-02)

Better ordering of search results, and your own retrieval models.

- **Reranking per collection.** An admin can turn on a built-in reranker for a collection (Settings tab, **Reranking**; fields `rerankModel`, `rerankCandidates`, `rerankMinScore`). It reads the best candidate passages together with the question and puts the most relevant first. On the evaluation set the right passage is first in 98% of the questions instead of 96% (mean reciprocal rank 0.99 instead of 0.97), at about 0.6 s (10 candidates) to 1.2 s (20) more per search on a CPU. The model (`Horizon-Labs/multilingual-reranker-small`, multilingual, about 303 MB) downloads in the background when a collection turns it on; it is not part of the Docker image.
- **No re-index, no failures.** It applies at once. While the model is downloading, busy or failing, searches keep working in vector order and the response says `rerank.applied: false` with a reason.
- **In the API.** Sources may carry `rerankScore`, responses `rerank`, timings `rerankMs`, and the stage stream a `reranking` stage. `GET /v1/admin/server-info` has `reranking`, `GET /v1/admin/runtime` has `rerankModels`, and the Playground and Health views show them. `npm run eval -- --rerank` measures it.

- **Retrieval models.** An admin can add any transformers.js-compatible embedding or reranker model from Hugging Face by its id (the **Retrieval models** view, or `/v1/admin/retrieval-models`; admin only, capability `manageRetrievalModels`). The server first checks it on huggingface.co (public, with ONNX weights) and shows its size, license, warnings and, for embedding models, the suggested pooling and query/document prefixes. Adding downloads it in the background into the models folder, then tests it with ten sample questions and, for an embedding model, switches to a better pooling when the test finds one (documented prefixes are kept; guessed ones may be dropped) (the settings are also read from the original model when the ONNX copy lacks them); only `ready` models can be chosen for collections. An embedding model is used like the built-in one (changing it needs a re-index); a reranker applies at once.
- **Fixed once added, removed safely.** Pooling and prefixes cannot change afterwards (remove the model and add it again). A download can be cancelled (Cancel in the panel, or `DELETE`). Removing is refused while a collection uses it and deletes its files; the two catalog models cannot be removed. Models are server-wide. A restart resumes interrupted downloads, and the disk space is checked first (`507 NOT_ENOUGH_DISK_SPACE`). `npm run index` loads added models too, and `npm run eval -- --embedding-model <id>` / `--rerank-model <id>` accept them.
- **Fixed: the default system prompt loads at once.** In Chat services it no longer waits until every service has listed its models.

## 0.3.0 (2026-12-01)

Each collection can have its own chatbot character.

- **System prompt per collection.** An operator or admin sets a system prompt for answers (`/query`) on the collection page, in the new **Chatbot** tab: role, tone, length, format, language and extra rules, up to 8000 characters. Over the API: `systemPrompt` on `POST`/`PATCH /v1/admin/collections` and their validate routes. The collection detail returns `systemPrompt`, `effectiveSystemPrompt` and `systemPromptSource`.
- **Default prompt for the tenant.** Admins set it in the Chat services view (**Default system prompt**, with *Restore RAGStation default*), or with `GET`/`PUT`/`DELETE /v1/admin/chat-settings/system-prompt`. A collection answers with its own prompt, else this default, else RAGStation's built-in prompt, and a collection without its own prompt follows the default live.
- **No re-index, and the context stays.** A change applies on the next query. The server always appends the retrieved passages after the prompt, so a prompt cannot leave them out. A custom prompt that drops the no-answer signal (`__NO_ANSWER_FROM_CONTEXT__`) still works, but then a "no answer" is not detected.
- **Admin only.** The public API never shows the prompt and has no per-request prompt. Changes are audited (`chat_system_prompt_update`, `chat_system_prompt_reset`; for a collection, `systemPrompt` among the changed fields); the text is never logged.

## 0.2.1 (2026-11-30)

The admin panel shows the version and tells admins when a newer one is out.

- **Version link.** The bottom of the left menu shows "RAGStation v0.2.1", linked to the release notes of that version. `GET /v1/admin/server-info` returns the links as `release`.
- **Update notice.** Admins see an amber "vX.Y.Z available" button there when a newer release exists. It opens the release notes and the update commands for macOS / Linux and Windows, ready to copy. Your browser asks GitHub's public releases API once per page load; the server sends nothing. Settings > Housekeeping > *Check for new versions* (`checkForUpdates`, on by default) turns it off.
- **Help in the panel.** A Help section with the documentation of the running version, and a help icon next to each view's title. The links point at the repository at the tag of your version (`release.docsUrl`).
- **No update button, on purpose.** Updating from inside the panel would need the Docker socket, which gives root on the host; you run the commands yourself.

## 0.2.0 (2026-11-30)

Four more file formats, and documents that are read better.

- **New formats.** PPTX (one passage per slide, with its speaker notes), HTML (without scripts, styles, menus and footers; images as their alt text), CSV and XLSX (every sheet; each row becomes one line `Header: value; ...`, and rows are grouped without cutting one). `GET /v1/admin/server-info` lists the formats.
- **Better reading.** PDF pages are joined, so a passage can run across a page break. DOCX keeps its headings, lists and tables. Markdown, DOCX, HTML and PPTX are split at headings first. TXT and MD files in UTF-16 are read, and indentation is kept.
- **Locations in results.** Each source says where its passage is: `pageNumber`/`pageEnd`, `slideNumber`, `section`, `sheet`, `rowStart`/`rowEnd`. The chat model sees each passage with its file and location, and the Playground shows it.
- **Titles.** Each passage is embedded together with a title (the file name, then sheet and section). The stored text has no title.
- **No repeated passages.** Search asks for more than `k` results and leaves out passages whose text repeats a better one.
- **File warnings.** Job events `FILE_SKIPPED` (a file that cannot be read) and `FILE_WARNING` (`FILE_HAS_NO_TEXT`, for example a scanned PDF; `FILE_NOT_UTF8`).
- **Re-index reasons.** `indexState.reasons` says why a collection needs a re-index, including the new `reading_improved`.
- **Retrieval evaluation.** `npm run eval` measures search on a test corpus in all formats: hit@1 96%, hit@5 100%, MRR 0.97, location correct in 37 of 37. Per format, MRR before → now: PDF 0.79 → 1.00, DOCX 0.80 → 1.00, MD 0.94 → 1.00, TXT 1.00 → 0.87 (one answer now ranks third, behind passages of other files); the new formats 0.90 (XLSX) to 1.00. The default distance threshold (1.2) still lets every result through, even for questions with no answer in the documents: see the roadmap.

**After updating:** each collection shows **Re-index needed** ("An improved way of reading documents is available"). Re-index it to get the new reading; until then searches use the old index. The re-index is a full rebuild.

## 0.1.0 (2026-11-30)

The first release.

- **Collections of your documents.** Upload TXT, MD, PDF, DOC and DOCX files in the admin panel or through the API. Each collection is indexed on its own; a re-index copies the files that did not change and rebuilds only the rest. A new index replaces the old one only when it is complete, so searches keep working while a collection is re-indexed.
- **Embeddings.** A built-in model (EmbeddingGemma, runs on the CPU in the server, downloaded on first use) or any OpenAI-compatible embedding service, such as Ollama or OpenAI, chosen per collection.
- **Search and answers.** `retrieve` returns the passages that match a question; `query` also writes an answer with a chat model of your choice (any OpenAI-compatible service), optional. Live progress of each step with `Accept: text/event-stream`.
- **Use in your app.** Access keys per collection (read only, allowed websites, their own request limit), and ready-made code: a chat widget to paste into a web page, JavaScript, curl, PowerShell and Python.
- **Admin panel.** Sign-in with users and roles (viewer, operator, admin), first admin created with a one-time setup code; collections, documents, jobs, embedding and chat services, settings, audit log and system health.
- **Runs on one machine.** `docker compose up -d` starts the server and Chroma; a sample collection is created and indexed on the first start. Machine settings in `.env`, everything else in the admin panel.
