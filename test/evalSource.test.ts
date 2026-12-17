import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesExpectedFile } from "../scripts/evalSource.js";

test("eval matches the exact source file name", () => {
  assert.equal(matchesExpectedFile("/corpus/policy.md", "policy.md"), true);
  assert.equal(matchesExpectedFile("C:\\corpus\\policy.md", "policy.md"), true);
  assert.equal(matchesExpectedFile("policy.md", "policy.md"), true);
  assert.equal(matchesExpectedFile("/corpus/tax-policy.md", "policy.md"), false);
  assert.equal(matchesExpectedFile("C:\\corpus\\tax-policy.md", "policy.md"), false);
});
