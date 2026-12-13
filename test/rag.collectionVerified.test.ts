import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { config, type ResolvedConfig } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { retrieveSources } from "../src/rag.js";
import { fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";

/**
 * The router checks that the active collection is readable before a search and passes collectionVerified, so
 * retrieveSources must not check it a second time; without the flag it still checks.
 */
const runtimeConfig: ResolvedConfig = { ...config, queueTimeoutMs: 2000, ragTimeoutMs: 10_000 };

mock.method(BuiltinEmbeddings.prototype, "embedQuery", async (_text: string, hooks: { onStart?: () => void } = {}) => {
  hooks.onStart?.();
  return [0.1, 0.2, 0.3];
});
// The old Chroma/ChromaClient prototype mocks: the same readable count and search hit, injected; readableCalls
// counts the readability checks like the old getCollection call counter did.
const vectorStoreAdapter = fakeVectorStoreAdapter({
  count: 1,
  search: [[{ metadata: { documentId: "a", chunkIndex: 0 }, pageContent: "Alpha." }, 0.2]] as any,
});

function search(collectionVerified?: boolean) {
  return retrieveSources("alpha?", {
    collectionName: "verified",
    k: 1,
    embeddingProvider: "builtin",
    embeddingModel: "onnx-community/embeddinggemma-2-ONNX",
    runtimeConfig,
    collectionVerified,
    context: { tenantId: "t", userId: "u", requestId: "r" },
    vectorStoreAdapter,
  } as any);
}

describe("collectionVerified", () => {
  it("skips the second readability check when the router already did it", async () => {
    vectorStoreAdapter.readableCalls = 0;
    await search(true);
    assert.equal(vectorStoreAdapter.readableCalls, 0);
  });

  it("still checks readability when the caller did not", async () => {
    vectorStoreAdapter.readableCalls = 0;
    await search(false);
    assert.equal(vectorStoreAdapter.readableCalls, 1);
  });
});