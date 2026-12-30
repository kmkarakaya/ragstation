# RAGStation Documentation

This folder is the reference for running RAGStation and for building apps on its API. New here? Start with the step-by-step guide in the [project README](../README.md).

RAGStation is first of all a backend, and this API is how you use it in your own projects. The admin panel and the MCP server rest on it and may offer nothing the API lacks (three MCP tools still do; their endpoints are being added), so a project can use RAGStation without either ([the rule](./architecture.md#everything-rests-on-the-api)).

## What each document is for

Running and configuring the server:

- [configuration.md](./configuration.md): the two places for settings (`.env` for the machine, the admin panel for the rest), every setting with its default, and where removed settings went.
- [admin_auth.md](./admin_auth.md): sign-in (always on), the setup code, users, roles, sessions and action tokens.
- [concurrency.md](./concurrency.md): many collections, users and jobs on one server. What is guaranteed, what you can observe, measured numbers and limits.
- [operations.md](./operations.md): readiness, rate limits, timings, index lifecycle and cleanup, scripts.
- [architecture.md](./architecture.md): how the pieces fit together.

Using the API:

- [building_with_ai.md](./building_with_ai.md): the fastest way to put a collection into an app, what to give an AI coding agent, a copy-paste prompt, the rules a client must follow and an acceptance checklist.
- [user_api_endpoints.md](./user_api_endpoints.md): the public `/v1/rag` API for people: access keys, readiness, retrieve, query, the MCP server for AI assistants, errors.
- [admin_api_endpoints.md](./admin_api_endpoints.md): the admin `/v1/admin` API: collections, documents, jobs, services, settings, users.
- [http_workflows.md](./http_workflows.md): step-by-step curl and PowerShell examples.
- [openapi.yaml](./openapi.yaml): the machine-readable contract, which the running server also answers at `GET /openapi.yaml`. When anything else disagrees with it, fix the other file.

Releases and plans:

- [CHANGELOG.md](../CHANGELOG.md): what each release changed and what to do when you update.
- [roadmap.md](./roadmap.md): the features we plan next, and what is not planned.

## Reading order

1. [operations.md](./operations.md) and [configuration.md](./configuration.md) if you run the server.
2. [user_api_endpoints.md](./user_api_endpoints.md), then [http_workflows.md](./http_workflows.md), if you build an app on the public API.
3. [building_with_ai.md](./building_with_ai.md) if a coding agent will write the app.
4. [admin_api_endpoints.md](./admin_api_endpoints.md) and [admin_auth.md](./admin_auth.md) if the app manages collections, documents or jobs.
5. [openapi.yaml](./openapi.yaml) as the final contract.

## Integration in five lines

- Use only versioned routes under `/v1/rag` and `/v1/admin`; the old routes return `404`.
- Public `/v1/rag` calls send `Authorization: Bearer rsk_...` (a collection access key from the admin panel's **Access keys** tab) and `x-request-id`. `x-tenant-id` and `x-user-id` count only while an admin has turned off the key requirement. Admin UIs derive those values from the active session instead of sending them.
- `GET /v1/rag/collections/:collectionId/ready` is the gate for search and answer buttons; it can return `200` while an action is blocked, so read `capabilities`.
- `retrieve` returns passages. `query` writes an answer and needs a chat LLM; without one it returns `503 CHAT_NOT_CONFIGURED`.
- Honor `Retry-After` on `429` and `503`; `204` has no body; reindex returns `202`.

Rules and reasons: [building_with_ai.md](./building_with_ai.md).

## Source of truth

These docs follow the implementation and its acceptance tests. If a code change conflicts with them, update the docs and `docs/openapi.yaml` together.
