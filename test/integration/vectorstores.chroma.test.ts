import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { config } from "../../src/config.js";
import { createChromaVectorStore } from "../../src/vectorstores/chroma.js";
import { isVectorStoreError } from "../../src/vectorstores/errors.js";
import { describeVectorStoreConformance } from "../helpers/vectorStoreConformance.js";

/**
 * The Chroma adapter against a real Chroma: RAG_TEST_CHROMA_URL (e.g. the rs-test-chroma container on
 * http://localhost:18000), else the configured RAG_CHROMA_URL that the other integration tests use.
 */
const url = process.env.RAG_TEST_CHROMA_URL ?? config.chromaUrl;

describeVectorStoreConformance(`chroma (${url})`, () => createChromaVectorStore({ url }), {
  makeUnreachable: () => createChromaVectorStore({ url: "http://127.0.0.1:1" }),
});

describe("chroma adapter specifics", () => {
  it("reports the server version on ping", async () => {
    const ping = await createChromaVectorStore({ url }).ping();
    assert.equal(typeof ping.version, "string");
  });

  it("reports a closed port as unreachable, not as an unknown error", async () => {
    const store = createChromaVectorStore({ url: "http://127.0.0.1:1" });
    await assert.rejects(store.ping(), (error) => isVectorStoreError(error, "unreachable"));
    await assert.rejects(store.hasIndex("rag_default_x_v1"), (error) => isVectorStoreError(error, "unreachable"));
  });
});
