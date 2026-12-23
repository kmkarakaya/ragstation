import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { config } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { Document } from "@langchain/core/documents";
import { SqliteKeywordIndex, type KeywordIndex } from "../src/keywordIndex/index.js";
import { createMemoryVectorStoreAdapter } from "../src/vectorStores/memory.js";
import { fakeVectorStore, fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";
import { RagQueryError, retrieveSources, type KeywordChunkFetcher } from "../src/rag.js";
import type { VectorStoreAdapter } from "../src/vectorStores/types.js";

/** The three files of the keyword index, by the chunk id prefix the fake fetcher uses. */
const SOURCE_PATHS: Record<string, string> = {
  a: "/app/data/collections/c1/a.txt",
  b: "/app/data/collections/c1/b.txt",
  c: "/app/data/collections/c1/hr/izin raporu.txt",
};

// Query embedding is stubbed: these tests never download the built-in model.
mock.method(BuiltinEmbeddings.prototype, "embedQuery", async () => [0.1, 0.2, 0.3]);
const EMBEDDING = { embeddingProvider: "builtin" as const, embeddingModel: "onnx-community/embeddinggemma-2-ONNX" };

describe("a retrieval limited to given documents", () => {
  it("sends the adapter's file filter into the vector store's search", async () => {
    const vectorStoreAdapter = fakeVectorStoreAdapter({ count: 2, search: [] });
    await retrieveSources("what is the leave policy?", {
      collectionName: "rag_default_c1",
      ...EMBEDDING,
      runtimeConfig: config,
      vectorStoreAdapter,
      sourceFiles: {
        files: ["contract.pdf", "hr/izin raporu 2026.pdf"],
        folder: "/app/data/collections/c1",
        listed: ["contract.pdf", "hr/izin raporu 2026.pdf"],
        documents: [
          { name: "contract.pdf", sourcePath: "/app/data/collections/c1/contract.pdf" },
          { name: "hr/izin raporu 2026.pdf", sourcePath: "/app/data/collections/c1/hr/izin raporu 2026.pdf" },
        ],
      },
    });

    assert.deepEqual(vectorStoreAdapter.sourcePathFilterCalls, ["rag_default_c1"], "the filter came from the adapter");
    assert.deepEqual(vectorStoreAdapter.searchCalls[0]!.filter, {
      sourcePath: { $in: ["/app/data/collections/c1/contract.pdf", "/app/data/collections/c1/hr/izin raporu 2026.pdf"] },
    }, "the filter went into the search, so the database applies it before the top-k");
  });

  it("limits the keyword half of a hybrid search to the same files", async () => {
    // The keyword index holds a chunk of each file, all three matching the question; only the named file's chunk
    // may come back, so the fused list is the vector hits plus that one.
    const index = new SqliteKeywordIndex(":memory:");
    index.addChunks("rag_default_c1", [
      { id: "a:0", sourcePath: "/app/data/collections/c1/a.txt", title: "", text: "the ZX77 spare part" },
      { id: "b:0", sourcePath: "/app/data/collections/c1/b.txt", title: "", text: "the ZX77 spare part too" },
      { id: "c:0", sourcePath: "/app/data/collections/c1/hr/izin raporu.txt", title: "", text: "ZX77 once more" },
    ]);
    const vectorStoreAdapter = fakeVectorStoreAdapter({ count: 1, search: [] });
    const fetchKeywordChunks: KeywordChunkFetcher = async (input) => input.ids.map((id) => new Document({
      id,
      pageContent: `chunk ${id}`,
      metadata: { documentId: id.split(":")[0], chunkIndex: 0, sourcePath: SOURCE_PATHS[id.split(":")[0]!]!, __distance: 0.2 },
    }));

    const result = await retrieveSources("ZX77", {
      collectionName: "rag_default_c1",
      ...EMBEDDING,
      runtimeConfig: { ...config, retrievalDistanceThreshold: 1.2 },
      vectorStoreAdapter,
      hybrid: { weight: 5 },
      keywordIndex: index,
      fetchKeywordChunks,
      sourceFiles: {
        files: ["a.txt", "hr/izin raporu.txt"],
        folder: "/app/data/collections/c1",
        listed: ["a.txt", "b.txt", "hr/izin raporu.txt"],
        documents: [
          { name: "a.txt", sourcePath: SOURCE_PATHS.a! },
          { name: "hr/izin raporu.txt", sourcePath: SOURCE_PATHS.c! },
        ],
      },
    });
    assert.deepEqual(result.sources.map((source) => source.documentId).sort(), ["a", "c"], "no chunk of the unnamed file");
    assert.equal(result.keyword?.applied, true);
    assert.equal(result.keyword?.matches, 2);
    index.close();
  });

  it("searches the whole collection when no file is named", async () => {
    const vectorStoreAdapter = fakeVectorStoreAdapter({ count: 2, search: [] });
    await retrieveSources("an ordinary question", {
      collectionName: "rag_default_c1",
      ...EMBEDDING,
      runtimeConfig: config,
      vectorStoreAdapter,
    });
    assert.deepEqual(vectorStoreAdapter.sourcePathFilterCalls, []);
    assert.equal(vectorStoreAdapter.searchCalls[0]!.filter, undefined);
    assert.deepEqual(vectorStoreAdapter.distinctSourcePathsCalls, [], "no read of stored paths without a file limit");
  });

  // The three ways a search that named documents can come back with nothing.
  const named = {
    files: ["contract.pdf", "hr/izin raporu.pdf"],
    folder: "/srv/rag/data/collections/c1",
    listed: ["contract.pdf", "hr/izin raporu.pdf"],
    documents: [
      { name: "contract.pdf", sourcePath: "/srv/rag/data/collections/c1/contract.pdf" },
      { name: "hr/izin raporu.pdf", sourcePath: "/srv/rag/data/collections/c1/hr/izin raporu.pdf" },
    ],
  };

  it("answers the re-index error when the named documents' chunks are stored under another root", async () => {
    // The index was built under the Docker root and read from a checkout: the filter matches none of its chunks.
    const vectorStoreAdapter = fakeVectorStoreAdapter({
      count: 2,
      search: [],
      storedSourcePaths: [
        "/app/data/collections/c1/contract.pdf",
        "/app/data/collections/c1/hr/izin raporu.pdf",
        "/app/data/collections/c1/other.txt",
      ],
    });
    await assert.rejects(
      () => retrieveSources("how many leave days?", {
        collectionName: "rag_default_c1",
        ...EMBEDDING,
        runtimeConfig: config,
        vectorStoreAdapter,
        sourceFiles: named,
      }),
      (error: unknown) => {
        assert.ok(error instanceof RagQueryError);
        assert.equal(error.code, "SEARCH_FILES_ROOT_MISMATCH");
        assert.equal(error.statusCode, 409);
        assert.deepEqual(error.details, { documents: 2, files: ["contract.pdf", "hr/izin raporu.pdf"] });
        // The message names the fix and carries no server path.
        assert.match(error.message, /re-index/i);
        assert.equal(error.message.includes("/app/data"), false);
        return true;
      },
    );
    assert.deepEqual(vectorStoreAdapter.distinctSourcePathsCalls, [{ collectionName: "rag_default_c1", timeoutMs: config.ragTimeoutMs }]);
  });

  it("answers the error from an index of thousands of chunks whose named documents come last", async () => {
    // The check reads every stored path of the collection, not the chunks the database gives first: here a real
    // adapter (the in-memory one) holds 1_500 chunks of other files, all written before the two of the named
    // documents, and all of them under another root. A read bounded by any count would stop long before them.
    const store = createMemoryVectorStoreAdapter();
    const name = "rag_default_c1";
    await store.createCollection({ name, distanceMetric: "cosine" });
    const others = Array.from({ length: 1_500 }, (_, index) => new Document({
      id: `other:${index}`,
      pageContent: `another passage ${index}`,
      metadata: { documentId: `other-${index}`, chunkIndex: index, sourcePath: `/app/data/collections/c1/other-${index}.txt` },
    }));
    const last = others.length;
    const mine = named.documents.map((document, index) => new Document({
      id: `mine:${index}`,
      pageContent: `the named passage ${index}`,
      metadata: {
        documentId: `mine-${index}`,
        chunkIndex: last + index,
        sourcePath: document.sourcePath.replace("/srv/rag/", "/app/"),
      },
    }));
    const embeddings = { embedDocuments: async (texts: string[]) => texts.map(() => [1, 0]), embedQuery: async () => [1, 0] };
    await store.vectorStore(name, embeddings as never).addVectors(
      [...others, ...mine].map(() => [1, 0]),
      [...others, ...mine],
      { ids: [...others, ...mine].map((document) => document.id!) },
    );
    // The search itself finds nothing (the filter matches none of these paths); only the store's search is faked.
    const vectorStoreAdapter = { ...store, vectorStore: () => fakeVectorStore([]) } as unknown as Parameters<typeof retrieveSources>[1]["vectorStoreAdapter"];

    await assert.rejects(
      () => retrieveSources("how many leave days?", {
        collectionName: name,
        ...EMBEDDING,
        runtimeConfig: config,
        vectorStoreAdapter,
        sourceFiles: named,
      }),
      (error: unknown) => {
        assert.ok(error instanceof RagQueryError);
        assert.equal(error.code, "SEARCH_FILES_ROOT_MISMATCH");
        assert.deepEqual(error.details, { documents: 2, files: ["contract.pdf", "hr/izin raporu.pdf"] });
        return true;
      },
    );
    await store.deleteCollection({ name });
  });

  it("searches the named documents where the index stores them, when another root built the index", async () => {
    // The index was built by a server that saw the collection's folder under another root (the Docker stack sees
    // this very folder as /app/data/collections/c1), so its chunks carry that root's paths and the filter this
    // server builds for them matches none. The chunks ARE the named documents': the search runs on the paths the
    // index stores, and they come back, instead of a 409 that sends the owner to re-index an index that is fine.
    const store = createMemoryVectorStoreAdapter();
    const name = "rag_default_c1";
    await store.createCollection({ name, distanceMetric: "cosine" });
    // The vector of the mocked query embedding of this file, so every chunk is at distance 0.
    const embeddings = { embedDocuments: async (texts: string[]) => texts.map(() => [0.1, 0.2, 0.3]), embedQuery: async () => [0.1, 0.2, 0.3] };
    const chunks = named.documents.map((document, index) => new Document({
      id: `mine:${index}`,
      pageContent: `the leave policy of ${document.name}`,
      metadata: {
        documentId: `mine-${index}`,
        chunkIndex: index,
        sourcePath: document.sourcePath.replace("/srv/rag/", "/app/"),
      },
    }));
    await store.vectorStore(name, embeddings as never).addVectors(
      chunks.map(() => [0.1, 0.2, 0.3]),
      chunks,
      { ids: chunks.map((chunk) => chunk.id!) },
    );

    const result = await retrieveSources("how many leave days?", {
      collectionName: name,
      ...EMBEDDING,
      runtimeConfig: config,
      vectorStoreAdapter: store,
      sourceFiles: named,
    });

    assert.deepEqual(result.sources.map((source) => source.documentId).sort(), ["mine-0", "mine-1"],
      "the named documents' chunks, found under the paths the index stores");
    // A chunk's stored path that is under a root this server does not have is cited by its file name: no server
    // path leaves the API (src/paths.ts publicSourcePath), so the answer names the document and not the root.
    assert.deepEqual(result.sources.map((source) => source.sourcePath).sort(), ["contract.pdf", "izin raporu.pdf"]);
    await store.deleteCollection({ name });
  });

  it("searches a folder's documents where the index stores them, and answers the error only when it holds none", async () => {
    // A folder entry is expanded into the documents under it before the search, so from here on it is an ordinary
    // named-document search: the documents the index holds under another root come back, and only a folder whose
    // documents the index holds under no path at all is the re-index answer.
    const fromFolder = {
      files: ["hr/"],
      folder: "/srv/rag/data/collections/c1",
      listed: ["contract.pdf", "hr/izin raporu.pdf"],
      documents: [
        { name: "hr/izin raporu.pdf", sourcePath: "/srv/rag/data/collections/c1/hr/izin raporu.pdf" },
      ],
    };
    const store = createMemoryVectorStoreAdapter();
    const collectionName = "rag_default_c1";
    await store.createCollection({ name: collectionName, distanceMetric: "cosine" });
    const embeddings = { embedDocuments: async (texts: string[]) => texts.map(() => [0.1, 0.2, 0.3]), embedQuery: async () => [0.1, 0.2, 0.3] };
    await store.vectorStore(collectionName, embeddings as never).addVectors([[0.1, 0.2, 0.3]], [new Document({
      id: "folder:0",
      pageContent: "the leave policy of the folder",
      metadata: { documentId: "folder-0", chunkIndex: 0, sourcePath: "/app/data/collections/c1/hr/izin raporu.pdf" },
    })], { ids: ["folder:0"] });

    const found = await retrieveSources("how many leave days?", {
      collectionName,
      ...EMBEDDING,
      runtimeConfig: config,
      vectorStoreAdapter: store,
      sourceFiles: fromFolder,
    });
    assert.deepEqual(found.sources.map((source) => source.documentId), ["folder-0"],
      "the folder's document, found under the path the index stores");
    await store.deleteCollection({ name: collectionName });

    // The same folder, an index that stores the document under another root but gives no chunk for it: the 409,
    // naming the document the folder stands for and not the folder entry itself.
    const empty = fakeVectorStoreAdapter({
      count: 1,
      search: [],
      storedSourcePaths: ["/app/data/collections/c1/hr/izin raporu.pdf", "/app/data/collections/c1/contract.pdf"],
    });
    await assert.rejects(
      () => retrieveSources("how many leave days?", {
        collectionName,
        ...EMBEDDING,
        runtimeConfig: config,
        vectorStoreAdapter: empty,
        sourceFiles: fromFolder,
      }),
      (error: unknown) => {
        assert.ok(error instanceof RagQueryError);
        assert.equal(error.code, "SEARCH_FILES_ROOT_MISMATCH");
        assert.deepEqual(error.details, { documents: 1, files: ["hr/izin raporu.pdf"] });
        return true;
      },
    );
  });

  it("keeps every filter of the second search within maxSearchFiles, searching the stored paths in batches", async () => {
    // The setting bounds what a request names; the second search's list adds the paths the index stores the named
    // documents under, and one document can sit under several roots (an index built by more than one server, or
    // copied from one to another). Two documents under three roots each: eight paths against a limit of four, so no
    // one database call may be handed more paths than a request may name — and every root's chunks still come back.
    const roots = ["/app/data/collections/c1", "/home/dev/radar-rag/data/collections/c1", "/mnt/rag/c1"];
    const store = createMemoryVectorStoreAdapter();
    const collectionName = "rag_default_c1";
    await store.createCollection({ name: collectionName, distanceMetric: "cosine" });
    const embeddings = { embedDocuments: async (texts: string[]) => texts.map(() => [0.1, 0.2, 0.3]), embedQuery: async () => [0.1, 0.2, 0.3] };
    const chunks = named.documents.flatMap((document, documentIndex) => roots.map((root, rootIndex) => new Document({
      id: `mine-${documentIndex}:${rootIndex}`,
      pageContent: `the leave policy of ${document.name} under the root ${root}`,
      metadata: {
        documentId: `mine-${documentIndex}`,
        chunkIndex: documentIndex * roots.length + rootIndex,
        sourcePath: `${root}/${document.name}`,
      },
    })));
    await store.vectorStore(collectionName, embeddings as never).addVectors(
      chunks.map(() => [0.1, 0.2, 0.3]),
      chunks,
      { ids: chunks.map((chunk) => chunk.id!) },
    );

    const filterInputs: string[][] = [];
    const vectorStoreAdapter = {
      ...store,
      sourcePathFilter: async (input: { collectionName: string; sourcePaths: readonly string[] }) => {
        filterInputs.push([...input.sourcePaths]);
        return store.sourcePathFilter(input);
      },
    } as unknown as Parameters<typeof retrieveSources>[1]["vectorStoreAdapter"];

    const result = await retrieveSources("how many leave days?", {
      collectionName,
      ...EMBEDDING,
      runtimeConfig: { ...config, maxSearchFiles: 4 },
      vectorStoreAdapter,
      sourceFiles: named,
      k: 10,
    });

    // The first filter is the first search, on the documents' own paths; the ones after it are the second search's.
    assert.deepEqual(filterInputs[0], named.documents.map((document) => document.sourcePath));
    const batches = filterInputs.slice(1);
    for (const paths of batches) {
      assert.ok(paths.length <= 4, `one filter carried ${paths.length} paths, more than the limit of 4`);
    }
    assert.ok(batches.length > 1, `the stored paths were searched in batches, in ${batches.length} filter calls`);
    const everyPath = [...named.documents.map((document) => document.sourcePath), ...chunks.map((chunk) => String(chunk.metadata.sourcePath))];
    assert.deepEqual([...batches.flat()].sort(), [...everyPath].sort(), "every path was searched exactly once");
    assert.deepEqual(new Set(result.sources.map((source) => source.documentId)), new Set(["mine-0", "mine-1"]),
      "the chunks of both documents, under every root, came back");
    await store.deleteCollection({ name: collectionName });
  });

  it("hands the keyword index the same file bound the vector filters are held to", async () => {
    // The keyword half of a hybrid search reads the same list of paths, so the bound has to reach its SQL too and
    // not stop at the vector store's filter: there, a longer list is searched in batches of that many.
    const calls: Array<{ sourcePaths: readonly string[] | undefined; maxSourcePathsPerQuery: number | undefined }> = [];
    const keywordIndex = {
      hasTable: () => true,
      search: (_collection: string, _query: string, _limit: number, sourcePaths?: readonly string[], maxSourcePathsPerQuery?: number) => {
        calls.push({ sourcePaths, maxSourcePathsPerQuery });
        return [];
      },
    } as unknown as KeywordIndex;
    const vectorStoreAdapter = fakeVectorStoreAdapter({ count: 1, search: [] });
    await retrieveSources("the ZX77 spare part", {
      collectionName: "rag_default_c1",
      ...EMBEDDING,
      runtimeConfig: { ...config, maxSearchFiles: 7 },
      vectorStoreAdapter,
      hybrid: { weight: 5 },
      keywordIndex,
      fetchKeywordChunks: async () => [],
      sourceFiles: named,
    });
    assert.equal(calls.length, 1, "the keyword search ran once");
    assert.deepEqual(calls[0]!.sourcePaths, named.documents.map((document) => document.sourcePath), "the same files the vector search read");
    assert.equal(calls[0]!.maxSourcePathsPerQuery, 7, "the bound of the setting, not an open-ended list");
  });

  it("answers the search as before when the chunks are under this server's root", async () => {
    // Valid names, chunks stored under the current root, and none of them within the threshold: nothing to say.
    const vectorStoreAdapter = fakeVectorStoreAdapter({
      count: 2,
      search: [],
      storedSourcePaths: named.documents.map((document) => document.sourcePath),
    });
    const result = await retrieveSources("an unrelated question", {
      collectionName: "rag_default_c1",
      ...EMBEDDING,
      runtimeConfig: config,
      vectorStoreAdapter,
      sourceFiles: named,
    });
    assert.deepEqual(result.sources, []);
    assert.deepEqual(vectorStoreAdapter.distinctSourcePathsCalls, [{ collectionName: "rag_default_c1", timeoutMs: config.ragTimeoutMs }],
      "the check ran, and found the chunks of this server");
  });

  it("leaves a search whose chunks are all above the distance threshold alone", async () => {
    // The chunks came back (so the filter matched) and the threshold left them out: today's answer, no read.
    const chunk = new Document({
      id: "a:0",
      pageContent: "a passage",
      metadata: { documentId: "a", chunkIndex: 0, sourcePath: named.documents[0]!.sourcePath },
    });
    const vectorStoreAdapter = fakeVectorStoreAdapter({
      count: 1,
      search: [[chunk, 2.5]],
      storedSourcePaths: ["/app/data/collections/c1/contract.pdf"],
    });
    const result = await retrieveSources("an unrelated question", {
      collectionName: "rag_default_c1",
      ...EMBEDDING,
      runtimeConfig: { ...config, retrievalDistanceThreshold: 1.2 },
      vectorStoreAdapter,
      sourceFiles: named,
    });
    assert.deepEqual(result.sources, [], "the threshold still decides");
    assert.equal(result.thresholdLeftOut, 1);
    assert.deepEqual(vectorStoreAdapter.distinctSourcePathsCalls, [], "a search that found chunks is never slowed by the check");
  });
});

// A collection that holds two documents whose names end the same way (`notes.md` and `hr/notes.md`): a search of
// one may never be answered with the other's passages, whatever root the index was built under.
describe("a search that names a document another document shares its name with", () => {
  const name = "rag_default_c1";
  /** The query embedding the mocked `BuiltinEmbeddings.embedQuery` answers, so every chunk is at distance 0. */
  const embeddings = { embedDocuments: async (texts: string[]) => texts.map(() => [0.1, 0.2, 0.3]), embedQuery: async () => [0.1, 0.2, 0.3] };

  /** A collection whose index holds one chunk, `text`, stored at `storedPath`. */
  async function storeWith(storedPath: string, text: string): Promise<VectorStoreAdapter> {
    const store = createMemoryVectorStoreAdapter();
    await store.createCollection({ name, distanceMetric: "cosine" });
    const chunk = new Document({
      id: "chunk:0",
      pageContent: text,
      metadata: { documentId: "the-other-document", chunkIndex: 0, sourcePath: storedPath },
    });
    await store.vectorStore(name, embeddings as never).addVectors([[0.1, 0.2, 0.3]], [chunk], { ids: [chunk.id!] });
    return store;
  }

  it("does not answer a sub-folder's document for a name the collection also holds at its root", async () => {
    // The collection holds `notes.md` and `hr/notes.md`; the index has the second one's chunk and none of the
    // first. A search of `notes.md` finds no chunk, and the check must not take `hr/notes.md`'s stored path for
    // it — that would answer the search with another document's passages.
    const folder = "C:/Codes/radar-rag/data/collections/c1";
    const vectorStoreAdapter = await storeWith(`${folder}/hr/notes.md`, "the hr note");
    const result = await retrieveSources("the note", {
      collectionName: name,
      ...EMBEDDING,
      runtimeConfig: config,
      vectorStoreAdapter,
      sourceFiles: { files: ["notes.md"], folder, listed: ["notes.md", "hr/notes.md"], documents: [{ name: "notes.md", sourcePath: `${folder}/notes.md` }] },
    });
    assert.deepEqual(result.sources, [], "notes.md has no chunk in the index, so nothing is answered");
  });

  it("does not answer a sub-folder's document under another root either", async () => {
    // The same collection, indexed under the Docker root: the stored path is another root's, which is what the
    // other-root check is for — but it is another document's path, not this document's.
    const folder = "C:/Codes/radar-rag/data/collections/c1";
    const vectorStoreAdapter = await storeWith("/app/data/collections/c1/hr/notes.md", "the hr note");
    const result = await retrieveSources("the note", {
      collectionName: name,
      ...EMBEDDING,
      runtimeConfig: config,
      vectorStoreAdapter,
      sourceFiles: { files: ["notes.md"], folder, listed: ["notes.md", "hr/notes.md"], documents: [{ name: "notes.md", sourcePath: `${folder}/notes.md` }] },
    });
    assert.deepEqual(result.sources, [], "hr/notes.md is another document of the collection, under any root");
  });

  it("still answers the document that lives in the sub-folder, on either root", async () => {
    // The fix is not "no sub-folder path": the document the request names by its full name comes back.
    const folder = "C:/Codes/radar-rag/data/collections/c1";
    for (const storedPath of [`${folder}/hr/notes.md`, "/app/data/collections/c1/hr/notes.md"]) {
      const vectorStoreAdapter = await storeWith(storedPath, "the hr note");
      const result = await retrieveSources("the note", {
        collectionName: name,
        ...EMBEDDING,
        runtimeConfig: config,
        vectorStoreAdapter,
        sourceFiles: { files: ["hr/notes.md"], folder, listed: ["notes.md", "hr/notes.md"], documents: [{ name: "hr/notes.md", sourcePath: `${folder}/hr/notes.md` }] },
      });
      assert.deepEqual(result.sources.map((source) => source.documentId), ["the-other-document"], storedPath);
    }
  });

  it("does not answer a server folder collection's sub-folder namesake for its own document", async () => {
    // A folder collection reads <source folders root>/hr, and holds `notes.md` and `policies/notes.md` there. Its
    // documents are named by their path inside that folder, so the same rule applies to a path of another root.
    const folder = "D:/rag/server-folders/hr";
    const vectorStoreAdapter = await storeWith("E:/backup/server-folders/hr/policies/notes.md", "the policy note");
    const result = await retrieveSources("the note", {
      collectionName: name,
      ...EMBEDDING,
      runtimeConfig: config,
      vectorStoreAdapter,
      sourceFiles: {
        files: ["notes.md"],
        folder,
        listed: ["notes.md", "policies/notes.md"],
        documents: [{ name: "notes.md", sourcePath: `${folder}/notes.md` }],
      },
    });
    assert.deepEqual(result.sources, [], "policies/notes.md is another document of a folder collection");
  });
});