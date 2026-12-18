# Roadmap: planned features

What we plan to build, in three parts: what comes next, what comes later, and what is left out on purpose. Within each group the items are roughly in order of priority. There are no dates: a feature ships when it is ready, and each release lists what it added in [CHANGELOG.md](../CHANGELOG.md). Ideas and requests are welcome as [GitHub issues](https://github.com/kmkarakaya/ragstation/issues).

An item here says what we want, not how it will be built. Before you write code for one, open an issue and agree on its design with the maintainer ([CONTRIBUTING.md](../CONTRIBUTING.md#before-you-start)); a pull request without that agreement may not be merged. A feature leaves this page when it ships; its release entry is its new home.

## Next

### Search quality

- **Evaluation on your own documents.** `npm run eval` exists today for the built-in test corpus (a fictional handbook in every format, 73 questions in `test/eval/questions.json`, the built-in model). Planned: in the admin panel, pick a collection and write a few questions with the file that answers each (or let the chat LLM draw them from the documents); RAGStation then compares retrieval models and reranker settings on them side by side (how often the right passage was found, how often "no answer" was right, how long a search took) and shows which setting suits that collection best. The 10-question test after adding a retrieval model is too small for this: on the test corpus it once removed a prefix that the 65-question eval showed was better. First in this list because every search change below is measured with it.
- **Help with the distance threshold.** The default threshold (1.2) is loose: in `npm run eval` the right passages are at most 0.7 away, but questions with no answer in the documents also get results (0.4 to 0.9 away), so the threshold rejects nothing; other embedding models need another value, and a threshold that is too strict returns nothing. With nothing rejected, `/query` gives the chat model passages even when the documents hold no answer. Responses already report what the threshold removed (`thresholdLeftOut`, `nearestLeftOutDistance`). Planned: a default per model or a filter relative to the best match.
- **Better search results.** Each change will be measured with the evaluation tool above before it becomes a default. In this order (hybrid search and neighbouring passages have shipped: [Hybrid search](./user_api_endpoints.md#hybrid-search), [Neighbouring passages](./user_api_endpoints.md#neighbouring-passages)):
  1. **More varied passages.** Maximal Marginal Relevance over the candidates already fetched, so the first k are not near copies from one section.
  2. **Filter by metadata.** For example by file or document type (a Chroma `where` filter in the request).
  3. **Keyword search that understands word endings.** Hybrid search matches words of 3 or more letters as prefixes today, so "sözleşmesinde" is not found from "sözleşme" when the word in the question is the longer one. A stemmer or a trigram index for languages with many suffixes, such as Turkish. Options discussed (design not agreed yet): port the rules of Zemberek's rule-based `ZemberekStemmer` to JS and stem in `normalizeForKeywords` (both the index write and the query go through it, so one place changes; no new dependency or service; over-stemming is the risk, so prefix matching stays as a fallback on the stemmed token); or run Zemberek itself as a sidecar (best quality, but a JRE and a new service, against the "no new service" reasoning in [architecture.md](./architecture.md#hybrid-search)). A trigram index does not fix the stated failure: the body would still have to contain the whole query token. There is no ready Turkish stemmer on npm. Whichever is chosen, it is measured with the evaluation tool before it becomes a default.
- **More rerankers.** A built-in reranker is shipped (a multilingual cross-encoder, switched on per collection), and admins can add their own transformers.js-compatible reranker and embedding models from Hugging Face (Retrieval models). Planned next: rerank through an external service (an OpenAI-compatible or Cohere/Jina-style rerank API).
- **Search several collections at once.** One request searches a few collections and merges their results by rank (reciprocal rank fusion), for "all of our documents" without one large collection. An access key belongs to one collection today, so the first design question is how a client is allowed to do this.
- **Query rewriting (opt-in, per collection).** The chat LLM rewrites the question into a few variants (multi-query) or a hypothetical answer (HyDE) and all are searched. Only with a chat service, and one more LLM call per question (time, load), so off by default.
- **Sources for each sentence of an answer.** `/query` answers name the passages behind each sentence, and a sentence that no passage supports is marked, so a reader sees what the answer rests on. How it is checked, and what it costs in time, will be measured before it becomes a default.
- **Context for each passage at indexing time (contextual retrieval).** The chat LLM writes a short intro per chunk saying where it is in the document and what it is about, embedded with the chunk. Effective, but with a local LLM indexing a large collection would take hours; today's chunk titles (file name, sheet, section) are the cheap version.

### Documents

- **JSON and JSON Lines.** One record per document, with a mapping that says which field is the text, which is the id and which become metadata. Today a collection reads the formats in [README, Level 2](../README.md#level-2--search-your-own-documents).

### Apps and assistants

- **MCP server.** Use your collections from AI assistants such as Claude Desktop, Claude Code and Cursor: list collections and search them as MCP tools, signed in with a collection access key.

## Later

### Documents

- **Tables and headings in PDFs.** A PDF is read as the text of its pages today. Planned: tables read as groups of rows, like CSV and XLSX, and headings kept as `section`, like DOCX and HTML. A change in how files become chunks, so collections will show that a re-index improves them.
- **Search images by what they show.** The built-in embedding model (EmbeddingGemma 2) also embeds images; RAGStation downloads and uses only its text part today. With its image encoder, photos, charts and diagrams that contain no text could be found by meaning ("the photo of the red car"). This adds to OCR, it does not replace it: an image vector gives no text, so keyword search, snippets, the reranker and the chat model in `/query` get nothing from it, and it works only with an embedding model that takes images. Design not agreed yet.
- **File names from older Windows tools.** Some Windows command-line tools send file names in the Windows code page instead of UTF-8, so non-English letters arrive broken. These names will be refused with a clear message, or converted.

### Admin panel

- **Try search settings in the Playground.** Change K and the reranker settings (on/off, candidates, minimum score) for one try, then save the values that worked to the collection; only for signed-in panel users, so apps cannot make the server download a model or rerank more. Today: change them in Settings (they apply at once), then search again.
- **Embedding models only.** Ollama lists chat models next to embedding models, and a chat model fails only when indexing starts. Where a service says what a model is, the panel will show embedding models first and refuse a chat model when the collection is created. The other way round, refusing an embedding-only model as the chat model (without any one provider's own API), is an idea from [#7](https://github.com/kmkarakaya/ragstation/pull/7).
- **Defaults for new collections: embedding model and reranker.** Today a new collection that names no embedding uses the built-in model, with no reranker. An admin will be able to choose both defaults for new collections, as for chunking and hybrid search today. An idea from [#7](https://github.com/kmkarakaya/ragstation/pull/7).
- **Clearer embedding services list.** For each service, which collections use it now and which will use it after their next re-index.

### Operations

- **Clearer storage errors.** Partly done: at start-up the registry and the keyword index are checked, and a process that cannot write them stops with a message naming the file and what to check ([operations.md](./operations.md#documents-on-disk)). Still planned: an *index job's* error naming the store that failed when a file turns unwritable while the server runs (a folder synced by OneDrive, a folder removed while the stack was running, Windows' Controlled folder access blocking Docker), and the same for the vector database's data folder (`chroma_data/`, or `pgvector_data/`, `qdrant_data/`, `weaviate_data/`).
- **A real end-to-end readiness check.** An optional test search (and answer) through the whole pipeline, beyond today's cheap checks of each part.
- **Metrics.** A `GET /metrics` endpoint (Prometheus format), and the OpenAPI description served by the server and checked against its routes.
- **Company certificates.** Networks that inspect encrypted traffic use their own certificate authority. Planned: a documented way to trust a company's certificate bundle for model downloads and service calls. An idea from [#7](https://github.com/kmkarakaya/ragstation/pull/7).
- **A Windows app without Docker.** One installer for people who do not want Docker Desktop (WSL2, memory). Not now: it would bundle the Node.js server, onnxruntime and Chroma, and needs code signing (otherwise Windows SmartScreen warns), its own updates and a second platform to test next to Docker ([#4](https://github.com/kmkarakaya/ragstation/issues/4)).

## Project health

- Review Dependabot's weekly update pull requests (npm, CI actions, Docker); the major upgrades zod 4 and Tailwind CSS 4 are done.
- Add a linter to the CI checks.
- A "Known limitations" section in the README.

## Not planned

Some things are left out on purpose:

- **A chat model inside RAGStation** (in-process inference of a language model: bundled with the server, or run in it the way the embedding model runs). Answer generation stays an outside service: the admin adds any OpenAI-compatible chat API in the panel ([architecture.md](./architecture.md#54-generation-layer)). The reasons: RAGStation is a local RAG server that is easy to install and run, and it runs in Docker on a CPU and modest RAM (`docker compose up -d` and nothing else); a model that writes text would change those hardware needs completely and give a different result on every machine, add dependencies and maintenance, and bring little in practice, because organisations already run their own LLM service and good local servers exist (Ollama, vLLM, oMLX and others) that speak the same OpenAI-compatible API RAGStation already calls. What *does* run inside the server is what retrieval needs and needs no service afterwards — the embedding model, the reranker, the models added under [Retrieval models](./admin_api_endpoints.md#retrieval-models) and OCR ([README, Features](../README.md#features)). A request for in-process inference is [#58](https://github.com/kmkarakaya/ragstation/issues/58).
- **Conversation history in `/query`.** Each question is answered on its own; RAGStation keeps no conversations. An app that needs follow-up questions keeps the conversation itself and calls `/retrieve` with its own chat model.
- **A system prompt chosen per request.** The character of a collection's chatbot is set by its admin (collection prompt, tenant default), never by a caller, so an access-key client cannot change what the model is told.
- **GraphRAG and agent loops inside the server.** Each question would take several LLM calls, and the server stays retrieval first. An app or an AI assistant that wants an agent loop runs it itself over `/retrieve` (and, once it ships, the MCP server).
- **Several organisations on one server.** One server is one organisation, and its admin is the server's owner. Run one server per organisation.
- **Single sign-on, two-factor sign-in and password reset by e-mail.** Not for now. A lost password is reset on the server with `npm run admin:reset-password`.
- **Installing databases or models from the admin panel.** The panel never touches the machine: no setup page that installs services, and no container with access to the Docker socket, which is close to administrator rights on the host. `docker compose up -d` always starts with a working database and the sample collection ([design principles](../CONTRIBUTING.md#design-principles)).
- **Several vector databases on one server, or moving a collection to another one.** One database per server, chosen in `.env`, plus a re-index after a change covers the need with far less code to maintain.
- **Vector databases without a LangChain JS package of their own** (for example Milvus or LanceDB). Every supported database is lasting work: a CI container, updates, and every retrieval feature working on it. So only databases with a standalone package that LangChain maintains are added; Chroma, which has none, is the one exception. The databases added so far are Chroma (the default, which `docker compose up -d` starts) and pgvector, Qdrant and Weaviate (pull requests [#62](https://github.com/kmkarakaya/ragstation/pull/62), [#63](https://github.com/kmkarakaya/ragstation/pull/63) and [#64](https://github.com/kmkarakaya/ragstation/pull/64)): one per server, chosen in `.env`, each through LangChain's own package for it ([configuration.md](./configuration.md#the-vector-database), [architecture.md](./architecture.md#vector-store-adapter)). What each release added is in [CHANGELOG.md](../CHANGELOG.md).
- **Model catalogs to choose from.** Lists of recommended embedding, chat or rerank models go out of date. Admins add any transformers.js-compatible embedding model or reranker from Hugging Face under [Retrieval models](./admin_api_endpoints.md#retrieval-models), and each chat or embedding service lists its own models.
- **Changing the port or the vector database address in the admin panel.** These are machine settings and stay in `.env` (see [configuration.md](configuration.md)).
