# Roadmap: planned features

What we plan to build next, roughly in order of priority. There are no dates: a feature ships when it is ready, and each release lists what it added in [CHANGELOG.md](../CHANGELOG.md). Ideas and requests are welcome as [GitHub issues](https://github.com/kmkarakaya/ragstation/issues).

## Next

- **MCP server.** Use your collections from AI assistants such as Claude Desktop, Claude Code and Cursor: list collections and search them as MCP tools, signed in with a collection access key.
- **JSON and JSON Lines.** One record per document, with a mapping that says which field is the text, which is the id and which become metadata. Today a collection reads the formats in [README, Level 2](../README.md#level-2--search-your-own-documents).
- **Scanned documents (OCR).** Text recognition for PDFs and images without a text layer. Today such a PDF gives a `FILE_HAS_NO_TEXT` warning and nothing of it is searchable.
- **More rerankers.** A built-in reranker is shipped (a multilingual cross-encoder, switched on per collection), and admins can add their own transformers.js-compatible reranker and embedding models from Hugging Face (Retrieval models). Planned next: rerank through an external service (an OpenAI-compatible or Cohere/Jina-style rerank API).
- **Better search results.** Each change will be measured with the evaluation tool below before it becomes a default. In this order (hybrid search and neighbouring passages have shipped: [Hybrid search](./user_api_endpoints.md#hybrid-search), [Neighbouring passages](./user_api_endpoints.md#neighbouring-passages)):
  1. **More varied passages.** Maximal Marginal Relevance over the candidates already fetched, so the first k are not near copies from one section.
  2. **Filter by metadata.** For example by file or document type (a Chroma `where` filter in the request).
- **Query rewriting (opt-in, per collection).** The chat LLM rewrites the question into a few variants (multi-query) or a hypothetical answer (HyDE) and all are searched. Only with a chat service, and one more LLM call per question (time, load), so off by default.
- **Context for each passage at indexing time (contextual retrieval).** The chat LLM writes a short intro per chunk saying where it is in the document and what it is about, embedded with the chunk. Effective, but with a local LLM indexing a large collection would take hours; today's chunk titles (file name, sheet, section) are the cheap version.
- **Evaluation on your own documents.** `npm run eval` exists today for the built-in test corpus (a fictional handbook in every format, 65 questions in `test/eval/questions.json`, the built-in model). Planned, after 0.4.0: in the admin panel, pick a collection and write a few questions with the file that answers each (or let the chat LLM draw them from the documents); RAGStation then compares retrieval models and reranker settings on them side by side (how often the right passage was found, how often "no answer" was right, how long a search took) and shows which setting suits that collection best. The 10-question test after adding a retrieval model is too small for this: on the test corpus it once removed a prefix that the 65-question eval showed was better.
- **EPUB e-books.** Index `.epub` files chapter by chapter in reading order, with the headings as `section`, like DOCX and HTML. A contributor has a working version; a pull request is expected ([#1](https://github.com/kmkarakaya/ragstation/issues/1)).
- **Upload progress.** In the Documents tab, one progress bar for the whole upload and one per file, with each file's result (done, or why it was refused). A contributor has a working version; a pull request is expected ([#2](https://github.com/kmkarakaya/ragstation/issues/2)).
- **More vector databases.** Chroma stays the default; a server will be able to use pgvector, Qdrant or Weaviate instead, in that order, one database per pull request. Each is reached through LangChain's own package for it. One database per server, chosen in `.env`; changing it means re-indexing the collections, and `docker compose up -d` keeps starting Chroma with the sample collection. The groundwork is done ([architecture.md](./architecture.md#vector-store-adapter)); a contributor has offered to write the adapters ([#7](https://github.com/kmkarakaya/ragstation/pull/7)).

## Later

- **Help with the distance threshold.** The default threshold (1.2) is loose: in `npm run eval` the right passages are at most 0.7 away, but questions with no answer in the documents also get results (0.4 to 0.9 away), so the threshold rejects nothing; other embedding models need another value, and a threshold that is too strict returns nothing. Responses already report what the threshold removed (`thresholdLeftOut`, `nearestLeftOutDistance`). Planned: a default per model or a filter relative to the best match.
- **Embedding models only.** Ollama lists chat models next to embedding models, and a chat model fails only when indexing starts. Where a service says what a model is, the panel will show embedding models first and refuse a chat model when the collection is created. The other way round, refusing an embedding-only model as the chat model (without any one provider's own API), is an idea from [#7](https://github.com/kmkarakaya/ragstation/pull/7) whose design will be agreed in an issue first.
- **Defaults for new collections: embedding model and reranker.** Today a new collection that names no embedding uses the built-in model, with no reranker. An admin will be able to choose both defaults for new collections, as for chunking and hybrid search today. An idea from [#7](https://github.com/kmkarakaya/ragstation/pull/7); the design will be agreed in an issue first.
- **Company certificates.** Networks that inspect encrypted traffic use their own certificate authority. Planned: a documented way to trust a company's certificate bundle for model downloads and service calls. An idea from [#7](https://github.com/kmkarakaya/ragstation/pull/7); the design will be agreed in an issue first.
- **Try search settings in the Playground.** Change K and the reranker settings (on/off, candidates, minimum score) for one try, then save the values that worked to the collection; only for signed-in panel users, so apps cannot make the server download a model or rerank more. Today: change them in Settings (they apply at once), then search again.
- **A Windows app without Docker.** One installer for people who do not want Docker Desktop (WSL2, memory). Not now: it would bundle the Node.js server, onnxruntime and Chroma, and needs code signing (otherwise Windows SmartScreen warns), its own updates and a second platform to test next to Docker ([#4](https://github.com/kmkarakaya/ragstation/issues/4)).
- **A real end-to-end readiness check.** An optional test search (and answer) through the whole pipeline, beyond today's cheap checks of each part.
- **Metrics.** A `GET /metrics` endpoint (Prometheus format), and the OpenAPI description served by the server and checked against its routes.
- **Clearer embedding services list.** For each service, which collections use it now and which will use it after their next re-index.
- **Clearer storage errors.** Partly done: at start-up the registry and the keyword index are checked, and a process that cannot write them stops with a message naming the file and what to check ([operations.md](./operations.md#documents-on-disk)). Still planned: an *index job's* error naming the store that failed when a file turns unwritable while the server runs (a folder synced by OneDrive, a folder removed while the stack was running, Windows' Controlled folder access blocking Docker), and the same for Chroma's `chroma_data/`.
- **File names from older Windows tools.** Some Windows command-line tools send file names in the Windows code page instead of UTF-8, so non-English letters arrive broken. These names will be refused with a clear message, or converted.

## Project health

- Review Dependabot's weekly update pull requests (npm, CI actions, Docker); the major upgrades zod 4 and Tailwind CSS 4 are done.
- Add a linter to the CI checks.
- A "Known limitations" section in the README.

## Not planned

Some things are left out on purpose:

- **Conversation history in `/query`.** Each question is answered on its own; RAGStation keeps no conversations. An app that needs follow-up questions keeps the conversation itself and calls `/retrieve` with its own chat model.
- **A system prompt chosen per request.** The character of a collection's chatbot is set by its admin (collection prompt, tenant default), never by a caller, so an access-key client cannot change what the model is told.
- **Several organisations on one server.** One server is one organisation, and its admin is the server's owner. Run one server per organisation.
- **Single sign-on, two-factor sign-in and password reset by e-mail.** Not for now. A lost password is reset on the server with `npm run admin:reset-password`.
- **Installing databases or models from the admin panel.** The panel never touches the machine: no setup page that installs services, and no container with access to the Docker socket, which is close to administrator rights on the host. `docker compose up -d` always starts with a working database and the sample collection ([design principles](../CONTRIBUTING.md#design-principles)).
- **Several vector databases on one server, or moving a collection to another one.** One database per server, chosen in `.env`, plus a re-index after a change covers the need with far less code to maintain.
- **Vector databases without a LangChain JS package of their own** (for example Milvus or LanceDB). Every supported database is lasting work: a CI container, updates, and every retrieval feature working on it. So only databases with a standalone package that LangChain maintains are added; Chroma, which has none, is the one exception.
- **Model catalogs to choose from.** Lists of recommended embedding, chat or rerank models go out of date. Admins add any transformers.js-compatible embedding model or reranker from Hugging Face under [Retrieval models](./admin_api_endpoints.md#retrieval-models), and each chat or embedding service lists its own models.
- **Changing the port or the Chroma address in the admin panel.** These are machine settings and stay in `.env` (see [configuration.md](configuration.md)).
