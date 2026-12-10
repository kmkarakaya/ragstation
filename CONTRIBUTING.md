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

- a new dependency, service, database or provider
- a change to Docker or `docker-compose.yml`
- a change to sign-in, roles or other auth code
- a change to the database schema
- a new environment variable
- any work longer than about 500 lines

This saves you from building something that cannot be merged.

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

## Project rules

[CLAUDE.md](CLAUDE.md) has the full rules and conventions. They are written for AI agents, but humans follow them too. The short version:

- Relative imports in TypeScript end in `.js` (ESM with NodeNext).
- Request bodies and config are checked with zod 4 strict schemas (`z.strictObject({...})`, `z.url()`).
- Errors are `HttpError` (or `RagQueryError`). A new error code is added to the `ApiErrorCode` union.
- Every registry query is scoped to the tenant.
- `.env` is for machine settings only (port, paths). Everything else is a setting in the admin panel. Do not add environment variables for anything else.
- An API change updates `docs/openapi.yaml` and the endpoint document (`docs/user_api_endpoints.md` or `docs/admin_api_endpoints.md`).
- A change to how files are read or chunked bumps `INDEX_FORMAT_VERSION` and needs an `npm run eval` run.
- Every fact has one home in the docs. The table in the "Docs & knowledge graph" section of CLAUDE.md says which document to update for which change.

## Tests

- Add a test for new behavior.
- Do not delete existing tests or make them weaker without a reason. If you change a test, say why in the pull request.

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
