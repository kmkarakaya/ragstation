import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { httpUrlSchema } from "../src/http/serviceRoutes.js";

describe("httpUrlSchema (service base URLs)", () => {
  it("accepts http and https URLs and trims trailing slashes", () => {
    for (const url of ["http://chroma:8000", "http://localhost:8000", "http://host.docker.internal:11434/v1"]) {
      assert.equal(httpUrlSchema.parse(url), url);
    }
    assert.equal(httpUrlSchema.parse("  https://api.example.com/v1//  "), "https://api.example.com/v1");
  });

  it("rejects other schemes and text that is not a URL", () => {
    for (const bad of ["ftp://x", "not a url"]) {
      assert.equal(httpUrlSchema.safeParse(bad).success, false, bad);
    }
  });
});
