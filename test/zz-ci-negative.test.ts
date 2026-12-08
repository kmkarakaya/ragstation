// Temporary: proves that a red ci-ok blocks merging (ruleset trial).
import { test } from "node:test";
import assert from "node:assert/strict";

test("CI negative check (temporary)", () => {
  assert.fail("this test fails on purpose");
});
