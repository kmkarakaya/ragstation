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

  it("writes the metadata shape the @langchain/community Chroma class wrote, byte for byte", async () => {
    // The trap of the change: indexes written by today's code must be read without a re-index, so what lands in
    // Chroma must not change. The community class (node_modules/@langchain/community/dist/vectorstores/chroma.js,
    // addVectors) stored `{...metadata, locFrom, locTo}` (from metadata.loc.lines) and dropped `loc`; this writes
    // the same chunk through the community class and through ours and compares the raw stored metadata.
    const { Chroma: CommunityChroma } = await import("@langchain/community/vectorstores/chroma");
    const adapter = createChromaVectorStoreAdapter(config);
    const dummyEmbeddings = {
      embedDocuments: async (texts: string[]) => texts.map(() => [0]),
      embedQuery: async () => [0],
    } as unknown as EmbeddingsInterface;
    const communityName = `rag_default_wire-community-${randomBytes(4).toString("hex")}`;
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

    await adapter.createCollection({ name: communityName, distanceMetric: "l2" });
    await adapter.createCollection({ name: oursName, distanceMetric: "l2" });
    const client = new ChromaClient(chromaClientParams(config));
    try {
      const communityStore = new CommunityChroma(dummyEmbeddings, {
        collectionName: communityName,
        clientParams: chromaClientParams(config),
      });
      await communityStore.addVectors([[1, 2], [1, 2]], documents, { ids });
      await adapter.vectorStore(oursName, dummyEmbeddings).addVectors([[1, 2], [1, 2]], documents, { ids });

      const rawStoredOf = async (name: string) => {
        const collection = await client.getCollection({ name });
        // With `ids` the client answers with flat lists, one entry per found id.
        const result = await collection.get({ ids, include: ["documents" as any, "metadatas" as any, "embeddings" as any] });
        return {
          ids: result.ids,
          documents: result.documents,
          metadatas: result.metadatas,
          embeddings: result.embeddings,
        };
      };
      const communityStored = await rawStoredOf(communityName);
      const oursStored = await rawStoredOf(oursName);

      // The flat loc keys, and no `loc`: exactly the community class's mapping.
      assert.deepEqual(oursStored.metadatas, [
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
      assert.deepEqual(oursStored, communityStored, "our write must equal the community Chroma class's write");
      assert.equal(oursStored.ids.length, 2);
      assert.deepEqual(oursStored.documents, ["chunk text", "first line"]);
      // Chroma stores vectors as float32; both writes must round-trip to the same numbers.
      assert.deepEqual(oursStored.embeddings, communityStored.embeddings);

      // And a search reads the stored metadata back the way the community class returned it, chunk for chunk.
      const readBack = async (store: { similaritySearchVectorWithScore: (query: number[], k: number) => Promise<[Document, number][]> }) => {
        const results = await store.similaritySearchVectorWithScore([1, 2], 2);
        return results.map(([document]) => ({ id: document.id, pageContent: document.pageContent, metadata: document.metadata }));
      };
      assert.deepEqual(
        await readBack(adapter.vectorStore(oursName, dummyEmbeddings)),
        await readBack(communityStore),
        "our read must equal the community Chroma class's read",
      );
      const [[searched]] = await adapter.vectorStore(oursName, dummyEmbeddings).similaritySearchVectorWithScore([1, 2], 2);
      assert.deepEqual(searched.metadata.loc, { lines: { from: 3, to: 5 } });
      assert.equal("locFrom" in searched.metadata, false);
    } finally {
      await adapter.deleteCollection({ name: communityName });
      await adapter.deleteCollection({ name: oursName });
    }
  });
});
