import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, describe, it } from "node:test";
import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import { loadConfig } from "../../src/config.js";
import { createChromaVectorStoreAdapter } from "../../src/vectorStores/chroma.js";
import { createVectorStoreAdapter } from "../../src/vectorStores/index.js";
import { createSwitchingVectorStoreAdapter } from "../../src/vectorStores/switching.js";

// A server switching from Chroma to the database of this run (RAG_VECTOR_STORE): CI's integration-stores job runs
// it once per other database, with Chroma next to it. On a machine with only Chroma (RAG_VECTOR_STORE empty) the
// file is skipped.
const runtimeConfig = loadConfig(process.env);
const skip = runtimeConfig.vectorStore === "chroma" ? "RAG_VECTOR_STORE is chroma: there is no other database to switch to" : false;

describe(`switching from chroma to ${runtimeConfig.vectorStore}`, { skip }, () => {
  const previous = createChromaVectorStoreAdapter(runtimeConfig);
  const current = createVectorStoreAdapter(runtimeConfig);
  const suffix = randomBytes(4).toString("hex");
  const oldName = `rag_default_switch-old-${suffix}`;
  const newName = `rag_default_switch-new-${suffix}`;
  const embeddings = {
    embedDocuments: async (texts: string[]) => texts.map(() => [1, 0, 0]),
    embedQuery: async () => [1, 0, 0],
  } as unknown as EmbeddingsInterface;

  after(async () => {
    await previous.deleteCollection({ name: oldName }).catch(() => {});
    await current.deleteCollection({ name: newName }).catch(() => {});
    await current.close?.();
  });

  it("searches the old index in Chroma and builds the new one in the current database", async () => {
    await previous.createCollection({ name: oldName, distanceMetric: "cosine" });
    await previous.vectorStore(oldName, embeddings).addVectors(
      [[1, 0, 0], [0, 1, 0]],
      [
        new Document({ pageContent: "about cats", metadata: { sourcePath: "cats.txt", chunkIndex: 0 } }),
        new Document({ pageContent: "about dogs", metadata: { sourcePath: "dogs.txt", chunkIndex: 1 } }),
      ],
      { ids: [`${oldName}:0`, `${oldName}:1`] },
    );
    const adapter = createSwitchingVectorStoreAdapter({ current, previous, previousNames: [oldName] });
    assert.equal(adapter.type, runtimeConfig.vectorStore);

    assert.deepEqual(await adapter.assertReadable({ name: oldName }), { count: 2 });
    const [best] = await adapter.vectorStore(oldName, embeddings).similaritySearchVectorWithScore([1, 0, 0], 1);
    assert.equal(best?.[0].pageContent, "about cats");
    const neighbours = await adapter.chunksByIndexes({ collectionName: oldName, chunkIndexes: [1] });
    assert.deepEqual(neighbours.map((doc) => doc.pageContent), ["about dogs"]);

    // The rebuild goes to the current database; the old index is not touched by it.
    await adapter.createCollection({ name: newName, distanceMetric: "cosine" });
    await adapter.vectorStore(newName, embeddings).addVectors(
      [[1, 0, 0]],
      [new Document({ pageContent: "about cats", metadata: { sourcePath: "cats.txt", chunkIndex: 0 } })],
      { ids: [`${newName}:0`] },
    );
    assert.deepEqual(await current.assertReadable({ name: newName }), { count: 1 });
    await assert.rejects(previous.assertReadable({ name: newName }));
    assert.deepEqual(await previous.assertReadable({ name: oldName }), { count: 2 });

    // A retired old index is dropped in Chroma.
    await adapter.deleteCollection({ name: oldName });
    await assert.rejects(previous.assertReadable({ name: oldName }));
  });
});
