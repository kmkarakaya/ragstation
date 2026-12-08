// Temporary: proves that a failing test turns CI (and ci-ok) red. Reverted in the next commit.
import { test } from "node:test";
import assert from "node:assert/strict";

test("CI negative check (temporary)", () => {
  assert.fail("this test fails on purpose");
});
