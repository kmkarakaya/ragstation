import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { config } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { Document } from "@langchain/core/documents";
import { SqliteKeywordIndex } from "../src/keywordIndex/index.js";
import { createMemoryVectorStoreAdapter } from "../src/vectorStores/memory.js";
import { fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";
import { jsonMetadataKey } from "../src/ingestion/jsonMapping.js";
import { RagQueryError, retrieveSources, type KeywordChunkFetcher } from "../src/rag.js";
import { MetadataFilterNotSupportedError } from "../src/vectorStores/types.js";

// What the retrieval pipeline does with a metadata filter: the adapter's filter carries it into the database's
// search, keyword-only hits that fail it are dropped when they are loaded, and a collection whose index predates
// metadata filtering answers the re-index error rather than an unfiltered search.
//
// The filters here are already normalized (`src/metadataFilter.ts` — validation is tested there): the keys are the
// stored keys `jsonMetadataKey` produces, exactly what the HTTP layer hands down.

// Query embedding is stubbed: these tests never download the built-in model.
mock.method(BuiltinEmbeddings.prototype, "embedQuery", async () => [0.1, 0.2, 0.3]);
const EMBEDDING = { embeddingProvider: "builtin" as const, embeddingModel: "onnx-community/embeddinggemma-2-ONNX" };
const authorKey = jsonMetadataKey("author");
const yearKey = jsonMetadataKey("year");

describe("a retrieval filtered by metadata", () => {
  it("sends the metadata conditions with the file filter into the store's search, as one filter", async () => {
    const vectorStoreAdapter = fakeVectorStoreAdapter({ count: 2, search: [] });
    await retrieveSources("what is the leave policy?", {
      collectionName: "rag_default_c1",
      ...EMBEDDING,
      runtimeConfig: config,
      vectorStoreAdapter,
      metadataFilter: { [authorKey]: { op: "eq", value: "Smith" } },
      sourceFiles: {
        files: ["contract.pdf"],
        folder: "/app/data/collections/c1",
        listed: ["contract.pdf"],
        documents: [{ name: "contract.pdf", sourcePath: "/app/data/collections/c1/contract.pdf" }],
      },
    });

    // One filter, both dimensions AND-ed in it (the fake builds the Chroma shape, as the real adapters do their own).
    assert.deepEqual(vectorStoreAdapter.searchCalls[0]!.filter, {
      $and: [
        { sourcePath: { $in: ["/app/data/collections/c1/contract.pdf"] } },
        { [authorKey]: { $eq: "Smith" } },
      ],
    });
  });

  it("filters a whole-collection search by metadata alone", async () => {
    const vectorStoreAdapter = fakeVectorStoreAdapter({ count: 2, search: [] });
    await retrieveSources("an ordinary question", {
      collectionName: "rag_default_c1",
      ...EMBEDDING,
      runtimeConfig: config,
      vectorStoreAdapter,
      metadataFilter: { [yearKey]: { op: "range", gte: 2020, lt: 2024 } },
    });
    // A range of two bounds is one clause per bound, AND-ed: Chroma's operator expression holds one operator.
    assert.deepEqual(vectorStoreAdapter.searchCalls[0]!.filter, {
      $and: [{ [yearKey]: { $gte: 2020 } }, { [yearKey]: { $lt: 2024 } }],
    });
    assert.deepEqual(vectorStoreAdapter.searchFilterCalls, ["rag_default_c1"]);
  });

  it("calls no filter builder at all when neither files nor metadata are given", async () => {
    const vectorStoreAdapter = fakeVectorStoreAdapter({ count: 2, search: [] });
    await retrieveSources("an ordinary question", {
      collectionName: "rag_default_c1",
      ...EMBEDDING,
      runtimeConfig: config,
      vectorStoreAdapter,
    });
    assert.deepEqual(vectorStoreAdapter.searchFilterCalls, []);
    assert.equal(vectorStoreAdapter.searchCalls[0]!.filter, undefined);
  });

  it("really filters, end to end against the in-memory store: the closest *matching* chunk, not the closest", async () => {
    // The memory store implements the Chroma-shaped filter exactly, so this is the semantic proof the conformance
    // suite pins against every database: chunks that fail the conditions are absent whatever their distance is.
    const store = createMemoryVectorStoreAdapter();
    const collectionName = "rag_default_meta";
    await store.createCollection({ name: collectionName, distanceMetric: "cosine" });
    const vectorStore = store.vectorStore(collectionName, { embedDocuments: async () => [], embedQuery: async () => [] } as never);
    // The query embeds to [0.1, 0.2, 0.3] (the stub above). `far` is the closest chunk of the collection and fails
    // the author condition; `near` is farther and passes. cosine distances: far ≈ 0, near clearly higher.
    await vectorStore.addVectors(
      [[0.1, 0.2, 0.3], [0.1, 0.2, 0.35], [0.9, 0.05, 0.05]],
      [
        new Document({ id: "far", pageContent: "closest but by Jones", metadata: { sourcePath: "/data/a.txt", documentId: "doc-far", chunkIndex: 0, [authorKey]: "Jones", [yearKey]: 2023 } }),
        new Document({ id: "near", pageContent: "farther, by Smith", metadata: { sourcePath: "/data/a.txt", documentId: "doc-near", chunkIndex: 1, [authorKey]: "Smith", [yearKey]: 2021 } }),
        new Document({ id: "old", pageContent: "by Smith but too old", metadata: { sourcePath: "/data/b.txt", documentId: "doc-old", chunkIndex: 0, [authorKey]: "Smith", [yearKey]: 2010 } }),
      ],
      { ids: ["far", "near", "old"] },
    );

    const result = await retrieveSources("anything", {
      collectionName,
      ...EMBEDDING,
      runtimeConfig: { ...config, retrievalDistanceThreshold: 2 },
      vectorStoreAdapter: store,
      k: 3,
      metadataFilter: {
        [authorKey]: { op: "eq", value: "Smith" },
        [yearKey]: { op: "range", gte: 2020 },
      },
    });
    // `near` alone: `far` fails the author, `old` fails the year — and k = 3 does not bring them back.
    assert.deepEqual(result.sources.map((source) => source.documentId), ["doc-near"]);
    assert.equal(result.sources[0]!.content, "farther, by Smith");
  });

  it("drops the keyword-only hits that fail the metadata conditions when they are loaded", async () => {
    // A hybrid search: the keyword index finds two chunks the vector search did not return. One of them fails the
    // metadata filter; it must not reach the fused list, because the vector side's database filter never saw it.
    const index = new SqliteKeywordIndex(":memory:");
    index.addChunks("rag_default_c1", [
      { id: "a:0", sourcePath: "/app/data/collections/c1/a.txt", title: "", text: "the ZX77 spare part" },
      { id: "b:0", sourcePath: "/app/data/collections/c1/b.txt", title: "", text: "the ZX77 spare part too" },
    ]);
    const vectorStoreAdapter = fakeVectorStoreAdapter({ count: 1, search: [] });
    const fetchKeywordChunks: KeywordChunkFetcher = async (input) => input.ids.map((id) => new Document({
      id,
      pageContent: `chunk ${id}`,
      metadata: {
        documentId: id.split(":")[0],
        chunkIndex: 0,
        sourcePath: `/app/data/collections/c1/${id.split(":")[0]}.txt`,
        __distance: 0.2,
        // a is by Smith and may stay; b is by Jones and must go.
        [authorKey]: id.startsWith("a") ? "Smith" : "Jones",
      },
    }));

    const result = await retrieveSources("ZX77", {
      collectionName: "rag_default_c1",
      ...EMBEDDING,
      runtimeConfig: { ...config, retrievalDistanceThreshold: 1.2 },
      vectorStoreAdapter,
      hybrid: { weight: 5 },
      keywordIndex: index,
      fetchKeywordChunks,
      metadataFilter: { [authorKey]: { op: "eq", value: "Smith" } },
    });
    assert.deepEqual(result.sources.map((source) => source.documentId), ["a"], "the Jones chunk is filtered out of the keyword half");
    assert.equal(result.keyword?.applied, true);
    index.close();
  });

  it("carries the conditions into every batch of a file-limited search that runs on the paths the index stores", async () => {
    // A search within given documents runs in batches of maxSearchFiles once the stored paths of those documents are
    // added (#121). Every batch is one database call with its own filter, so a batch that lost the conditions would
    // answer chunks no condition admits — and the closest of them would be kept.
    const roots = ["/app/data/collections/c1", "/home/dev/radar-rag/data/collections/c1"];
    const store = createMemoryVectorStoreAdapter();
    const collectionName = "rag_default_meta_batch";
    await store.createCollection({ name: collectionName, distanceMetric: "cosine" });
    const embeddings = { embedDocuments: async (texts: string[]) => texts.map(() => [0.1, 0.2, 0.3]), embedQuery: async () => [0.1, 0.2, 0.3] };
    // The documents' own paths are under a third root the index knows nothing of, so the first search comes back
    // empty and the second one runs on the four stored paths — two batches at the limit of two.
    const documents = [
      { name: "a.jsonl", sourcePath: "/srv/rag/data/collections/c1/a.jsonl" },
      { name: "b.jsonl", sourcePath: "/srv/rag/data/collections/c1/b.jsonl" },
    ];
    const chunks = documents.flatMap((document, index) => roots.map((root, rootIndex) => new Document({
      id: `chunk-${index}:${rootIndex}`,
      pageContent: `the record of ${document.name} under ${root}`,
      metadata: {
        documentId: `doc-${index}`,
        chunkIndex: index * roots.length + rootIndex,
        sourcePath: `${root}/${document.name}`,
        // Only the first document's chunks are by Smith, under both roots.
        [authorKey]: index === 0 ? "Smith" : "Jones",
      },
    })));
    await store.vectorStore(collectionName, embeddings as never).addVectors(
      chunks.map(() => [0.1, 0.2, 0.3]),
      chunks,
      { ids: chunks.map((chunk) => chunk.id!) },
    );

    const filterInputs: Array<{ paths: string[]; metadata: unknown }> = [];
    const vectorStoreAdapter = {
      ...store,
      searchFilter: async (input: { collectionName: string; sourcePaths?: readonly string[]; metadata?: unknown }) => {
        filterInputs.push({ paths: [...(input.sourcePaths ?? [])], metadata: input.metadata });
        return store.searchFilter(input as never);
      },
    } as unknown as Parameters<typeof retrieveSources>[1]["vectorStoreAdapter"];

    const result = await retrieveSources("the records", {
      collectionName,
      ...EMBEDDING,
      runtimeConfig: { ...config, maxSearchFiles: 2, retrievalDistanceThreshold: 2 },
      vectorStoreAdapter,
      k: 10,
      metadataFilter: { [authorKey]: { op: "eq", value: "Smith" } },
      sourceFiles: {
        files: documents.map((document) => document.name),
        folder: "/srv/rag/data/collections/c1",
        listed: documents.map((document) => document.name),
        documents,
      },
    });

    // The first call is the search on the documents' own paths (which the index knows nothing of); the ones after it
    // are the batches of the second search, on the four stored paths.
    assert.equal(filterInputs.length, 4, `the search ran as one search plus two batches of two, in ${filterInputs.length} filter calls`);
    assert.deepEqual(filterInputs[0]!.paths, documents.map((document) => document.sourcePath));
    const batches = filterInputs.slice(1);
    for (const batch of batches) {
      assert.ok(batch.paths.length > 0 && batch.paths.length <= 2, `one batch carried ${batch.paths.length} paths`);
      assert.deepEqual(batch.metadata, { [authorKey]: { op: "eq", value: "Smith" } }, "every batch carried the conditions");
    }
    assert.deepEqual(
      [...batches.flatMap((batch) => batch.paths)].sort(),
      [...documents.map((document) => document.sourcePath), ...chunks.map((chunk) => String(chunk.metadata.sourcePath))].sort(),
      "the second search ran on the documents' own paths and on every stored path, each once",
    );
    // The first document came back under both roots and the second's chunks nowhere: no batch answered a Jones chunk.
    assert.deepEqual([...new Set(result.sources.map((source) => source.documentId))].sort(), ["doc-0"]);
    assert.equal(result.sources.length, 2, "both roots' chunks of the matching document");
    await store.deleteCollection({ name: collectionName });
  });

  it("answers the re-index error of a collection whose index predates metadata filtering", async () => {
    // The adapter's typed error becomes the retrieval's honest answer: never an unfiltered search by silence.
    const vectorStoreAdapter = fakeVectorStoreAdapter({ count: 2, search: [] });
    vectorStoreAdapter.searchFilter = async () => {
      throw new MetadataFilterNotSupportedError("rag_default_c1");
    };
    await assert.rejects(
      retrieveSources("anything", {
        collectionName: "rag_default_c1",
        ...EMBEDDING,
        runtimeConfig: config,
        vectorStoreAdapter,
        metadataFilter: { [authorKey]: { op: "eq", value: "Smith" } },
      }),
      (error: unknown) => {
        assert.ok(error instanceof RagQueryError);
        assert.equal(error.code, "METADATA_FILTER_NEEDS_REINDEX");
        assert.equal(error.statusCode, 409);
        return true;
      },
    );
  });
});
