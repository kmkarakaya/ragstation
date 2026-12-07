import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { mockChromaSearch } from "./helpers/chromaSearch.js";
import { ChromaClient } from "chromadb";
import { config, type ResolvedConfig } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { retrieveSources } from "../src/rag.js";

/**
 * The router checks that the active Chroma collection is readable before a search and passes collectionVerified, so
 * retrieveSources must not check it a second time; without the flag it still checks.
 */
const runtimeConfig: ResolvedConfig = { ...config, queueTimeoutMs: 2000, ragTimeoutMs: 10_000 };

mock.method(BuiltinEmbeddings.prototype, "embedQuery", async (_text: string, hooks: { onStart?: () => void } = {}) => {
  hooks.onStart?.();
  return [0.1, 0.2, 0.3];
});
mockChromaSearch(mock, async () => (
  [[{ metadata: { documentId: "a", chunkIndex: 0 }, pageContent: "Alpha." }, 0.2]] as any
));
const getCollection = mock.method(ChromaClient.prototype, "getCollection", async () => ({ count: async () => 1 }) as any);

function search(collectionVerified?: boolean) {
  return retrieveSources("alpha?", {
    collectionName: "verified",
    k: 1,
    embeddingProvider: "builtin",
    embeddingModel: "onnx-community/embeddinggemma-2-ONNX",
    runtimeConfig,
    collectionVerified,
    context: { tenantId: "t", userId: "u", requestId: "r" },
  } as any);
}

describe("collectionVerified", () => {
  it("skips the second Chroma readability check when the router already did it", async () => {
    getCollection.mock.resetCalls();
    await search(true);
    assert.equal(getCollection.mock.callCount(), 0);
  });

  it("still checks readability when the caller did not", async () => {
    getCollection.mock.resetCalls();
    await search(false);
    assert.equal(getCollection.mock.callCount(), 1);
  });
});
