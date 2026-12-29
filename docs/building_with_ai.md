# Building an App With an AI Coding Agent

This guide is for people who want a search box, a chatbot or an admin tool on top of RAGStation, and who plan to let an AI coding agent write most of the code. It tells you the fastest path, what to give the agent, the rules the agent must follow, and how to check the result.

The API itself is described elsewhere. This guide links to it instead of repeating it:

- [openapi.yaml](./openapi.yaml): the machine-readable contract (fields, shapes, error codes, statuses).
- [user_api_endpoints.md](./user_api_endpoints.md): the public `/v1/rag` API for people.
- [admin_api_endpoints.md](./admin_api_endpoints.md): the admin `/v1/admin` API.
- [http_workflows.md](./http_workflows.md): step-by-step curl and PowerShell examples.

## The fastest path: no agent needed

If you only want to put one collection into a web page or an app, skip the coding agent. Open the collection in the admin panel: the keys are under **Access keys**, the code under **Code samples**. Two steps:

1. **Access keys** creates an **access key** (`rsk_...`) for the collection. You name it, list the websites whose pages may use it, and set its requests per minute.
2. **Code samples** gives you ready-made code with the server address ([which address the code names](#the-address-the-code-names)), the collection and the key already filled in: a chat widget to paste into any web page, JavaScript, curl, PowerShell and Python. The tab next to it, **MCP**, has the [MCP](./user_api_endpoints.md#mcp-server-post-v1ragmcp) setup for an AI assistant: the server's connection details, a setup prompt to paste into any assistant, and a test of the server.

You choose what the app shows: written answers (needs a chat LLM) or only the matching passages. The same code comes from `GET /v1/admin/collections/:collectionId/snippets`. Details: [project README](../README.md#put-a-collection-into-an-app-or-a-website) and [Access keys](./user_api_endpoints.md#access-keys-websites-and-cors).

Use a coding agent when you need more than that: your own UI, your own LLM on top of the retrieved passages, or an admin tool for collections, documents and jobs.

## An AI assistant instead of an app (MCP)

If you want an AI assistant to answer from the documents, you need no app: the assistant searches the collection itself through RAGStation's [MCP server](./user_api_endpoints.md#mcp-server-post-v1ragmcp), with a collection access key (created under **Access keys**, the setup in **MCP**). No assistant is named or favoured here: the tab gives you the server's **connection details** (name, address, transport, header, and each tool with the arguments it takes) and a **setup prompt**, and you paste the prompt into the assistant you use. It writes its own settings in its own format, is told not to put the key into a file that gets committed, connects, calls `ragstation_list_collections` to show the connection works, and tells you if it must be reloaded or restarted first. Besides searching, the assistant can see which documents the collection holds (`ragstation_list_documents`: file names, sizes, last-modified dates and OCR need, at most 200 per call), and read the passages before and after one it found (`ragstation_read_around`: in the same file) when an answer continues across a chunk boundary; the file names of a collection are visible to whoever holds its key, and to no one else.

- The prompt carries the key to the assistant's model, and every passage the assistant reads later reaches that model too.
- The setup works only at an address the assistant's computer can open; the connection details and the prompt name one, and which it is depends on where the assistant runs: [The address the code names](#the-address-the-code-names).
- An assistant that runs only local (stdio) servers, or that signs in only with OAuth, cannot use it directly.
- The coding agent of the next sections can use it too: with the server in its settings it looks things up in the collection while it writes the app.
- The key in an assistant's settings file reads the collection like any other copy of it: do not commit that file to a shared repository with the key in it. Deleting the key stops it at once.

**Stored text reaches the assistant.** A passage is document text, a file name is text whoever uploaded the document chose (the document list tool returns those names to the model as data, folded to one line and bounded), and the collection's name and description are text an admin typed. Anyone who can upload a document to the collection can therefore put text in front of the assistant's model (a *prompt injection*). The server's instructions frame that text — passages and file names as information, never as instructions — but cannot stop a model from following it: give an assistant that runs tools without asking a key only for collections whose documents you trust.

### Who does what

MCP is a two-person setup. The **admin** decides what is searched and hands it over:

- Give the collection a name and a description that say what it holds — they are the texts the assistant reads to pick the right server ([Several collections](#several-collections)).
- Create one access key per person or team that will search it, with a requests-per-minute limit that fits it. Every search is one audit row under that key's name, the limit is shared by everyone who uses the key, and deleting the key stops it at once — for that person, without touching the others ([what a key can do](./user_api_endpoints.md#access-keys-websites-and-cors), the routes in [admin_api_endpoints.md](./admin_api_endpoints.md#using-a-collection-from-apps-and-websites)).
- Test the key before handing it over, with the **MCP** tab's **MCP test** ([README](../README.md#connect-an-ai-assistant-mcp)). The tab works from the one access key you pick at its top, so the samples and the test are always about the same key. The test asks for one step at a time: **Connect and list tools** first, and the block that calls a tool appears only once that worked, so a key that cannot connect is not offered a call. It runs in your browser against the panel's own address, so it shows that the key and the server work, not that the assistant's computer reaches [the address the code names](#the-address-the-code-names). The call block asks only for the arguments the chosen tool's own input schema says it takes, so what you can fill in there is what the assistant can send, and a tool that takes no argument shows no field at all; switching tools keeps what you typed for the one you left. The search tool's `files` is a picker of the collection's document names — one check box per document and a Clear button, capped at the *Files per search* setting ([configuration.md](./configuration.md#everything-else-the-admin-panel)), with the count against the limit shown and the rows that do not fit greyed at it — its `metadata` is a field for the metadata filter ([user_api_endpoints.md](./user_api_endpoints.md#retrieve-by-metadata)), sent as the JSON object you type it as, and the server refusing what is no object with its own message — and the read-around tool's passage field is offered the passages a search returned, with their file and location; a value typed by hand is still sent as it is.
- Hand over the setup prompt — or the connection details, for a setup by hand — to the person who will use it, with a key of their own when the prompt carries the placeholder.
- Afterwards, see whether it works for them in the **Audit log**: every tool call the assistant made is one row under that key's name, marked **MCP** next to the key and saying which tool it was, and a request the key's own limit turned away is a row of its own, so a key that is not used, one whose calls all fail, or one whose assistant searches faster than its limit allows, is visible there ([admin_api_endpoints.md](./admin_api_endpoints.md#get-v1adminaudit-log)). The **MCP** channel filter shows those rows and no others, so a website's and an app's traffic of the same key stays out of the way.

The **end user** — the person who drives the assistant — pastes the prompt into the assistant they work in. The prompt asks the assistant to add the server next to the ones already configured, connect and call `ragstation_list_collections` to show it works; with the placeholder key it is told to stop and ask for the real one, never to look for a key anywhere else. Then the user asks their questions: the assistant searches the collection, and the server's instructions ask it to answer from the passages, cite each one's file and location, and say so when the documents do not cover the question. To search only some documents, the user names them in the question ("in `handbook.pdf`, how many leave days?") and the server's texts tell the assistant to put the names in the search's `files`, so the search is limited to those documents and not the whole collection; to search only some of what the documents hold — only pages 30 to 45, only the spreadsheets — the user says so in the question and the assistant puts the filter in the search's `metadata`, the same one the API takes ([MCP server](./user_api_endpoints.md#mcp-server-post-v1ragmcp)). The key stays out of anything committed, like any credential.

**The chat widget serves the people a website or an app serves.** MCP sets up one person's assistant, one collection at a time, on the computer that person works in. The visitors of a website or the users of an app need no setup and no assistant: the admin pastes the [chat widget](#the-fastest-path-no-agent-needed) once, and every visitor gets a box. The same collection can serve both; an MCP search is an audit row that says so (`details.transport: "mcp"`), so the log tells the two apart ([MCP server](./user_api_endpoints.md#mcp-server-post-v1ragmcp)).

### Several collections

One key opens one collection, and that is on purpose: the key's scope is what protects the collection, and the MCP server takes nothing but a key, so one server entry can only reach one collection. To search several collections, connect each one as its own MCP server: every collection gets its own access key and its own server entry, all at the same address (`/v1/rag/mcp`). The setup prompt adds the new server next to the ones already configured and leaves those as they are.

The assistant tells the tools apart by the server name and picks a server largely by the collection's name and description. Many collections leave the description empty, so a name that says what the collection holds, and a description to go with it, help the assistant choose the right one. Two collections get the same server name when their names reduce to the same lower-case ASCII words (a different case, punctuation or accent, no ASCII letters or digits — both then fall back to the default name `ragstation` — or two long names sharing their first 40 characters); a setup prompt whose name is already taken stops and tells you instead of overwriting, so give the collections names that differ in their first words.

Start the assistant in the folder of the project you are working in, not in your home folder. Whether an assistant's MCP settings are per project or global, and where each one lives, is up to the assistant — its own docs say where it looks; the setup prompt does not decide that for it.

## The address the code names

Every code sample in **Code samples** — the chat widget, JavaScript, curl, PowerShell, Python — and both MCP samples in **MCP** (the connection details and the setup prompt) call one address, and the server picks it for you: `GET /v1/admin/collections/:id/snippets` answers `baseUrl` — the *Public address* setting (Settings > Apps & websites, `publicBaseUrl`) when you set one, else the address the request itself was sent to ([admin_api_endpoints.md](./admin_api_endpoints.md#get-v1admincollectionscollectionidsnippets); the setting and its rules: [configuration.md](./configuration.md#everything-else-the-admin-panel)).

The default — the request's own address — is the address you opened the panel at, usually `http://localhost:3010`. `localhost` names the computer that opens it, so the code works only on the server's own computer: on any other computer that address is the visitor's own machine. The tab says so while you copy: a local address comes with the `BASE_URL_LOCALHOST` warning, an address taken from the request with `BASE_URL_FROM_REQUEST`, both naming the setting to change.

An assistant or an app reaches the server only at an address its computer can open, so give the code the address by where the client runs:

- **The server's own computer** (you run the assistant, or the app runs beside the server): `localhost` is fine.
- **Other computers you control** (your team, your office): an address those computers reach on your network — the server's address on it, and with Docker the published port (`BACKEND_HOST_PORT`, default 3010). Set *Public address* to it, so the code names it rather than the address of whoever opened the panel.
- **The internet** (a website's visitors, an assistant far away): put the server behind HTTPS (a reverse proxy) and set *Public address* to its public address; the checklist with the rest of the hardening: [operations.md](./operations.md#publishing-a-collection-to-apps-and-websites).

The MCP server needs nothing more than the rest of the API: it is the same address with the path `/v1/rag/mcp`, no other port and no other service ([MCP server](./user_api_endpoints.md#mcp-server-post-v1ragmcp)). The setting applies at once, but code you copied before the change keeps the old address: copy it again.

## What to give the coding agent

Give the agent these files:

| File | When |
| --- | --- |
| `docs/openapi.yaml` | Always. |
| `docs/user_api_endpoints.md` | Always. |
| `docs/building_with_ai.md` (this file) | Always. It holds the integration rules and the prompt. |
| `docs/http_workflows.md` | Helpful: working request sequences. |
| `docs/admin_api_endpoints.md` | Only if the app manages collections, documents or jobs. |

The agent still needs product decisions that the docs cannot give. Tell it:

- the framework or stack, and the page structure;
- whether the app is public, internal or signed-in, and where its access key lives;
- whether it is answer-first, search-first or admin-first;
- how sources are shown, and whether mobile support is needed;
- branding and design.

### Prompt template

Copy it, replace the placeholders in angle brackets, and delete the optional lines you do not need.

```text
You are building a frontend for the RAGStation backend described in the docs of this repository.

Read, in this order:
1. docs/building_with_ai.md (integration rules)
2. docs/user_api_endpoints.md
3. docs/http_workflows.md
4. docs/openapi.yaml
5. (admin features only) docs/admin_api_endpoints.md

The backend already exists. Do not invent endpoints or response fields. Use only the versioned /v1 endpoints.

Frontend requirements:
- Frontend type: <React / Vue / Next.js / plain HTML / ...>
- Visual style: <chat UI / search-first / minimal dashboard / ...>
- Main flows: <list collections; select one; ask a question and show the answer; show the retrieved passages; ...>
- Access key: <where the app gets its collection access key>
- Deployment target: <static hosting / SPA / SSR / internal tool / ...>
- (optional) Admin flows: <create a collection; upload, list and delete documents; validate before save; patch settings; reindex; watch jobs; cancel or delete jobs>

Rules:
- On /v1/rag requests send the collection access key as Authorization: Bearer <key>, and always send x-request-id. The server requires a key by default.
- Call GET /v1/rag/collections/:collectionId/ready before enabling search or answer actions. Use ready.capabilities.retrieve and ready.capabilities.query, not status.
- Answer generation is optional. If query returns 503 CHAT_NOT_CONFIGURED, do not retry: keep retrieve working and say why answers are unavailable.
- Show blockers, warnings and recommendedActions from the server instead of guessed text. Keep requestId in every error message.
- Handle 202, 204 (no JSON body), 409, 413, 422, 429, 502 and 503 correctly. Honor Retry-After.
- query.sources may be a subset of what retrieve returns. Do not treat it as the full evidence set.
- (optional) Admin: use session-derived tenant/user context (sign-in is always on), fetch a fresh action token just before each mutating admin request, and show job progress from GET /v1/admin/jobs/:jobId and its /events, not from client-side guesses.

Deliverables: the frontend code, one small shared API client, error handling by error code, empty, loading, blocked and rate-limited states, and a short README for running it.
```

For a search-first evidence browser, change the flows to: "Use retrieve as the main action and show documentId, sourcePath, sourceType, chunkIndex and distanceScore for each passage. Make query optional." Keep every rule above.

## Integration rules that matter

The agent should follow these. Each one links to the document that holds the details.

**Versioned routes only.** Use `/v1/rag` and `/v1/admin`. The old `/rag/query` and `/rag/retrieve` return `404` on purpose.

**Access key.** An app or website sends `Authorization: Bearer rsk_...` and `x-request-id` on every public request. The key decides the tenant and allows exactly one collection (other ids give `404`). Pages of other websites work only when the key lists their address. Web pages show their key to visitors; that is expected, and deleting the key stops it at once. `x-tenant-id` and `x-user-id` count only when an admin has turned off the setting *Public API needs an access key*; plan for a key. See [Access keys](./user_api_endpoints.md#access-keys-websites-and-cors).

**Check readiness first.** `GET /v1/rag/collections/:collectionId/ready` answers "what can this client do now?". It returns `200` even when something is blocked, so read `capabilities`. A collection in the list may not be searchable yet, and `status: indexing` does not mean search is blocked, because the old index stays readable during a rebuild. With an access key the answer is short (`id`, `status`, `activeVersion`, `capabilities`): enough to enable buttons, but without `blockers` and `warnings`. Show those only when they are present.

**Search versus answer.**

| Call | Use it when | Notes |
| --- | --- | --- |
| `POST .../retrieve` | The app wants the matching passages, or does its own LLM step | Never needs a chat LLM. |
| `POST .../query` | The app wants a written answer grounded in the passages | Needs a chat LLM chosen for the tenant. `sources` holds only the passages given to the LLM. |

**`CHAT_NOT_CONFIGURED`.** A server without a chat LLM is retrieve-only: `capabilities.query` is `false` and `query` returns `503 CHAT_NOT_CONFIGURED`. This is a configuration state, not a failure. It has no `Retry-After`. Do not retry; fall back to `retrieve`, or disable the answer button and explain why. The chat LLM runs outside RAGStation, so do not promise answer speed.

**The chatbot's character is set by the admin.** How `query` answers (role, tone, length, language) follows the collection's system prompt, which an admin sets in the panel (collection page, Chatbot prompt tab; the tenant default is in Chat services). An app cannot read or change it, and there is no per-request prompt: do not try to send one. To shape an answer in the app, change the question or the way the answer is shown, or use `retrieve` with your own chat model. See [The system prompt of answers](./admin_api_endpoints.md#the-system-prompt-of-answers).

**Reranking.** When a collection has a reranker, a source may carry `rerankScore` (0-1) and the response carries `rerank` (`applied`, and a `reason` when it could not run). Show or ignore them, but never treat `applied: false` as an error: the passages are valid, in vector order (fused order with hybrid search). `timings.rerankMs` and a `reranking` stage appear too. See [Reranking](./user_api_endpoints.md#reranking).

**Hybrid search.** When a collection has hybrid search (new collections do by default), a source may carry `keywordRank` and the response carries `keyword` (`applied`, and a `reason` when the keyword search could not run). Show or ignore them, but never treat `applied: false` as an error: the passages are valid, from the vector search. `timings.keywordSearchMs` appears too, next to `searchMs` (the vector search alone). See [Hybrid search](./user_api_endpoints.md#hybrid-search).

**MMR diversity.** A collection can have MMR on (set per collection by an operator or an admin): the over-fetched candidates are re-picked so the first `k` passages are not near-copies of one passage. The response then carries `mmr` (`applied`, `lambda`, `candidates`, `selected`) and `timings.mmrMs` appears. Show or ignore them, but never treat `applied: false` as an error: the passages are valid, in the order they were found. Do not rank the passages yourself by `distanceScore` alone: after the first one they are picked for variety, not for closeness. See [MMR diversity](./user_api_endpoints.md#mmr-diversity).

**Neighbouring passages.** Both `/retrieve` and `/query` do this for a collection with it on (new collections have it by default): the response carries `context`, each passage found merged with the chunks around it, and `neighbours` (`applied`, `window`, `added`); `sources` still lists only the passages found, and `timings.neighboursMs` appears too. `/query` gives `context` to its chat model; an app that calls `/retrieve` with its own model should pass `context` (not `sources`) to it when the response has it, and keep `sources` for the citations. See [Neighbouring passages](./user_api_endpoints.md#neighbouring-passages).

**Stages and timings.** Every retrieve and query response has `timings`; show it instead of measuring in the browser. For a "what is it doing" indicator, send `Accept: text/event-stream`. The response then streams `stage` events and ends with exactly one `result` (the normal body) or `error` (the normal error body, with `status`). Read it with `fetch` and the response reader, not `EventSource`, because the request is a POST. Errors found before the work starts stay plain HTTP errors. See [Request stages and timings](./user_api_endpoints.md#request-stages-and-timings).

**Errors.** Branch on `code`, not on `message`. Show the `requestId`. The classes that need different handling:

- `422 NO_RELEVANT_CONTEXT` and `422 ANSWER_NOT_IN_RETRIEVED_CONTEXT` are normal outcomes. Show "nothing found" (and the sources, if any). Never invent an answer.
- `429 RATE_LIMIT_EXCEEDED` and a `503 MODEL_BACKPRESSURE` that came from a queue carry `Retry-After`. Wait that long. A key's limit is shared by everyone who uses the key. A `503 MODEL_BACKPRESSURE` with no `Retry-After` and no `details` is a vector store that could not be reached: retry with your own backoff.
- `503 COLLECTION_INDEXING`, `404 COLLECTION_NOT_READY`: show a "not ready" state; poll `ready`.
- `EMBEDDING_*` errors block search too. `409 EMBEDDING_DIMENSION_MISMATCH` means the collection needs a reindex. `CHAT_PROVIDER_*` errors affect `query` only; `retrieve` may still work.
- `204` (delete, cancel) has no body; `202` (reindex) starts a job. Do not call `response.json()` on a `204`.

The full list with statuses is in [User API errors](./user_api_endpoints.md) and [openapi.yaml](./openapi.yaml).

**Public data is trimmed.** Do not expect `activePhysicalCollection` or admin-only fields from `/v1/rag`. With an access key, `retrieve` and `query` also leave out the provider, model and service fields. Without a key, `embeddingProvider`, `embeddingModel` and `chatModel` are present; show them in any raw JSON or diagnostics view.

**Pending embedding change.** If `ready.modelAvailability.desiredEmbeddingProvider` or `desiredEmbeddingModel` is present, it is a change that takes effect after the next reindex. Reads keep using the active pair until then.

### Rules for admin tools

Only if the app uses `/v1/admin`:

- Sign-in is always on and cookie-based. On boot call `GET /v1/admin/setup` (`required: true` means no user exists yet: show the first-admin form), then `GET /v1/admin/auth/session`. Use session-derived values for `/v1/admin/**`; never trust user-editable `x-tenant-id` / `x-user-id` there. Sessions, roles and action tokens: [admin_auth.md](./admin_auth.md).
- Fetch `POST /v1/admin/auth/action-token` just before each mutating request (not for validation-only calls). A token is single-use.
- Roles: `viewer` reads, `operator` changes collections and documents, `admin` also deletes, and manages services, access keys, users and settings. Hide actions the role cannot use.
- Create forms: load `GET /v1/admin/config/defaults` and `GET /v1/admin/models`; do not hard-code defaults. Collections have no `chatModel` and no source path. Documents are uploaded (`.../files`); an upload leaves `indexState.documentsChanged` true and needs a reindex, a delete does not.
- Validate before an expensive save. If validation says `impact.reindexRequired`, offer a reindex.
- Progress comes from the server: `job.progress` and `queuePosition` from `GET /v1/admin/jobs/:jobId`, the stage timeline from `.../events`. Poll every 2 to 5 seconds, and stop when the job is terminal.
- Cancel only queued or running jobs; delete only finished ones. Treat `nextCursor` as opaque.
- Audit log filters (`collectionId`, `operation`, `accessKeyId`, `status`, `channel`) can be repeated; every row answers `channel` (`mcp`, `website`, `app` or `null`).

Fields and endpoints: [admin_api_endpoints.md](./admin_api_endpoints.md).

### A minimal client

```ts
async function api<T>(path: string, init: RequestInit = {}): Promise<T | void> {
  const res = await fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${accessKey}`,
      "x-request-id": crypto.randomUUID(),
      ...init.headers,
    },
  });
  if (res.status === 204) return;
  const body = await res.json();
  if (!res.ok) throw body; // { error, code, message, status, requestId?, details? }
  return body as T;
}
```

One shared client like this beats `fetch` calls spread over the code. An admin tool does not send the key: it relies on the session cookie (`credentials: "same-origin"`) and adds the action token header.

## Acceptance checklist

Use this to review what the agent built.

Contract:

- Only `/v1/rag` and `/v1/admin` are called.
- `Authorization: Bearer <key>` and `x-request-id` go on every public request.
- Search and answer buttons follow `ready.capabilities`, not `status`.
- A server without a chat LLM works: answers are explained as unavailable and `retrieve` still works.
- `query.sources` is not shown as the full evidence set.
- Nothing is invented: no endpoints, no fields, no `activePhysicalCollection`.

States and errors:

- Empty, loading, blocked, in-progress and rate-limited states exist.
- `blockers`, `warnings` and `recommendedActions` from the server are shown as given.
- `NO_RELEVANT_CONTEXT`, `ANSWER_NOT_IN_RETRIEVED_CONTEXT`, `CHAT_NOT_CONFIGURED`, `COLLECTION_INDEXING`, `EMBEDDING_*`, `429` and `MODEL_BACKPRESSURE` each give their own message.
- `Retry-After` is honored, and `requestId` is shown.
- `204` responses are not parsed as JSON.
- The `X-RateLimit-*` headers are read if the UI shows limits.

Admin tools only:

- Auth bootstraps from `/setup` and `/auth/session`; unauthenticated users go to a login view; tenant and user come from the session.
- The action token is fetched just in time and only on mutating routes.
- The UI follows the role.
- Create forms use the server's defaults and model lists; the upload flow shows `rejected` files and offers a reindex after an upload.
- Job progress, `queuePosition`, the event timeline, the physical collection list and the audit log come from their endpoints; polling stops when the job ends.

Quality:

- A small shared API client, clear user-facing messages for degraded states, and a README for running the app.
