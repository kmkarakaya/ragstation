## What and why

<!-- What does this change do, and why? Keep it short. -->

## Related issue

<!-- For example "Closes #123". Larger changes should start with an issue. -->

## How did you test it?

<!-- Commands you ran and what you saw. For ingestion or retrieval changes, add the `npm run eval` numbers before and after. -->

## Checklist

- [ ] I ran `npm run typecheck`, `npm run typecheck:test` and `npm test` (and `npm run test:integration` when Chroma was running), and they pass.
- [ ] I updated the docs and `docs/openapi.yaml` where needed (see the table in `CLAUDE.md`).
- [ ] For a change users can see, I added my own entry under `## Unreleased` in `CHANGELOG.md`, and left the summary paragraph at the top of it alone.
- [ ] What I added to the panel, the MCP server or another add-on already exists in the `/v1` API; nothing works only there.
- [ ] I added no new environment variable, unless it is a machine setting.
- [ ] I did not delete or weaken an existing test, or I explain why above.
