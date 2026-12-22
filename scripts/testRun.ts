/**
 * Runs a test suite and fails when the run wrote into the repository's own data folder (`npm test`, `npm run test:integration`).
 *
 * A test that creates a collection's documents writes them into `makeTestRuntimeConfig()`'s temp folder
 * (test/helpers/collections.ts), never into `data/collections` — the developer's real uploads. The suite itself cannot
 * notice such a write: the folder is filled and left behind, and the test still passes. So this script lists
 * `data/collections` before the run and again after it and exits non-zero when a folder appeared in between, naming
 * what appeared. It deletes nothing: the folders it reports are the developer's to look at and remove.
 *
 * Usage: npm test                      (unit + acceptance)
 *        npm run test:integration      (needs live Chroma)
 * Only the folder names are compared, so a file added inside an existing collection folder is not reported; a running
 * server that creates a collection while the suite runs is reported like a leak, and is not caused by the tests.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UPLOADS_DIR = path.join(REPO_ROOT, "data", "collections");

/** The suites, as the glob patterns `node --test` takes (it expands them; no shell is involved). */
const SUITES = {
  unit: ["test/*.test.ts", "test/acceptance/*.test.ts"],
  integration: ["test/integration/*.test.ts"],
} as const;
type Suite = keyof typeof SUITES;

const suite = (process.argv[2] ?? "") as Suite;
if (!(suite in SUITES)) {
  console.error(`Unknown suite ${JSON.stringify(process.argv[2])}; expected one of ${Object.keys(SUITES).join(", ")}.`);
  process.exit(2);
}

/** The folders of the uploads root; an empty set when there is no such folder (a fresh clone, CI). */
function collectionFolders(): Set<string> {
  try {
    return new Set(
      fs.readdirSync(UPLOADS_DIR, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name),
    );
  } catch {
    return new Set();
  }
}

const before = collectionFolders();
const child = spawn(process.execPath, ["--import", "tsx", "--test", ...SUITES[suite]], { cwd: REPO_ROOT, stdio: "inherit" });
const testExitCode = await new Promise<number>((resolve) => {
  child.on("error", (error) => { console.error(error); resolve(1); });
  child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
});

const added = [...collectionFolders()].filter((name) => !before.has(name)).sort();
if (added.length > 0) {
  console.error(
    `\nThe ${suite} suite wrote ${added.length} folder(s) into ${UPLOADS_DIR}:\n`
      + added.map((name) => `  ${name}`).join("\n")
      + "\nA test must write a collection's documents into a temp folder it removes afterwards "
      + "(makeTestRuntimeConfig in test/helpers/collections.ts), never into the repository's data/ folder. "
      + "The folders are left where they are: look at them, then remove them yourself.",
  );
}
process.exit(testExitCode === 0 && added.length === 0 ? 0 : 1);