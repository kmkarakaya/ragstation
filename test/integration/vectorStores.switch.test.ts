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
  const copyFrom = `rag_default_switch-copyfrom-${suffix}`;
  const copyTo = `rag_default_switch-copyto-${suffix}`;
  const embeddings = {
    embedDocuments: async (texts: string[]) => texts.map(() => [1, 0, 0]),
    embedQuery: async () => [1, 0, 0],
  } as unknown as EmbeddingsInterface;

  after(async () => {
    await previous.deleteCollection({ name: oldName }).catch(() => {});
    await current.deleteCollection({ name: newName }).catch(() => {});
    await previous.deleteCollection({ name: copyFrom }).catch(() => {});
    await current.deleteCollection({ name: copyTo }).catch(() => {});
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

  it("copies an index's texts, metadata and vectors from Chroma as an incremental re-index does", async () => {
    await previous.createCollection({ name: copyFrom, distanceMetric: "cosine" });
    await previous.vectorStore(copyFrom, embeddings).addVectors(
      [[0.6, 0.8, 0]],
      [new Document({ pageContent: "page two of the report", metadata: { sourcePath: "report.pdf", chunkIndex: 0, pageNumber: 2, loc: { lines: { from: 3, to: 9 } } } })],
      { ids: ["report.pdf:0"] },
    );
    const adapter = createSwitchingVectorStoreAdapter({ current, previous, previousNames: [copyFrom] });
    const reader = adapter.openIndexReader(copyFrom);
    const listed = await reader.listChunks();
    assert.deepEqual(listed.map((chunk) => chunk.id), ["report.pdf:0"]);
    const stored = await reader.getChunks(["report.pdf:0"]);
    const chunk = stored.get("report.pdf:0");
    assert.equal(chunk?.document, "page two of the report");
    assert.ok(chunk?.embedding);

    await adapter.createCollection({ name: copyTo, distanceMetric: "cosine" });
    await adapter.vectorStore(copyTo, embeddings).addVectors(
      [chunk!.embedding!],
      [new Document({ pageContent: chunk!.document!, metadata: listed[0]!.metadata })],
      { ids: ["report.pdf:0"] },
    );
    const [found] = await current.vectorStore(copyTo, embeddings).similaritySearchVectorWithScore([0.6, 0.8, 0], 1);
    assert.equal(found?.[0].pageContent, "page two of the report");
    assert.equal(found?.[0].metadata.pageNumber, 2);
    assert.equal(found?.[0].metadata.sourcePath, "report.pdf");
    assert.ok(Math.abs(found![1]) < 1e-4, `the copied vector is the stored one (distance ${found![1]})`);
    const reread = await current.openIndexReader(copyTo).getChunks(["report.pdf:0"]);
    assert.deepEqual(reread.get("report.pdf:0")?.embedding?.map((value) => Number(value.toFixed(5))), chunk!.embedding!.map((value) => Number(value.toFixed(5))));
  });
});
