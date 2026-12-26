import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatStartupLinks } from "../src/server.js";

describe("server startup links", () => {
  it("prints the admin panel and readiness URLs for the configured port", () => {
    const output = formatStartupLinks({ port: 4321 });

    assert.match(output, /Admin panel:\s+http:\/\/localhost:4321\/admin$/m);
    assert.match(output, /Readiness:\s+http:\/\/localhost:4321\/ready$/m);
    assert.doesNotMatch(output, /frontend/i);
  });
});
