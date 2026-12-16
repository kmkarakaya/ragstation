import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { createMemoryVectorStoreAdapter } from "../src/vectorStores/memory.js";
import { canonicalDistance } from "../src/vectorStores/types.js";
import { runVectorStoreConformance } from "./helpers/vectorStoreConformance.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

// The conformance suite (test/helpers/vectorStoreConformance.ts) against the in-memory adapter: the
// store-independent half of the contract every adapter must pass (issue #44).
describe("vectorStores.memory", () => {
  runVectorStoreConformance(
    "memory",
    () => createMemoryVectorStoreAdapter(),
    // The store in this process has no connection to fail, so the test says the database is not there.
    () => createMemoryVectorStoreAdapter({ unreachable: true }),
  );

  it("a store that gives no unreachable factory skips that one case, and the run still passes", () => {
    // The suite's factory is optional (its header comment and docs/architecture.md say so): a store that cannot be
    // made unreachable in a test skips the case instead of faking one. The suite registers its cases when it is
    // called, so this runs it a second time, in a child process, with the factory left out, and reads its TAP.
    const script = [
      'import { runVectorStoreConformance } from "./test/helpers/vectorStoreConformance.ts";',
      'import { createMemoryVectorStoreAdapter } from "./src/vectorStores/memory.ts";',
      'runVectorStoreConformance("no unreachable factory", () => createMemoryVectorStoreAdapter());',
    ].join("\n");
    // `NODE_TEST_CONTEXT` is what this process's own test runner sets on the children it spawns; with it the child's
    // node:test answers the runner in its own protocol instead of printing TAP, which is what this test reads.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--test-reporter=tap", "--eval", script], {
      cwd: repositoryRoot, encoding: "utf8", env,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    // The case is there and reported skipped; the cases around it ran (the suite has 15 of them).
    assert.match(result.stdout, /# Subtest: every operation of a store that cannot be reached reports the typed unreachable error\n\s*ok \d+ - [^\n]*# SKIP this store cannot be made unreachable in a test/);
    assert.match(result.stdout, /# Subtest: creates a collection, reads and counts it, deletes it; deleting twice is no error\n\s*ok 1 - /);
    assert.match(result.stdout, /^# tests 15$/m);
    assert.match(result.stdout, /^# pass 14$/m);
    assert.match(result.stdout, /^# fail 0$/m);
    assert.match(result.stdout, /^# skipped 1$/m);
  });

  it("canonicalDistance is the scale the adapters return", () => {
    const a = [1, 2, 3];
    const b = [0, 1, 2];
    assert.equal(canonicalDistance("l2", a, b), 3);
    // cosine: 1 - 8 / (sqrt(14) * sqrt(5)); ip: 1 - 8.
    assert.ok(Math.abs(canonicalDistance("cosine", a, b) - (1 - 8 / (Math.sqrt(14) * Math.sqrt(5)))) < 1e-12);
    assert.equal(canonicalDistance("ip", a, b), 1 - 8);
    assert.equal(canonicalDistance("l2", a, a), 0);
    assert.throws(() => canonicalDistance("l2", a, [1, 2]), /same length/);
  });
});
