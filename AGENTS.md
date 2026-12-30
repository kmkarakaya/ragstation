## We build a backend

Our main work is the backend and its `/v1` API, which people use in their own projects. The admin panel, the MCP server and the code samples are there to help them and are built on that same API, so anyone could write a better one with the API alone. What is not in the API may not exist in any of them: build it in the backend and the API first, with no interim solution in the add-on. Details: [CLAUDE.md](CLAUDE.md#the-first-rule-we-build-a-backend).

## Contributing

Read [CLAUDE.md](CLAUDE.md) (project rules and conventions) and [CONTRIBUTING.md](CONTRIBUTING.md) (pull request process) before changing anything. Work on a branch and open a pull request; never push to `main`.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, invoke the `skill` tool with `skill: "graphify"` before doing anything else.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost). If it refuses because the new graph has fewer nodes (expected after files were deleted), run `graphify update . --force`.
- Free-text `graphify query` works best with symbol or file names in the question; for a known symbol, `graphify explain "<symbol>"` is the cheapest way to find where it lives and what uses it.
