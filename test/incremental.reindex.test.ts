import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { buildKeywordQuery, SqliteKeywordIndex, type KeywordIndex } from "../src/keywordIndex/index.js";
import { Document } from "@langchain/core/documents";
import { DEFAULT_JSON_MAPPING } from "../src/ingestion/jsonMapping.js";
import { buildPhysicalCollection } from "../src/indexing/buildPhysicalCollection.js";
import { decideIndexMode, groupReusableFiles, normalizeEmbeddingEndpoint } from "../src/indexing/incremental.js";
import { inProcessParser } from "../src/ingestion/parsingWorkerHost.js";
import { INDEX_FORMAT_VERSION, indexFormatFingerprint } from "../src/ingestion/chunking.js";
import { config } from "../src/config.js";
import { type IndexReader, type IndexedChunk } from "../src/vectorStores/types.js";
import type { CollectionIndexSnapshot, CreateIndexJobEventInput, IndexJobPlan, RagCollection } from "../src/collections/types.js";

const snapshot: CollectionIndexSnapshot = {
  distanceMetric: "l2",
  chunkSize: 200,
  chunkOverlap: 20,
  embeddingProvider: "builtin",
  embeddingModel: "model-a",
  embeddingServiceId: null,
  formatVersion: INDEX_FORMAT_VERSION,
  formatFingerprint: indexFormatFingerprint(),
};

const same = {
  requestedMode: "auto" as const,
  activePhysicalCollection: "rag_old",
  activeSnapshot: snapshot,
  target: { provider: "builtin" as const, model: "model-a" },
  chunkSize: 200,
  chunkOverlap: 20,
  distanceMetric: "l2" as const,
  formatFingerprint: indexFormatFingerprint(),
  ocr: false,
  ocrLanguages: null,
};

describe("decideIndexMode", () => {
  it("is incremental when nothing that shapes chunks or vectors changed", () => {
    assert.deepEqual(decideIndexMode(same), { mode: "incremental", fullReason: null });
  });

  it("rebuilds everything, with the reason, when anything differs", () => {
    const cases: Array<[Parameters<typeof decideIndexMode>[0], string]> = [
      [{ ...same, requestedMode: "full" }, "requested"],
      [{ ...same, activePhysicalCollection: undefined }, "no_active_index"],
      [{ ...same, activeSnapshot: null }, "snapshot_missing"],
      [{ ...same, activeSnapshot: { ...snapshot, formatVersion: undefined } }, "format_version_changed"],
      [{ ...same, activeSnapshot: { ...snapshot, formatVersion: INDEX_FORMAT_VERSION + 1 } }, "format_version_changed"],
      [{ ...same, target: { provider: "builtin", model: "model-b" } }, "embedding_changed"],
      [{ ...same, target: { provider: "openai-compatible", model: "model-a" } }, "embedding_changed"],
      [{
        ...same,
        activeSnapshot: { ...snapshot, embeddingProvider: "openai-compatible", embeddingServiceId: "svc-1" },
        target: { provider: "openai-compatible", model: "model-a", serviceId: "svc-2" },
      }, "embedding_changed"],
      [{ ...same, chunkSize: 300 }, "chunk_settings_changed"],
      [{ ...same, chunkOverlap: 0 }, "chunk_settings_changed"],
      [{ ...same, distanceMetric: "cosine" }, "distance_metric_changed"],
      // The server now writes to another database: the active index is not there to copy from.
      [{ ...same, vectorStore: "pgvector" }, "vector_store_changed"],
      [{ ...same, activeSnapshot: { ...snapshot, vectorStore: "pgvector" }, vectorStore: "chroma" }, "vector_store_changed"],
      // A loader or splitter package upgrade, or a snapshot from before the fingerprint.
      [{ ...same, formatFingerprint: `${indexFormatFingerprint()};pdf-parse@99.0.0` }, "format_version_changed"],
      [{ ...same, activeSnapshot: { ...snapshot, formatFingerprint: undefined } }, "format_version_changed"],
      // Same service id and model, another server behind it (or a snapshot that does not say which).
      [{
        ...same,
        activeSnapshot: { ...snapshot, embeddingProvider: "openai-compatible", embeddingServiceId: "svc-1", embeddingEndpoint: "http://old.test/v1" },
        target: { provider: "openai-compatible", model: "model-a", serviceId: "svc-1" },
        embeddingEndpoint: "http://new.test/v1",
      }, "embedding_changed"],
      [{
        ...same,
        activeSnapshot: { ...snapshot, embeddingProvider: "openai-compatible", embeddingServiceId: "svc-1" },
        target: { provider: "openai-compatible", model: "model-a", serviceId: "svc-1" },
        embeddingEndpoint: "http://new.test/v1",
      }, "embedding_changed"],
    ];
    for (const [input, reason] of cases) {
      assert.deepEqual(decideIndexMode(input), { mode: "full", fullReason: reason }, reason);
    }
  });

  it("copies from the previous database while the server still reads it (a switch)", () => {
    assert.deepEqual(
      decideIndexMode({ ...same, vectorStore: "pgvector", activeIndexVectorStore: "chroma" }),
      { mode: "incremental", fullReason: null },
    );
    // The active index is in neither the database written to nor the one read during the switch.
    assert.deepEqual(
      decideIndexMode({ ...same, activeSnapshot: { ...snapshot, vectorStore: "qdrant" }, vectorStore: "pgvector", activeIndexVectorStore: "chroma" }),
      { mode: "full", fullReason: "vector_store_changed" },
    );
  });

  it("copies from an index in the same database; a snapshot without one is chroma", () => {
    assert.equal(decideIndexMode({ ...same, vectorStore: "chroma" }).mode, "incremental");
    assert.equal(decideIndexMode({ ...same, activeSnapshot: { ...snapshot, vectorStore: "pgvector" }, vectorStore: "pgvector" }).mode, "incremental");
  });

  it("stays incremental when only the OCR settings changed, and says so", () => {
    // The switch on (the active index has no OCR: a snapshot without one means off), and its languages.
    assert.deepEqual(decideIndexMode({ ...same, ocr: true, ocrLanguages: ["eng"] }), {
      mode: "incremental", fullReason: null, ocrChanged: true,
    });
    assert.deepEqual(decideIndexMode({ ...same, activeSnapshot: { ...snapshot, ocr: true, ocrLanguages: ["eng"] } }), {
      mode: "incremental", fullReason: null, ocrChanged: true,
    });
    assert.deepEqual(decideIndexMode({
      ...same,
      activeSnapshot: { ...snapshot, ocr: true, ocrLanguages: ["eng"] },
      ocr: true,
      ocrLanguages: ["tur"], jsonMapping: DEFAULT_JSON_MAPPING,
    }), { mode: "incremental", fullReason: null, ocrChanged: true });
    // Unchanged settings carry no flag: an index built with OCR on matches a build with OCR on, whatever its
    // fingerprint says (its OCR part is the tesseract versions, in it only because OCR was on).
    assert.deepEqual(decideIndexMode(same), { mode: "incremental", fullReason: null });
    assert.deepEqual(decideIndexMode({
      ...same,
      activeSnapshot: { ...snapshot, ocr: true, ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING, formatFingerprint: indexFormatFingerprint({ ocr: true }) },
      ocr: true,
      ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING,
      formatFingerprint: indexFormatFingerprint({ ocr: true }),
    }), { mode: "incremental", fullReason: null });
    // A changed chunk shaping setting still rebuilds everything: the OCR files are read again, but these are not.
    assert.deepEqual(decideIndexMode({ ...same, ocr: true, ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING, chunkSize: 300 }), {
      mode: "full", fullReason: "chunk_settings_changed",
    });
    // An upgraded loader or splitter, or a snapshot without a fingerprint, is still a full rebuild.
    assert.deepEqual(decideIndexMode({ ...same, ocr: true, formatFingerprint: `${indexFormatFingerprint({ ocr: true })};pdf-parse@99.0.0` }), {
      mode: "full", fullReason: "format_version_changed",
    });
    assert.deepEqual(decideIndexMode({ ...same, activeSnapshot: { ...snapshot, formatFingerprint: undefined }, ocr: true }), {
      mode: "full", fullReason: "format_version_changed",
    });
  });

  it("is incremental when OCR settings are effectively unchanged", () => {
    assert.equal(decideIndexMode({
      ...same,
      activeSnapshot: { ...snapshot, ocr: true, ocrLanguages: ["eng"] },
      ocr: true,
      ocrLanguages: ["ENG"], jsonMapping: DEFAULT_JSON_MAPPING,
    }).mode, "incremental");
    // Languages stored while OCR is off do not shape chunks and therefore do not force a rebuild.
    assert.equal(decideIndexMode({
      ...same,
      activeSnapshot: { ...snapshot, ocr: false, ocrLanguages: ["tur"] },
      ocr: false,
      ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING,
    }).mode, "incremental");
  });

  it("reads the files that need OCR again when a stored OCR language list cannot be normalized", () => {
    // More languages than this version allows: the job stays incremental, those files are read again with the
    // settings it has now, and the rest is copied. No reason forces a rebuild (ocr_changed is gone from the code).
    assert.deepEqual(decideIndexMode({
      ...same,
      activeSnapshot: { ...snapshot, ocr: true, ocrLanguages: ["eng", "tur", "fra", "deu", "spa", "ita"] },
      ocr: true,
      ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING,
    }), { mode: "incremental", fullReason: null, ocrChanged: true });
    // The same, with OCR switched off since the index was built.
    assert.deepEqual(decideIndexMode({
      ...same,
      activeSnapshot: { ...snapshot, ocr: true, ocrLanguages: ["kur"] },
      ocr: false,
      ocrLanguages: null,
    }), { mode: "incremental", fullReason: null, ocrChanged: true });
  });

  it("stays incremental when only the JSON record mapping changed, and says so", () => {
    // An index from before the setting existed used the default mapping, so a default build can still copy from it.
    assert.deepEqual(decideIndexMode({ ...same, jsonMapping: DEFAULT_JSON_MAPPING }), { mode: "incremental", fullReason: null });
    assert.deepEqual(decideIndexMode({
      ...same,
      activeSnapshot: { ...snapshot, jsonMapping: DEFAULT_JSON_MAPPING },
      jsonMapping: { textField: "body", idField: "key", metadataFields: ["category"] },
    }), { mode: "incremental", fullReason: null, jsonMappingChanged: true });
    // Normalization keeps a reordering or repetition of the same metadata fields from counting as a change.
    assert.deepEqual(decideIndexMode({
      ...same,
      activeSnapshot: { ...snapshot, jsonMapping: { textField: "body", idField: "key", metadataFields: ["category"] } },
      jsonMapping: { textField: "body", idField: "key", metadataFields: ["category", "category"] },
    }), { mode: "incremental", fullReason: null });
  });

  it("copies from an openai-compatible index built on the same endpoint", () => {
    assert.equal(decideIndexMode({
      ...same,
      activeSnapshot: { ...snapshot, embeddingProvider: "openai-compatible", embeddingServiceId: "svc-1", embeddingEndpoint: "http://embed.test/v1" },
      target: { provider: "openai-compatible", model: "model-a", serviceId: "svc-1" },
      embeddingEndpoint: normalizeEmbeddingEndpoint("http://EMBED.test/v1/"),
    }).mode, "incremental");
  });

  it("never treats a missing service id as the server service", () => {
    const serverSnapshot = { ...snapshot, embeddingProvider: "openai-compatible" as const, embeddingServiceId: "server" };
    assert.equal(decideIndexMode({
      ...same,
      activeSnapshot: serverSnapshot,
      target: { provider: "openai-compatible", model: "model-a", serviceId: "server" },
    }).mode, "incremental");
    assert.equal(decideIndexMode({
      ...same,
      activeSnapshot: serverSnapshot,
      target: { provider: "openai-compatible", model: "model-a", serviceId: null },
    }).fullReason, "embedding_changed");
  });
});

describe("groupReusableFiles", () => {
  const chunk = (id: string, metadata: IndexedChunk["metadata"]): IndexedChunk => ({ id, metadata });

  it("groups by file and document in chunkIndex order", () => {
    const files = groupReusableFiles([
      chunk("b", { sourcePath: "/a.pdf", sourceHash: "h", documentId: "d2", chunkIndex: 5 }),
      chunk("a", { sourcePath: "/a.pdf", sourceHash: "h", documentId: "d1", chunkIndex: 3 }),
      chunk("c", { sourcePath: "/a.pdf", sourceHash: "h", documentId: "d1", chunkIndex: 4 }),
    ]);
    const file = files.get("/a.pdf")!;
    assert.equal(file.chunkCount, 3);
    assert.deepEqual(file.documents.map((document) => [document.documentId, document.chunks.map((c) => c.id)]), [
      ["d1", ["a", "c"]],
      ["d2", ["b"]],
    ]);
  });

  it("skips files with mixed hashes or missing ordering metadata", () => {
    const files = groupReusableFiles([
      chunk("a", { sourcePath: "/x.txt", sourceHash: "h1", documentId: "d", chunkIndex: 0 }),
      chunk("b", { sourcePath: "/x.txt", sourceHash: "h2", documentId: "d", chunkIndex: 1 }),
      chunk("c", { sourcePath: "/y.txt", sourceHash: "h", documentId: "d", chunkIndex: "1" as unknown as number }),
      chunk("d", { sourceHash: "h", documentId: "d", chunkIndex: 0 }),
    ]);
    assert.equal(files.size, 0);
  });

  it("skips a file with a gap in its chunk indexes", () => {
    const files = groupReusableFiles([
      chunk("a", { sourcePath: "/gap.txt", sourceHash: "h", documentId: "d", chunkIndex: 0 }),
      chunk("c", { sourcePath: "/gap.txt", sourceHash: "h", documentId: "d", chunkIndex: 2 }),
      chunk("f", { sourcePath: "/ok.txt", sourceHash: "h", documentId: "d", chunkIndex: 4 }),
      chunk("g", { sourcePath: "/ok.txt", sourceHash: "h", documentId: "d", chunkIndex: 5 }),
    ]);
    assert.deepEqual([...files.keys()], ["/ok.txt"]);
  });
});

/** Deterministic vectors from the text, so a copied and a recomputed vector of the same chunk are equal. */
function vectorOf(text: string): number[] {
  const digest = createHash("sha256").update(text).digest();
  return [digest[0]! / 255, digest[1]! / 255, digest[2]! / 255];
}

type StoredRecord = { id: string; document: string; metadata: Record<string, unknown>; vector: number[] };

/** What Chroma stores from LangChain's addVectors: loc flattened into locFrom/locTo. */
function storedMetadata(metadata: Record<string, any>): Record<string, unknown> {
  const { loc, ...rest } = metadata;
  return {
    ...rest,
    ...(loc?.lines?.from !== undefined ? { locFrom: loc.lines.from } : {}),
    ...(loc?.lines?.to !== undefined ? { locTo: loc.lines.to } : {}),
  };
}

/** An in-memory physical collection; also the active index reader of the next build. */
function memoryStore(records: StoredRecord[] = []) {
  const reads = { lists: 0, chunkIds: 0, largestRead: 0 };
  const reader: IndexReader = {
    async listChunks() {
      reads.lists += 1;
      // Id and metadata only, as Chroma lists them for an incremental re-index.
      return records.map(({ id, metadata }) => ({ id, metadata: { ...metadata } as IndexedChunk["metadata"] }));
    },
    async count() {
      return records.length;
    },
    async getChunks(ids) {
      reads.chunkIds += ids.length;
      reads.largestRead = Math.max(reads.largestRead, ids.length);
      const byId = new Map(records.map((record) => [record.id, record]));
      return new Map(ids.filter((id) => byId.has(id)).map((id) => {
        const record = byId.get(id)!;
        return [id, { document: record.document, embedding: record.vector }];
      }));
    },
  };
  return { records, reads, reader };
}

/** Uploads root of each test collection: a collection's documents are in <uploadsDir>/<id>. */
const uploadsDirOf = new Map<string, string>();

/** A collection whose documents are the files in `folder` (its id is the folder's name, its uploads root the parent). */
const baseCollection = (folder: string): RagCollection => {
  const id = path.basename(folder);
  uploadsDirOf.set(id, path.dirname(folder));
  return {
  id,
  tenantId: "default",
  hybridSearch: false, keywordWeight: null,
  neighbourPassages: false, neighbourWindow: null, mmr: false, mmrLambda: null,
  ocr: false, ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING,
  displayName: "Incremental",
  status: "ready",
  sourceFolder: null,
  documentsChanged: true,
  embeddingProvider: "builtin",
  embeddingModel: "model-a",
  distanceMetric: "l2",
  storeConfiguration: { hnsw: { space: "l2" } },
  chunkSize: 200,
  chunkOverlap: 20,
  retrievalK: 5,
  retrievalDistanceThreshold: 1,
  createdBy: "test",
  createdAt: "2026-11-21T00:00:00.000Z",
  updatedAt: "2026-11-21T00:00:00.000Z",
  };
};

async function runBuild(input: {
  collection: RagCollection;
  version: string;
  active?: ReturnType<typeof memoryStore>;
  mode?: "auto" | "full";
  signal?: AbortSignal;
  onEvent?: (event: CreateIndexJobEventInput) => void;
  /** Collects the physical collections the build deletes (a failed build deletes its target). */
  deleted?: string[];
  keywordIndex?: KeywordIndex;
  /** Overrides the parser, for example to simulate what a reader returns when OCR is enabled. */
  parser?: typeof inProcessParser;
  /** What the collection's last index knows about each file's OCR (jobs.ts reads it from the registry). */
  knownOcrNeeds?: Map<string, boolean>;
  /** Documents taken out of search (jobs.ts reads them from the registry), relative names with "/" separators. */
  hiddenSourceFiles?: ReadonlySet<string>;
  /** Makes the vector write fail (the build then fails and cleans up). */
  failWrite?: boolean;
}) {
  const target = memoryStore();
  const embedded: string[] = [];
  const plans: IndexJobPlan[] = [];
  const ocrNeeds: Array<{ filePath: string; ocrNeed: { needed: boolean; reason: string } }> = [];
  const deleted = input.deleted ?? [];
  const result = await buildPhysicalCollection({
    collection: input.collection,
    targetPhysicalCollection: `rag_${input.version}`,
    targetVersion: input.version,
    runtimeConfig: { ...config, uploadsDir: uploadsDirOf.get(input.collection.id) ?? config.uploadsDir },
    mode: input.mode,
    signal: input.signal,
    log: () => {},
    onEvent: input.onEvent,
    onPlan: (plan) => {
      plans.push(plan);
    },
    onOcrNeeds: (needs) => { ocrNeeds.push(...needs); },
    ...(input.knownOcrNeeds ? { knownOcrNeeds: input.knownOcrNeeds } : {}),
    ...(input.hiddenSourceFiles ? { hiddenSourceFiles: input.hiddenSourceFiles } : {}),
    deps: {
      parser: input.parser ?? inProcessParser,
      createCollection: async () => {},
      deleteCollection: async ({ name }: { name: string }) => { deleted.push(name); },
      assertReadable: async () => ({ count: target.records.length }),
      keywordIndex: input.keywordIndex,
      createVectorStore: () => ({
        addVectors: async (vectors: number[][], documents: Document[], options: { ids: string[] }) => {
          if (input.failWrite) throw new Error("vector write failed");
          documents.forEach((document, index) => {
            target.records.push({
              id: options.ids[index]!,
              document: document.pageContent,
              metadata: storedMetadata(document.metadata),
              vector: vectors[index]!,
            });
          });
          return options.ids;
        },
      }) as any,
      getEmbeddings: () => ({
        embedDocuments: async (texts: string[]) => {
          embedded.push(...texts);
          return texts.map(vectorOf);
        },
      }) as any,
      openActiveIndex: () => {
        if (!input.active) throw new Error("no active index");
        return input.active.reader;
      },
    },
  });
  return { result, target, embedded, plans, deleted, ocrNeeds };
}

/** The collection as the job sees it after a build: its active index and that index's snapshot. */
function indexedCollection(collection: RagCollection, version: string): RagCollection {
  return {
    ...collection,
    activePhysicalCollection: `rag_${version}`,
    indexState: {
      status: "reindex_required",
      reindexRequired: true,
      activeSnapshot: { ...snapshot, chunkSize: collection.chunkSize, chunkOverlap: collection.chunkOverlap },
      desiredSnapshot: snapshot,
      changedFields: [],
      documentsChanged: true,
      reasons: ["documents_changed"],
      note: "",
    },
  };
}

const paragraph = (seed: string, count: number) => Array.from({ length: count }, (_, index) => (
  `${seed} paragraph ${index}: the quick brown fox number ${index} jumps over the lazy dog in section ${seed}.`
)).join("\n\n");

describe("incremental re-index", () => {
  let dir: string;

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "rag-incremental-"));
  });

  after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("copies unchanged files and gives exactly what a full re-index gives", async () => {
    const source = path.join(dir, "equivalence");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 12));
    await fs.writeFile(path.join(source, "b.md"), paragraph("beta", 8));
    await fs.writeFile(path.join(source, "c.txt"), paragraph("gamma", 6));
    await fs.writeFile(path.join(source, "e.txt"), paragraph("epsilon", 5));
    const collection = baseCollection(source);

    const first = await runBuild({ collection, version: "v1" });
    assert.equal(first.result.mode, "full");
    assert.equal(first.result.fullReason, "no_active_index");

    // b changes (more chunks than before, so later chunk indexes shift), c is deleted, d is new, a and e stay.
    await fs.writeFile(path.join(source, "b.md"), paragraph("beta-changed", 11));
    await fs.rm(path.join(source, "c.txt"));
    await fs.writeFile(path.join(source, "d.txt"), paragraph("delta", 4));

    const active = memoryStore(first.target.records);
    const events: CreateIndexJobEventInput[] = [];
    const incremental = await runBuild({
      collection: indexedCollection(collection, "v1"),
      version: "v2",
      active,
      onEvent: (event) => events.push(event),
    });
    const full = await runBuild({ collection: indexedCollection(collection, "v1"), version: "v2", active, mode: "full" });

    assert.equal(incremental.result.mode, "incremental");
    assert.equal(incremental.result.fullReason, null);
    assert.equal(full.result.mode, "full");
    assert.equal(full.result.fullReason, "requested");

    const unchangedChunks = first.target.records.filter((record) => /[\\/](a|e)\.txt$/.test(String(record.metadata.sourcePath))).length;
    assert.equal(incremental.result.reusedFileCount, 2);
    assert.equal(incremental.result.reusedChunkCount, unchangedChunks);
    // Only the changed and new files were embedded.
    assert.equal(incremental.embedded.length, incremental.result.chunkCount - unchangedChunks);
    assert.equal(active.reads.chunkIds, unchangedChunks);
    assert.ok(active.reads.largestRead <= 64, "texts and vectors are read per write slice");

    // Same counts, ids, texts, metadata and vectors as the full re-index, in the same order.
    for (const key of ["sourceDocumentCount", "parsedSourceDocumentCount", "indexedFileCount", "chunkCount"] as const) {
      assert.equal(incremental.result[key], full.result[key], key);
    }
    assert.deepEqual(incremental.target.records, full.target.records);

    assert.deepEqual(incremental.plans.at(-1), { mode: "incremental", fullReason: null, reusedFileCount: 2, reusedChunkCount: unchangedChunks });
    const codes = events.map((event) => event.code);
    assert.ok(codes.indexOf("INDEX_MODE_SELECTED") < codes.indexOf("SOURCE_ANALYSIS_STARTED"));
    const chunked = events.find((event) => event.code === "CHUNKING_COMPLETED")!;
    assert.deepEqual(
      { files: chunked.details?.reusedFileCount, chunks: chunked.details?.reusedChunkCount },
      { files: 2, chunks: unchangedChunks },
    );
    assert.deepEqual(incremental.result.indexSettings, {
      chunkSize: 200,
      chunkOverlap: 20,
      distanceMetric: "l2",
      formatVersion: INDEX_FORMAT_VERSION,
      formatFingerprint: indexFormatFingerprint(),
      embeddingEndpoint: null,
      ocr: false,
      ocrLanguages: null,
      jsonMapping: DEFAULT_JSON_MAPPING,
      // The database the build wrote to (the default adapter of this test's config).
      vectorStore: "chroma",
    });
  });

  it("reading a scanned file again gives what a full re-index with OCR gives", async () => {
    const source = path.join(dir, "ocr-enabled");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "scan.pdf"), "not a real pdf; the parser double simulates its reader");
    const collection = baseCollection(source);
    const seenLanguages: Array<readonly string[] | undefined> = [];
    const parser = {
      ...inProcessParser,
      loadFile: async (file: Parameters<typeof inProcessParser.loadFile>[0]) => {
        seenLanguages.push(file.ocr?.languages);
        const hash = createHash("sha256").update(await fs.readFile(file.filePath)).digest("hex");
        return {
          documents: [new Document({
            pageContent: file.ocr ? "visible text layer page\nscanned page text" : "visible text layer page",
            metadata: {
              chunking: "text",
              documentId: `file:test:0`,
              sourcePath: file.filePath,
              sourceType: file.sourceType,
              sourceHash: hash,
            },
          })],
          warnings: [],
          // The reader says the file has a page without a text layer, whatever this read did with OCR.
          ocrNeed: { needed: true, reason: "scanned_pages" as const },
        };
      },
    };

    const first = await runBuild({ collection, version: "v1", parser });
    assert.ok(!first.target.records.some((record) => record.document.includes("scanned page text")));
    assert.deepEqual(first.ocrNeeds.map(({ ocrNeed }) => ocrNeed), [{ needed: true, reason: "scanned_pages" }]);

    // The job asks for the OCR of the documents it read; a re-index with OCR on reads this file again (it is the
    // one that needs OCR) and copies nothing else, because the collection holds nothing else.
    const ocrCollection = { ...collection, ocr: true, ocrLanguages: ["tur"] };
    const second = await runBuild({
      collection: indexedCollection(ocrCollection, "v1"),
      version: "v2",
      active: memoryStore(first.target.records),
      parser,
      knownOcrNeeds: new Map([[path.join(source, "scan.pdf"), true]]),
    });
    const full = await runBuild({ collection: indexedCollection(ocrCollection, "v1"), version: "v2", active: memoryStore([]), mode: "full", parser });

    assert.equal(second.result.mode, "incremental");
    assert.equal(second.result.fullReason, null);
    assert.equal(second.result.reusedFileCount, 0, "the one file needs OCR, so it is read again");
    assert.equal(second.result.reusedChunkCount, 0);
    assert.deepEqual(second.target.records, full.target.records);
    assert.ok(second.target.records.some((record) => record.document.includes("scanned page text")));
    assert.deepEqual(seenLanguages, [undefined, ["tur"], ["tur"]], "the collection OCR settings reach every parser call");
  });

  it("embeds nothing when no file changed", async () => {
    const source = path.join(dir, "unchanged");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 6));
    const collection = baseCollection(source);
    const first = await runBuild({ collection, version: "v1" });
    const second = await runBuild({ collection: indexedCollection(collection, "v1"), version: "v2", active: memoryStore(first.target.records) });
    assert.equal(second.result.mode, "incremental");
    assert.equal(second.embedded.length, 0);
    assert.equal(second.result.reusedChunkCount, first.result.chunkCount);
    assert.deepEqual(
      second.target.records.map(({ id, document, vector }) => ({ id, document, vector })),
      first.target.records.map(({ id, document, vector }) => ({ id, document, vector })),
    );
  });

  it("a hidden document is neither read nor copied: the re-index gives exactly what its deletion gives", async () => {
    const source = path.join(dir, "hidden-docs");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "visible.txt"), paragraph("visible", 8));
    await fs.writeFile(path.join(source, "secret.txt"), paragraph("secret", 6));
    await fs.mkdir(path.join(source, "nested"));
    await fs.writeFile(path.join(source, "nested", "inner.txt"), paragraph("inner", 5));
    const collection = baseCollection(source);

    const first = await runBuild({ collection, version: "v1" });
    assert.equal(first.result.indexedFileCount, 3);

    // secret.txt and nested/inner.txt are taken out of search. The incremental re-index must not copy their
    // chunks from the active index (they are there), must not read them again (no re-embedding), and must give
    // exactly the index it gives when the files are simply absent — the same behaviour a folder deletion has.
    const active = memoryStore(first.target.records);
    const hidden = await runBuild({
      collection: indexedCollection(collection, "v1"),
      version: "v2",
      active,
      hiddenSourceFiles: new Set(["secret.txt", "nested/inner.txt"]),
    });
    assert.equal(hidden.result.mode, "incremental");
    assert.equal(hidden.result.indexedFileCount, 1, "only visible.txt is in the new index");
    assert.ok(
      hidden.target.records.every((record) => /[\\/]visible\.txt$/.test(String(record.metadata.sourcePath))),
      "no chunk of a hidden document is carried over",
    );
    const visibleChunks = first.target.records.filter((record) => /[\\/]visible\.txt$/.test(String(record.metadata.sourcePath))).length;
    assert.equal(hidden.result.chunkCount, visibleChunks);
    assert.equal(hidden.result.reusedFileCount, 1, "visible.txt is copied, hidden files are not");
    assert.equal(hidden.embedded.length, 0, "nothing was read again — the hidden files least of all");
    assert.equal(
      active.reads.chunkIds,
      visibleChunks,
      "only the copied file's texts and vectors were read back; the hidden files' chunks were never touched",
    );

    // And a full re-index skips them all the same (nothing copies in a full build; the skip is the scan's).
    const full = await runBuild({
      collection: indexedCollection(collection, "v1"),
      version: "v3",
      mode: "full",
      hiddenSourceFiles: new Set(["secret.txt", "nested/inner.txt"]),
    });
    assert.equal(full.result.indexedFileCount, 1);
    assert.equal(full.result.chunkCount, visibleChunks);
    assert.deepEqual(
      full.embedded.sort(),
      first.embedded.filter((text) => text.includes("visible")).sort(),
      "only visible.txt's texts were embedded",
    );
  });

  it("rebuilds everything when the active index cannot be read", async () => {
    const source = path.join(dir, "unreadable");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 3));
    const collection = baseCollection(source);
    const broken = memoryStore();
    broken.reader.listChunks = async () => {
      throw new Error("Chroma collection not found");
    };
    const run = await runBuild({ collection: indexedCollection(collection, "v1"), version: "v2", active: broken });
    assert.equal(run.result.mode, "full");
    assert.equal(run.result.fullReason, "active_index_unreadable");
    assert.equal(run.embedded.length, run.result.chunkCount);
  });

  it("stops while copying when the job is cancelled", async () => {
    const source = path.join(dir, "abort");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 200));
    const collection = baseCollection(source);
    const first = await runBuild({ collection, version: "v1" });
    assert.ok(first.result.chunkCount > 64, "needs more than one write slice");

    const controller = new AbortController();
    const active = memoryStore(first.target.records);
    const read = active.reader.getChunks.bind(active.reader);
    active.reader.getChunks = async (ids, signal) => {
      const stored = await read(ids, signal);
      controller.abort();
      return stored;
    };
    const deleted: string[] = [];
    await assert.rejects(
      runBuild({ collection: indexedCollection(collection, "v1"), version: "v2", active, signal: controller.signal, deleted }),
      /Build aborted/,
    );
    assert.deepEqual(deleted, ["rag_v2"], "the half-built version is deleted");
  });

  it("rebuilds everything when the active index lists fewer chunks than it holds", async () => {
    const source = path.join(dir, "incomplete");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 6));
    const collection = baseCollection(source);
    const first = await runBuild({ collection, version: "v1" });
    const active = memoryStore(first.target.records);
    const list = active.reader.listChunks.bind(active.reader);
    active.reader.listChunks = async (signal) => (await list(signal)).slice(1); // a page cut short
    const second = await runBuild({ collection: indexedCollection(collection, "v1"), version: "v2", active });
    assert.equal(second.result.mode, "full");
    assert.equal(second.result.fullReason, "active_index_incomplete");
    assert.equal(second.result.reusedChunkCount, 0);
    assert.equal(second.embedded.length, first.result.chunkCount, "everything embedded again");
    assert.equal(second.target.records.length, first.target.records.length);
  });

  it("falls back to embedding a copied chunk whose vector is missing", async () => {
    const source = path.join(dir, "missing-vector");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 4));
    const collection = baseCollection(source);
    const first = await runBuild({ collection, version: "v1" });
    const active = memoryStore(first.target.records);
    const read = active.reader.getChunks.bind(active.reader);
    active.reader.getChunks = async (ids, signal) => new Map(
      [...(await read(ids, signal))].map(([id, stored]) => [id, { ...stored, embedding: null }]),
    );
    const second = await runBuild({ collection: indexedCollection(collection, "v1"), version: "v2", active });
    assert.equal(second.result.mode, "incremental");
    assert.equal(second.embedded.length, first.result.chunkCount);
    assert.equal(second.result.reusedChunkCount, 0, "chunks embedded instead do not count as reused");
    assert.deepEqual(
      second.target.records.map(({ id, document, vector }) => ({ id, document, vector })),
      first.target.records.map(({ id, document, vector }) => ({ id, document, vector })),
    );
  });

  it("embeds a slice from the file again when its stored chunks cannot be read", async () => {
    const source = path.join(dir, "copy-read-failure");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 300));
    await fs.writeFile(path.join(source, "b.txt"), paragraph("beta", 3));
    const collection = baseCollection(source);
    const first = await runBuild({ collection, version: "v1" });
    assert.ok(first.result.chunkCount > 64, "needs more than one write slice");

    const active = memoryStore(first.target.records);
    const read = active.reader.getChunks.bind(active.reader);
    let calls = 0;
    active.reader.getChunks = async (ids, signal) => {
      calls += 1;
      if (calls === 1) throw new Error("Chroma timed out");
      return read(ids, signal);
    };
    const events: CreateIndexJobEventInput[] = [];
    const second = await runBuild({
      collection: indexedCollection(collection, "v1"),
      version: "v2",
      active,
      onEvent: (event) => events.push(event),
    });
    const full = await runBuild({ collection: indexedCollection(collection, "v1"), version: "v2", active: memoryStore(first.target.records), mode: "full" });

    assert.equal(second.result.mode, "incremental");
    assert.equal(second.embedded.length, 64, "only the slice that could not be read was embedded");
    assert.equal(second.result.reusedChunkCount, first.result.chunkCount - 64);
    const fallback = events.find((event) => event.code === "CHUNK_COPY_FALLBACK");
    assert.match(fallback?.message ?? "", /Could not read 64 stored chunks .*Chroma timed out/);
    // The texts came from reading the file again: the result equals a full re-index.
    assert.deepEqual(second.target.records, full.target.records);
  });
});

/** A PDF with one page per entry (hand-written; pdf.js rebuilds the cross-reference table itself). */
function multiPagePdf(pages: string[]): Buffer {
  const objects: string[] = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const pageIds: number[] = [];
  for (const text of pages) {
    const pageId = objects.length + 1;
    pageIds.push(pageId);
    const body = `BT /F1 10 Tf 40 760 Td (${text}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageId + 1} 0 R >>`);
    objects.push(`<< /Length ${body.length} >>\nstream\n${body}\nendstream`);
  }
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

describe("incremental re-index: more cases", () => {
  let dir: string;

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "rag-incremental-more-"));
  });

  after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** Builds v1, applies `change`, then builds v2 incrementally and fully; returns both v2 runs. */
  async function incrementalAndFull(source: string, change: (active: ReturnType<typeof memoryStore>) => Promise<void> | void = () => {}) {
    const collection = baseCollection(source);
    const first = await runBuild({ collection, version: "v1" });
    const active = memoryStore([...first.target.records]);
    await change(active);
    const incremental = await runBuild({ collection: indexedCollection(collection, "v1"), version: "v2", active });
    const full = await runBuild({ collection: indexedCollection(collection, "v1"), version: "v2", active: memoryStore([]), mode: "full" });
    return { first, active, incremental, full };
  }

  it("copies a multi-page PDF (its pages read as one document) like a full rebuild would", async () => {
    const source = path.join(dir, "pdf");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "book.pdf"), multiPagePdf(["First page text", "Second page text", "Third page text"]));
    await fs.writeFile(path.join(source, "notes.txt"), paragraph("notes", 3));
    const { first, incremental, full } = await incrementalAndFull(source, async () => {
      await fs.writeFile(path.join(source, "notes.txt"), paragraph("notes-changed", 4));
    });
    // The pages of a PDF are joined into one document, so a passage can run across a page break.
    assert.equal(first.result.parsedSourceDocumentCount, 2, "the PDF (three pages joined) and one text file");
    assert.equal(incremental.result.mode, "incremental");
    assert.equal(incremental.result.reusedFileCount, 1);
    assert.equal(incremental.result.parsedSourceDocumentCount, full.result.parsedSourceDocumentCount);
    assert.deepEqual(incremental.target.records, full.target.records);
  });

  it("treats two files with the same content under different paths separately", async () => {
    const source = path.join(dir, "duplicates");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "one.txt"), paragraph("same", 4));
    await fs.writeFile(path.join(source, "two.txt"), paragraph("same", 4));
    const { incremental, full } = await incrementalAndFull(source);
    assert.equal(incremental.result.reusedFileCount, 2);
    assert.equal(incremental.embedded.length, 0);
    assert.deepEqual(incremental.target.records, full.target.records);
  });

  it("copies the other files after a document was deleted from the active index", async () => {
    const source = path.join(dir, "deleted-document");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 4));
    await fs.writeFile(path.join(source, "b.txt"), paragraph("beta", 4));
    await fs.writeFile(path.join(source, "c.txt"), paragraph("gamma", 4));
    const { incremental, full } = await incrementalAndFull(source, async (active) => {
      // What DELETE .../files/b.txt does: the file goes, and its chunks leave the active index (deleteSourceChunks).
      await fs.rm(path.join(source, "b.txt"));
      const kept = active.records.filter((record) => !String(record.metadata.sourcePath).endsWith("b.txt"));
      active.records.splice(0, active.records.length, ...kept);
    });
    assert.equal(incremental.result.mode, "incremental");
    assert.equal(incremental.result.reusedFileCount, 2);
    assert.equal(incremental.embedded.length, 0);
    assert.deepEqual(incremental.target.records, full.target.records);
  });

  it("reads a copied chunk's text from its file again when the index has no text for it", async () => {
    const source = path.join(dir, "missing-text");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 5));
    const { first, incremental, full } = await incrementalAndFull(source, (active) => {
      const read = active.reader.getChunks.bind(active.reader);
      active.reader.getChunks = async (ids, signal) => new Map(
        [...(await read(ids, signal))].map(([id, stored]) => [id, { ...stored, document: null }]),
      );
    });
    assert.equal(incremental.embedded.length, 0, "the stored vectors are still copied");
    assert.equal(incremental.result.reusedChunkCount, first.result.chunkCount);
    assert.deepEqual(incremental.target.records, full.target.records);
  });

  it("fails instead of pairing new text with old vectors when a copied file changed during the build", async () => {
    const source = path.join(dir, "changed-during-build");
    await fs.mkdir(source);
    const filePath = path.join(source, "a.txt");
    await fs.writeFile(filePath, paragraph("alpha", 5));
    const collection = baseCollection(source);
    const first = await runBuild({ collection, version: "v1" });
    const active = memoryStore([...first.target.records]);
    const read = active.reader.getChunks.bind(active.reader);
    // The file is edited after the build hashed it as unchanged, and its stored texts cannot be read.
    active.reader.getChunks = async (ids, signal) => {
      await fs.writeFile(filePath, paragraph("edited", 5));
      return new Map([...(await read(ids, signal))].map(([id, stored]) => [id, { ...stored, document: null }]));
    };
    const deleted: string[] = [];
    await assert.rejects(
      runBuild({ collection: indexedCollection(collection, "v1"), version: "v2", active, deleted }),
      /a\.txt changed during indexing; re-index again/,
    );
    assert.deepEqual(deleted, ["rag_v2"], "the half-built version is deleted");
  });

  it("builds with the distance metric the job was created with", async () => {
    const source = path.join(dir, "metric");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 2));
    // The collection says cosine now; the job's own configuration still says l2.
    const collection = { ...baseCollection(source), distanceMetric: "cosine" as const, storeConfiguration: { hnsw: { space: "l2" } } };
    const run = await runBuild({ collection, version: "v1" });
    assert.equal(run.result.indexSettings.distanceMetric, "l2");
  });

  it("reports copying as its own stage", async () => {
    const source = path.join(dir, "copy-progress");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 300));
    await fs.writeFile(path.join(source, "b.txt"), paragraph("beta", 2));
    const collection = baseCollection(source);
    const first = await runBuild({ collection, version: "v1" });
    await fs.writeFile(path.join(source, "b.txt"), paragraph("beta-changed", 2));
    const events: CreateIndexJobEventInput[] = [];
    await runBuild({
      collection: indexedCollection(collection, "v1"),
      version: "v2",
      active: memoryStore(first.target.records),
      onEvent: (event) => events.push(event),
    });
    const copying = events.filter((event) => event.code === "CHUNKS_REUSED");
    assert.ok(copying.length > 0, "copy progress is reported");
    assert.match(copying[0]!.message, /^Copying unchanged chunks \(\d+ of \d+\)\.$/);
    assert.equal(typeof copying[0]!.details?.chunksCopied, "number");
  });
});

describe("changing the OCR settings re-reads only the files that need OCR", () => {
  let dir: string;
  let keywordIndex: SqliteKeywordIndex;

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "rag-ocr-change-"));
  });

  beforeEach(() => {
    keywordIndex = new SqliteKeywordIndex(":memory:");
  });

  afterEach(() => {
    keywordIndex.close();
  });

  after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  /**
   * A parser double: a text file gives its text and needs no OCR, an image gives text only when OCR is on and needs
   * OCR either way (what src/ingestion/ocrNeed.ts says of the two). Every file the build reads is recorded.
   */
  function ocrParser(read: string[]) {
    return {
      ...inProcessParser,
      loadFile: async (file: Parameters<typeof inProcessParser.loadFile>[0]) => {
        read.push(path.basename(file.filePath));
        const hash = createHash("sha256").update(await fs.readFile(file.filePath)).digest("hex");
        const metadata = {
          chunking: "text" as const,
          documentId: `file:${path.basename(file.filePath)}:0`,
          sourcePath: file.filePath,
          sourceType: file.sourceType,
          sourceHash: hash,
        };
        if (path.extname(file.filePath) === ".png") {
          return file.ocr
            ? {
              documents: [new Document({ pageContent: "the photograph of the printed receipt", metadata })],
              warnings: [],
              ocrNeed: { needed: true, reason: "image_file" as const },
            }
            : { documents: [], warnings: [], ocrNeed: { needed: true, reason: "image_file" as const } };
        }
        return {
          documents: [new Document({ pageContent: paragraph("notes", 6), metadata })],
          warnings: [],
          ocrNeed: { needed: false, reason: "has_text" as const },
        };
      },
    } as typeof inProcessParser;
  }

  it("reads the image again, copies the text file, and the results are those of a full re-index with OCR", async () => {
    const source = path.join(dir, "text-and-image");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "notes.txt"), paragraph("notes", 6));
    await fs.writeFile(path.join(source, "photo.png"), "pixels of a receipt");
    const collection = baseCollection(source);

    const readFirst: string[] = [];
    const first = await runBuild({ collection, version: "v1", parser: ocrParser(readFirst), keywordIndex });
    assert.deepEqual(readFirst.sort(), ["notes.txt", "photo.png"], "the first index reads everything");
    assert.ok(!first.target.records.some((record) => record.document.includes("receipt")), "with OCR off the photo gives nothing");
    assert.deepEqual(
      first.ocrNeeds.map(({ filePath, ocrNeed }) => [path.basename(filePath), ocrNeed.needed, ocrNeed.reason]),
      [["notes.txt", false, "has_text"], ["photo.png", true, "image_file"]],
      "the build reports what each file it read needs OCR for",
    );

    const ocrCollection = { ...collection, ocr: true, ocrLanguages: ["tur"] };
    const readSecond: string[] = [];
    const events: CreateIndexJobEventInput[] = [];
    const second = await runBuild({
      collection: indexedCollection(ocrCollection, "v1"),
      version: "v2",
      active: memoryStore(first.target.records),
      parser: ocrParser(readSecond),
      keywordIndex,
      onEvent: (event) => events.push(event),
      knownOcrNeeds: new Map(first.ocrNeeds.map(({ filePath, ocrNeed }) => [filePath, ocrNeed.needed])),
    });

    assert.equal(second.result.mode, "incremental", "changing the OCR settings no longer rebuilds everything");
    assert.equal(second.result.fullReason, null);
    assert.deepEqual(readSecond, ["photo.png"], "only the file that needs OCR was read again");
    assert.equal(second.result.reusedFileCount, 1);
    assert.equal(second.result.reusedChunkCount, first.result.chunkCount);
    assert.equal(second.embedded.length, 1, "the copied text file was not embedded again");
    assert.match(second.embedded[0]!, /the photograph of the printed receipt$/, "what was embedded is the OCR'd photo");
    const mode = events.find((event) => event.code === "INDEX_MODE_SELECTED")!;
    assert.equal(mode.details?.ocrChanged, true);
    assert.match(mode.message ?? "", /the OCR settings changed, so the files that need OCR are read again/);

    // Retrieval afterwards: both files are in the new index, and each is found by its own word.
    const hitsOf = (word: string) => keywordIndex.search("rag_v2", buildKeywordQuery(word)!, 10_000).map((hit) => hit.id);
    assert.ok(hitsOf("photograph").length > 0, "the OCR'd photograph is searchable");
    assert.ok(hitsOf("notes").length > 0, "the copied text file is searchable too");
    assert.deepEqual(second.target.records.map((record) => record.id).sort(), hitsOf("the").sort());

    // And exactly what a full re-index with OCR on would have built.
    const full = await runBuild({
      collection: indexedCollection(ocrCollection, "v1"),
      version: "v2",
      active: memoryStore([]),
      mode: "full",
      parser: ocrParser([]),
      keywordIndex,
    });
    assert.deepEqual(second.target.records, full.target.records);
  });

  it("reads a file again when its OCR is not known", async () => {
    const source = path.join(dir, "ocr-unknown");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "notes.txt"), paragraph("notes", 6));
    const collection = baseCollection(source);
    const readFirst: string[] = [];
    const first = await runBuild({ collection, version: "v1", parser: ocrParser(readFirst) });

    // An index built before this knowledge existed has no rows: nothing is copied, everything is read.
    const readSecond: string[] = [];
    const second = await runBuild({
      collection: indexedCollection({ ...collection, ocr: true }, "v1"),
      version: "v2",
      active: memoryStore(first.target.records),
      parser: ocrParser(readSecond),
    });
    assert.equal(second.result.mode, "incremental");
    assert.equal(second.result.reusedFileCount, 0);
    assert.deepEqual(readSecond, ["notes.txt"]);
    assert.deepEqual(
      second.target.records.map(({ document }) => document),
      first.target.records.map(({ document }) => document),
    );
  });
});

describe("changing the JSON record mapping re-reads only JSON files", () => {
  let dir: string;

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "rag-json-mapping-change-"));
  });

  after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const recordingParser = (read: string[]) => ({
    ...inProcessParser,
    loadFile: (file: Parameters<typeof inProcessParser.loadFile>[0], options?: { signal?: AbortSignal }) => {
      read.push(path.basename(file.filePath));
      return inProcessParser.loadFile(file, options);
    },
  }) as typeof inProcessParser;

  it("reads the JSON file again, copies the text file, and the results are those of a full re-index", async () => {
    const source = path.join(dir, "text-and-json");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "notes.txt"), paragraph("notes", 6));
    await fs.writeFile(path.join(source, "records.json"), JSON.stringify([
      {
        id: "default-1",
        key: "mapped-1",
        text: "default field text about the relay fuse",
        body: "mapped field text about the relay fuse",
        category: "hardware",
      },
    ]));
    const collection = baseCollection(source);

    const readFirst: string[] = [];
    const first = await runBuild({ collection, version: "v1", parser: recordingParser(readFirst) });
    assert.deepEqual(readFirst.sort(), ["notes.txt", "records.json"], "the first index reads everything");
    assert.ok(first.target.records.some((record) => record.document.includes("default field text")));
    assert.ok(!first.target.records.some((record) => record.document.includes("mapped field text")));

    const mappedCollection = {
      ...collection,
      jsonMapping: { textField: "body", idField: "key", metadataFields: ["category"] },
    };
    const readSecond: string[] = [];
    const events: CreateIndexJobEventInput[] = [];
    const second = await runBuild({
      collection: indexedCollection(mappedCollection, "v1"),
      version: "v2",
      active: memoryStore(first.target.records),
      parser: recordingParser(readSecond),
      onEvent: (event) => events.push(event),
    });

    assert.equal(second.result.mode, "incremental");
    assert.equal(second.result.fullReason, null);
    assert.deepEqual(readSecond, ["records.json"], "only the JSON file was read again");
    assert.equal(second.result.reusedFileCount, 1);
    const noteChunks = first.target.records.filter((record) => String(record.metadata.sourcePath).endsWith("notes.txt")).length;
    assert.equal(second.result.reusedChunkCount, noteChunks);
    assert.ok(second.embedded.length > 0);
    assert.ok(second.embedded.every((text) => text.includes("mapped field text")), "only the re-read JSON chunks were embedded");
    assert.ok(!second.target.records.some((record) => record.document.includes("default field text")));
    assert.ok(second.target.records.some((record) => record.document.includes("mapped field text")));
    const mode = events.find((event) => event.code === "INDEX_MODE_SELECTED")!;
    assert.equal(mode.details?.jsonMappingChanged, true);
    assert.match(mode.message ?? "", /JSON record mapping changed/);

    const full = await runBuild({
      collection: indexedCollection(mappedCollection, "v1"),
      version: "v2",
      active: memoryStore([]),
      mode: "full",
      parser: recordingParser([]),
    });
    assert.deepEqual(second.target.records, full.target.records);
  });
});

describe("keyword index in the build (hybrid search)", () => {
  let dir: string;
  let keywordIndex: SqliteKeywordIndex;
  const hitsOf = (physical: string, word: string) => keywordIndex.search(physical, buildKeywordQuery(word)!, 10_000).map((hit) => hit.id);

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "rag-keyword-build-"));
  });

  beforeEach(() => {
    keywordIndex = new SqliteKeywordIndex(":memory:");
  });

  afterEach(() => {
    keywordIndex.close();
  });

  after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("writes every chunk, searchable by its text and by its title words, under the ids of the vector index", async () => {
    const source = path.join(dir, "full");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "quarterly-budget.txt"), paragraph("alpha", 12));
    const run = await runBuild({ collection: baseCollection(source), version: "kw1", keywordIndex });

    assert.equal(keywordIndex.hasTable("rag_kw1"), true);
    const ids = run.target.records.map((record) => record.id).sort();
    assert.ok(ids.length > 1);
    // Every chunk contains "fox"; the ids are the ones Chroma stores.
    assert.deepEqual(hitsOf("rag_kw1", "fox").sort(), ids);
    // "quarterly" is only in the file name (the chunk title), not in any text.
    assert.ok(run.target.records.every((record) => !record.document.includes("quarterly")));
    assert.deepEqual(hitsOf("rag_kw1", "quarterly").sort(), ids);
  });

  it("an incremental re-index builds the keyword index of an old index without embedding the copied chunks", async () => {
    const source = path.join(dir, "old-index");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 10));
    await fs.writeFile(path.join(source, "b.txt"), paragraph("beta", 6));
    const collection = baseCollection(source);
    // The old index was built before keyword indexes existed.
    const first = await runBuild({ collection, version: "v1" });
    assert.equal(keywordIndex.hasTable("rag_v1"), false);

    await fs.writeFile(path.join(source, "b.txt"), paragraph("beta-changed", 7));
    const incremental = await runBuild({
      collection: indexedCollection(collection, "v1"),
      version: "kw2",
      active: memoryStore(first.target.records),
      keywordIndex,
    });
    assert.equal(incremental.result.mode, "incremental");
    assert.ok(incremental.result.reusedChunkCount > 0);
    assert.ok(incremental.embedded.length < incremental.result.chunkCount);
    // Copied and newly embedded chunks alike are in the keyword index.
    assert.deepEqual(hitsOf("rag_kw2", "fox").sort(), incremental.target.records.map((record) => record.id).sort());
    assert.ok(hitsOf("rag_kw2", "alpha").length > 0, "a copied chunk's text is searchable");
    assert.ok(hitsOf("rag_kw2", "changed").length > 0, "a new chunk's text is searchable");
  });

  it("drops the table of a build that failed, next to the vector collection", async () => {
    const source = path.join(dir, "failing");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 6));
    const deleted: string[] = [];
    await assert.rejects(
      runBuild({ collection: baseCollection(source), version: "kw3", keywordIndex, failWrite: true, deleted }),
      /vector write failed/,
    );
    assert.deepEqual(deleted, ["rag_kw3"]);
    assert.equal(keywordIndex.hasTable("rag_kw3"), false);
    assert.deepEqual(keywordIndex.listTables(), []);
  });

  it("writes nothing and still works without a keyword index", async () => {
    const source = path.join(dir, "none");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "a.txt"), paragraph("alpha", 3));
    const run = await runBuild({ collection: baseCollection(source), version: "kw4" });
    assert.ok(run.result.chunkCount > 0);
    assert.deepEqual(keywordIndex.listTables(), []);
  });
});
