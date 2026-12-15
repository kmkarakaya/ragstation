import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import { ChromaClient } from "chromadb";
import { config } from "../../src/config.js";
import { chromaClientParams, createChromaVectorStoreAdapter } from "../../src/vectorStores/chroma.js";
import { runVectorStoreConformance } from "../helpers/vectorStoreConformance.js";
import { unreachableChromaAdapter } from "../helpers/unreachableStore.js";

// The conformance suite (test/helpers/vectorStoreConformance.ts) against real Chroma (issue #44): needs a live
// Chroma (`npm run test:integration`; the URL is the machine setting RAG_CHROMA_URL, default http://localhost:8000).
describe("vectorStores.chroma", () => {
  // The unreachable store needs no Chroma: it is the same adapter pointed at a port nothing listens on.
  runVectorStoreConformance("chroma", () => createChromaVectorStoreAdapter(config), () => unreachableChromaAdapter());

  it("lists an index larger than one page, page by page, and reads texts and vectors by id", async () => {
    // The reader pages through more chunks than one page holds, listing ids and metadata only; getChunks reads
    // the stored texts and vectors.
    const adapter = createChromaVectorStoreAdapter(config);
    const name = `rag_default_reader-${randomBytes(4).toString("hex")}`;
    await adapter.createCollection({ name, distanceMetric: "l2" });
    const CHUNK_COUNT = 1_005; // one more than the reader's page size
    const store = adapter.vectorStore(name, {
      embedDocuments: async (texts: string[]) => texts.map(() => [0.5, 0.25]),
      embedQuery: async () => [0.5, 0.25],
    } as unknown as EmbeddingsInterface);
    try {
      await store.addVectors(
        Array.from({ length: CHUNK_COUNT }, () => [0.5, 0.25]),
        Array.from({ length: CHUNK_COUNT }, (_unused, index) => new Document({
          id: `c${index}`,
          pageContent: `text of c${index}`,
          metadata: { documentId: "doc-r", sourcePath: "/data/r.txt", chunkIndex: index },
        })),
        { ids: Array.from({ length: CHUNK_COUNT }, (_unused, index) => `c${index}`) },
      );

      const reader = adapter.openIndexReader(name);
      const listed = await reader.listChunks();
      assert.equal(listed.length, CHUNK_COUNT);
      assert.deepEqual(listed[999], { id: "c999", metadata: { documentId: "doc-r", sourcePath: "/data/r.txt", chunkIndex: 999 } });
      assert.equal(await reader.count?.(), CHUNK_COUNT);

      const stored = await reader.getChunks(["c1", "c2", "missing"]);
      assert.deepEqual([...stored.keys()], ["c1", "c2"]);
      assert.deepEqual(stored.get("c2"), { document: "text of c2", embedding: [0.5, 0.25] });
    } finally {
      await adapter.deleteCollection({ name });
    }
  });

  it("writes and reads the metadata the @langchain/community Chroma class wrote, as fixed expected data", async () => {
    // The trap of the change: indexes written by the community class must still be read without a re-index, so what
    // lands in Chroma and what a search gives back may not change. The community package is gone, so its behaviour
    // is fixed here as expected data, taken from node_modules/@langchain/community/dist/vectorstores/chroma.js:
    //   addVectors (lines 210-224): `{...metadata, ...locFrom !== void 0 && {locFrom}, ...locTo !== void 0 && {locTo}}`
    //     from `metadata.loc.lines`, and `if (newMetadata.loc) delete newMetadata.loc;` — the lines go in flat.
    //   similaritySearchVectorWithScore (lines 272-283): `if (metadata.locFrom && metadata.locTo)` puts
    //     `loc: {lines: {from, to}}` back and deletes the flat keys — so a `0`, being falsy, stays flat.
    const adapter = createChromaVectorStoreAdapter(config);
    const dummyEmbeddings = {
      embedDocuments: async (texts: string[]) => texts.map(() => [0]),
      embedQuery: async () => [0],
    } as unknown as EmbeddingsInterface;
    const oursName = `rag_default_wire-ours-${randomBytes(4).toString("hex")}`;
    const documents = [
      new Document({
        id: "wire-1",
        pageContent: "chunk text",
        metadata: {
          sourcePath: "/data/a.txt",
          sourceType: "txt",
          documentId: "doc-wire",
          chunkIndex: 4,
          section: "Intro",
          loc: { lines: { from: 3, to: 5 } },
        },
      }),
      // Line 0 of a file: the community class restores `loc` only when both keys are truthy, so a `0` stays flat.
      new Document({
        id: "wire-0",
        pageContent: "first line",
        metadata: {
          sourcePath: "/data/a.txt",
          sourceType: "txt",
          documentId: "doc-wire",
          chunkIndex: 0,
          loc: { lines: { from: 0, to: 0 } },
        },
      }),
    ];
    const ids = documents.map((document) => document.id!);

    await adapter.createCollection({ name: oursName, distanceMetric: "l2" });
    const client = new ChromaClient(chromaClientParams(config));
    try {
      await adapter.vectorStore(oursName, dummyEmbeddings).addVectors([[1, 2], [1, 2]], documents, { ids });

      const collection = await client.getCollection({ name: oursName });
      // With `ids` the client answers with flat lists, one entry per found id.
      const stored = await collection.get({ ids, include: ["documents" as any, "metadatas" as any, "embeddings" as any] });

      // The flat loc keys, and no `loc`: what the community class stored.
      assert.deepEqual(stored.metadatas, [
        {
          sourcePath: "/data/a.txt",
          sourceType: "txt",
          documentId: "doc-wire",
          chunkIndex: 4,
          section: "Intro",
          locFrom: 3,
          locTo: 5,
        },
        {
          sourcePath: "/data/a.txt",
          sourceType: "txt",
          documentId: "doc-wire",
          chunkIndex: 0,
          locFrom: 0,
          locTo: 0,
        },
      ]);
      assert.equal(stored.ids.length, 2);
      assert.deepEqual(stored.documents, ["chunk text", "first line"]);
      // Chroma stores vectors as float32: the write round-trips.
      assert.deepEqual(stored.embeddings, [[1, 2], [1, 2]]);

      // And a search gives the documents back the way the community class returned them: `loc` rebuilt from the flat
      // keys when both are truthy, and the flat keys kept when one of them is a falsy `0`. Keyed by id, because the
      // two chunks have the same vector and the order of equal distances is not part of the contract.
      const results = await adapter.vectorStore(oursName, dummyEmbeddings).similaritySearchVectorWithScore([1, 2], 2);
      const readBack = results
        .map(([document]) => ({ id: document.id, pageContent: document.pageContent, metadata: document.metadata }))
        .sort((left, right) => String(left.id).localeCompare(String(right.id)));
      assert.deepEqual(readBack, [
        {
          id: "wire-0",
          pageContent: "first line",
          metadata: {
            sourcePath: "/data/a.txt",
            sourceType: "txt",
            documentId: "doc-wire",
            chunkIndex: 0,
            locFrom: 0,
            locTo: 0,
          },
        },
        {
          id: "wire-1",
          pageContent: "chunk text",
          metadata: {
            sourcePath: "/data/a.txt",
            sourceType: "txt",
            documentId: "doc-wire",
            chunkIndex: 4,
            section: "Intro",
            loc: { lines: { from: 3, to: 5 } },
          },
        },
      ]);
    } finally {
      await adapter.deleteCollection({ name: oursName });
    }
  });
});
