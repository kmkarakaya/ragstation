# Releasing RAGStation

How a new version reaches users. For maintainers; users update with [README: Update to a new version](README.md#update-to-a-new-version).

## What happens on its own

| What happens | CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) does |
|---|---|
| A pull request is merged into `main` | Runs the tests (unit, acceptance and integration) and publishes the image as `edge`. The README and docs on GitHub change at once. Users on `latest` get nothing. |
| You push a tag `vX.Y.Z` | Runs the tests (unit, acceptance and integration), publishes the image as `latest`, `X.Y.Z` and `X.Y`, and creates the GitHub Release: the notes are the version's section of `CHANGELOG.md` ([scripts/release-notes.sh](scripts/release-notes.sh)) and `docker-compose.yml` and `env.example` (a copy of `.env.example`) are attached. |
| You push a tag with a `-` (for example `v0.3.0-rc.1`) | A pre-release: the image is published under its own tag only; `latest` does not move and the panel's update notice does not show it. |

If the tests fail, nothing is published. Installed servers never update by themselves: admins see a "vX.Y.Z available" notice in the panel and run the update commands.

## Version numbers

Semantic versioning, `MAJOR.MINOR.PATCH`; before 1.0:

- **Patch** (`0.2.1` → `0.2.2`): bug fixes only, nothing to do after updating.
- **Minor** (`0.2.x` → `0.3.0`): new features, and before 1.0 also changes that need action (API, settings, a re-index); the CHANGELOG entry says what to do.
- **1.0.0**: when the API and settings are stable. After that, a change that breaks clients needs a new major version.

A change to how files are read or chunked also raises `INDEX_FORMAT_VERSION` (src/ingestion/chunking.ts), so collections show **Re-index needed** after the update.

## Steps

1. Bump `"version"` in `package.json` (and `npm install` to update `package-lock.json`). The panel shows this number and compares it with the newest release; a release that keeps the old number looks like the old version.
2. Add the version's section at the top of `CHANGELOG.md`, with the heading exactly `## X.Y.Z (YYYY-MM-DD)`: the `## Unreleased` entries become it, and you write its summary paragraph (pull requests leave that paragraph alone, [CONTRIBUTING.md](CONTRIBUTING.md#the-changelog-entry)). Without it the Release is not created (the image is still published).
3. Open a pull request with these changes and squash-merge it once `ci-ok` is green. Wait until the CI run on `main` is green.
4. Tag that commit and push the tag:

macOS / Linux (Terminal):

```bash
git checkout main
git pull
git tag -a v0.2.2 -m "RAGStation 0.2.2"
git push origin v0.2.2
```

Windows (PowerShell):

```powershell
git checkout main
git pull
git tag -a v0.2.2 -m "RAGStation 0.2.2"
git push origin v0.2.2
```

5. Check the run on the Actions page and the new entry on the Releases page (marked Latest, with `docker-compose.yml` and `env.example` (a copy of `.env.example`) attached).

To check the release notes before tagging:

```bash
bash scripts/release-notes.sh v0.2.2
```

## A tag that went wrong

For example the CHANGELOG section was missing. Delete the tag (and the Release, if one was made), fix `main` through a pull request, then tag again:

```bash
git tag -d v0.2.2
git push origin :refs/tags/v0.2.2
gh release delete v0.2.2 --yes
```

Pushing the tag again publishes the images again; the old `0.2.2` image is replaced.

## When CI blocks you

A job that failed for a random reason (network, image pull): open the run and click **Re-run failed jobs**.

If GitHub Actions itself is down and a fix must go in, turn the `main` ruleset off for the time being and back on right after. `gh api repos/kmkarakaya/ragstation/rulesets` shows its id; the command is the same in Terminal and PowerShell:

```bash
gh api -X PUT repos/kmkarakaya/ragstation/rulesets/<id> -f enforcement=disabled
```

Use `-f enforcement=active` to turn it back on.
