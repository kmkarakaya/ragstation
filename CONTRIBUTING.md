# Contributing to RAGStation

Thank you for helping. This page tells you how to contribute and what to check before you open a pull request.

## Ways to contribute

- **Report a bug.** Open an issue with the bug report form.
- **Suggest a feature.** Open an issue with the feature request form.
- **Ask a question.** Open an issue with the question form.
- **Improve the docs.** Fix a typo, a command or an unclear sentence.
- **Fix a bug or build a feature.** Open a pull request (see below).
- **Report a security problem.** Never in a public issue; see [Security issues](#security-issues).

## Before you start

Small fixes can go straight to a pull request: a typo, a docs fix, a clear bug with a small change.

For these changes, open an issue first and wait for a yes from the maintainer:

- a feature from the [roadmap](docs/roadmap.md): agree on its design in the issue before you write code
- a new dependency, service, database or provider
- a change to Docker or `docker-compose.yml`
- a change to sign-in, roles or other auth code
- a change to the database schema
- a new environment variable
- any work longer than about 500 lines

This saves you from building something that cannot be merged.

What happens after you open that issue: the maintainer answers it. When you offered a pull request in the issue, the answer is a yes or a no, with the guidance that goes with it — the design question to settle, the smaller change that would fit, or the reason it is not planned ([roadmap, Not planned](docs/roadmap.md#not-planned)). Then open the pull request.

Read these before larger work:

- [docs/roadmap.md](docs/roadmap.md): what is planned, and under "Not planned" what is left out on purpose.
- [docs/architecture.md](docs/architecture.md): how RAGStation is built and why, for example [how to add another vector database](docs/architecture.md#vector-store-adapter).
- The [design principles](#design-principles) below.
- The "Docs & knowledge graph" table in [CLAUDE.md](CLAUDE.md): which document to update for which change.

## Development setup

The steps are in [Developing locally](README.md#developing-locally) in the README. In short: Node 22.9 or newer, Chroma from Docker, then `npm install` and `npm run dev`.

## Checks before a pull request

Run these and fix what fails:

- `npm run typecheck`
- `npm run typecheck:test`
- `npm test`
- `npm run test:integration`, when Chroma is running (`docker compose up -d chroma`)
- `npm run build:admin-css`, when you changed Tailwind classes in `admin/` (the built CSS is committed; CI fails when it is stale)
- `npm run eval`, when you changed how files are read, chunked or retrieved. Run it before and after, and write both sets of numbers in the pull request.
- `npm run eval:ocr`, when you changed OCR: it measures the character and word error rate of the scanned pages of [test/ocr-eval/](test/ocr-eval/) under each language setting, and takes no options.

## The CHANGELOG entry

A change users can see adds one entry of its own under `## Unreleased` in [CHANGELOG.md](CHANGELOG.md): a bullet that says what changed and, when updating needs something done, that too.

Leave the summary paragraph at the top of `## Unreleased` as it is. The maintainer writes it when the version is cut ([RELEASING.md](RELEASING.md)), so two pull requests do not edit the same line and collide.

## Design principles

These are decisions the project has made. They decide what fits RAGStation. A pull request that goes against one of them needs an issue and a yes from the maintainer first.

### What RAGStation is

- **A backend first of all.** Our main work is the backend and its `/v1` API, which people use in their own projects. The admin panel, the MCP server, the chat widget and the code samples are there to help them, and are built on that same API: anyone should be able to write a better panel or MCP server than ours with the API alone. What is not in the API exists nowhere else either (see [API first](#how-it-is-built)).
- **Retrieval first.** RAGStation finds the evidence in your documents (`/retrieve`). Answering with a chat model (`/query`) is optional. The chat model runs outside RAGStation — it is never bundled with, or run inside, the server — so its limits are stated honestly, never promised away. Why, and what does run inside: [roadmap, Not planned](docs/roadmap.md#not-planned).
- **One server, one organisation.** The admin is the server's owner. Several organisations run several servers.
- **No conversation history.** Each `/query` question is answered on its own and RAGStation stores no conversations. An app that needs follow-up questions keeps the conversation itself.
- **A product others install.** Nothing depends on one machine: no absolute paths in the registry, no tests against a particular LLM server.

### How it is built

- **API first.** Every feature is built in the backend and offered by the API (`/v1`) first, documented in `docs/openapi.yaml`. Everything else rests on that API: the admin panel, the MCP server, the chat widget and code samples, and any add-on that comes later.
  - An add-on offers only what the API already offers, through the same backend operation. It has no feature and no logic of its own; otherwise the same work gets written several times and the copies drift apart.
  - When the API lacks something an add-on needs, add it to the backend and the API first. There are no interim solutions inside the add-on, and a pull request that brings one is not merged.
  - An MCP tool needs an endpoint under `/v1/rag` that does the same work. Describing the tool under `/v1/rag/mcp` is not enough.
  - The admin panel reads capabilities, settings, limits and allowed values from the API and keeps no copies of its own.
- **LangChain first.** RAGStation reaches external systems through LangChain's standard classes: vector store (`VectorStore`), embeddings (`Embeddings`), chat model, rerankers (`BaseDocumentCompressor`), retrievers (`BaseRetriever`) and document readers (`BaseDocumentLoader`). This is what lets one component be swapped for another later.
  - Use a package LangChain maintains. `@langchain/community` is sunset and is not installed: do not add it back.
  - When LangChain's ready-made class does not fit, write your own class on the same LangChain base class, and write the reason in `docs/architecture.md`.
  - When LangChain offers no operation at all (for example creating a collection in the vector database), the provider's own client may be used, but only inside that provider's one adapter file, never spread through the code.
- **No provider lock-in.** Embedding and chat services are any OpenAI-compatible API that an admin adds in the panel. No code for one embedding or chat provider's own API (for example Ollama's). The built-in embedding model and reranker run inside RAGStation and need no outside service after their one-time download.

### Settings and setup

- **Two places for settings.** `.env` holds only the machine's settings: port, paths, the vector database and its address. Everything else is a setting in the admin panel, stored in the registry. There is no config file.
- **Settings apply at once.** A setting, a service or a model changed in the panel (or through `/v1/admin`) takes effect immediately. No restart of the server or of Docker.
- **No service keys in `.env`.** Service API keys are entered in the panel, stored in the registry and never returned by the API.
- **One password is allowed in `.env`: the vector database's.** Which database a server keeps its vectors in, and where it is, is part of the machine — `RAG_VECTOR_STORE=pgvector` with `RAG_PGVECTOR_URL=postgres://user:password@host:5432/ragstation`, next to `RAG_CHROMA_URL` — so the connection string carries the database user and password like any connection string does. The rule is about AI service keys, not about the machine's own databases: a service key is a per-organisation secret entered in the panel, a database address belongs to whoever runs the server. Nothing echoes the password back: `GET /ready` shows the address without it, and `.env` is gitignored (only [.env.example](.env.example), with placeholders, is committed). See [configuration.md](docs/configuration.md#the-vector-database).
- **No setup wizard and no onboarding script.** On the first start the server prints a one-time setup code in its log; the first admin is created with it in the panel. Services, models and access keys are added in the panel afterwards.
- **The panel never touches the machine.** It does not write `.env`, does not control Docker and has no access to the Docker socket. A machine setting is changed by whoever runs the server, followed by a restart.
- **One command to run.** `docker compose up -d` always gives a working server with the sample collection, with no other service to install.

### Security

- **Sign-in is always on.** There is no mode without sign-in.
- **The public API needs an access key** by default (the setting `requireAccessKey`).
- **No arbitrary server paths.** A collection's documents are uploaded into its own folder; the only other source is a read-only subfolder of the one root the machine owner shares, picked by an admin.

## Project rules

[CLAUDE.md](CLAUDE.md) has the full rules and conventions. They are written for AI agents, but humans follow them too. The short version:

- Relative imports in TypeScript end in `.js` (ESM with NodeNext).
- Request bodies and config are checked with zod 4 strict schemas (`z.strictObject({...})`, `z.url()`).
- Errors are `HttpError` (or `RagQueryError`). A new error code is added to the `ApiErrorCode` union.
- Every registry query is scoped to the tenant.
- `.env` is for machine settings only (see [Design principles](#design-principles)). Do not add environment variables for anything else.
- An API change updates `docs/openapi.yaml` and the endpoint document (`docs/user_api_endpoints.md` or `docs/admin_api_endpoints.md`).
- A change to how files are read or chunked for the same settings bumps `INDEX_FORMAT_VERSION` and needs an `npm run eval` run. A setting-dependent reading change (OCR, for example) must instead become part of the index snapshot and fingerprint so collections that do not use it are not rebuilt.
- Every fact has one home in the docs. The table in the "Docs & knowledge graph" section of CLAUDE.md says which document to update for which change.

## Tests

- Add a test for new behavior.
- Do not delete existing tests or make them weaker without a reason. If you change a test, say why in the pull request.
- A test never writes into the repository's own `data/` folder. A test that needs a collection's documents takes its runtime config from `makeTestRuntimeConfig()` in [test/helpers/collections.ts](test/helpers/collections.ts): its project root, uploads folder and registry are one temp folder, removed after the suite, failure or not. `npm test` and `npm run test:integration` run through [scripts/testRun.ts](scripts/testRun.ts), which lists `data/collections` before and after the suite and fails, naming what it lists, when a folder appeared during the run.

## Pull request process

1. Fork the repository and create a branch.
2. Make one focused change. Unrelated changes belong in another pull request.
3. Open the pull request and fill in the template.
4. Give the title the commit style of this repository, for example `feat(rag): ...`, `fix(admin): ...` or `docs: ...`. The pull request is squash-merged, and this title becomes the commit title.
5. Leave "Allow edits by maintainers" on.

What to expect:

- On your first contribution, CI waits for the maintainer to approve the run.
- The check that must pass is `ci-ok`.
- Every review conversation must be resolved before merging, including comments from code scanning.
- The maintainer looks first at the files that can do harm: `.github/`, `package.json` and `package-lock.json`, Docker files, changes to existing tests, and `CLAUDE.md` / `AGENTS.md`.
- The pull request is merged with squash and merge.

## AI-assisted contributions

You may use AI tools. You are responsible for the result: that it is correct, that you may contribute it under the license, that it is safe, and that it has tests.

- Never paste secrets (keys, passwords, tokens) into an AI tool or into a pull request.
- Do not change agent instruction files (`CLAUDE.md`, `AGENTS.md`) without a reason that you explain.
- AI agents working in this repository read `CLAUDE.md` first.

## Security issues

Do not write a security problem in a public issue. Report it privately, as [SECURITY.md](SECURITY.md) describes.

## License

RAGStation is licensed under [Apache-2.0](LICENSE). By the license (section 5), a contribution you submit is under the same license. There is no CLA to sign.

- Contribute only code that you have the right to contribute.
- If you bring in third-party code or a model, name it and its license in the pull request.

## Code of Conduct

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
