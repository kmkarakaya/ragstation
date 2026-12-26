import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import { splitDocumentsInProcess } from "../src/ingestion/chunking.js";
import { loadFileDocuments, sourceTypeForExtension } from "../src/ingestion/pipeline.js";
import { normalizeMetadataFilter } from "../src/metadataFilter.js";
import { createMemoryVectorStoreAdapter } from "../src/vectorStores/memory.js";

/**
 * The intrinsic metadata fields end to end: real files of the eval corpus become chunks through the same
 * ingestion the indexer runs (`loadFileDocuments` + `splitDocumentsInProcess`), the chunks go into a vector store,
 * and a request's `metadata` object — translated by the real `normalizeMetadataFilter` — filters the search.
 *
 * What this pins beyond the conformance suite (which writes metadata by hand): the ingestion really writes
 * `pageNumber`, `section`, `sheet`, `rowStart`/`rowEnd`, `recordId` and `sourceType` as the typed primitives the
 * filter's validation promises, under these very names — the names the normalized filter passes through unhashed.
 * The store is the in-memory one, which the conformance suite holds to the Chroma semantics; every database's own
 * answer to these key shapes is pinned by `test/helpers/vectorStoreConformance.ts` and
 * `test/integration/metadataEdges.test.ts` against the live databases.
 */

const corpus = path.join("test", "eval", "corpus");
const COLLECTION = "rag_default_intrinsic_test";

const dummyEmbeddings = {
  embedDocuments: async (texts: string[]) => texts.map(() => [0]),
  embedQuery: async () => [0],
} as unknown as EmbeddingsInterface;

type ChunkRow = { file: string; chunk: Document };

async function ingestFiles(files: string[]): Promise<ChunkRow[]> {
  const rows: ChunkRow[] = [];
  for (const file of files) {
    const filePath = path.join(corpus, file);
    const extension = path.extname(file).toLowerCase();
    const sourceType = sourceTypeForExtension(extension);
    assert.ok(sourceType, file);
    const { documents, warnings } = await loadFileDocuments({ filePath, extension, sourceType });
    if (OCR_OFF_EMPTY_FILES.includes(file)) {
      // A scanned PDF and a bare image with OCR off warn and give no text: their chunks simply never exist,
      // which is what the OCR provenance filters below rely on.
      assert.ok(warnings.length > 0, `${file}: with OCR off it warns`);
      assert.equal(documents.length, 0, `${file}: with OCR off there is nothing to index`);
      continue;
    }
    assert.equal(warnings.length, 0, `${file}: ${warnings.map((warning) => warning.message).join("; ")}`);
    const chunks = await splitDocumentsInProcess(documents, { chunkSize: 1000, chunkOverlap: 200 });
    assert.ok(chunks.length > 0, `${file}: no chunks`);
    for (const chunk of chunks) rows.push({ file, chunk });
  }
  return rows;
}

/** Files that need OCR to give any text at all: with it off — as this test reads them — they warn and stay unindexed. */
const OCR_OFF_EMPTY_FILES = ["scanned-travel-guide.pdf", "saha-notu.png"];

describe("the intrinsic metadata fields, from real files to a filtered search", () => {
  const files = [
    "employee-handbook.pdf",
    "office-locations.xlsx",
    "izin-politikasi.md",
    "service-escalations.jsonl",
    "price-list.csv",
    "sales-kickoff.pptx",
    ...OCR_OFF_EMPTY_FILES,
  ];

  async function indexedStore() {
    const rows = await ingestFiles(files);
    const adapter = createMemoryVectorStoreAdapter();
    await adapter.createCollection({ name: COLLECTION, distanceMetric: "cosine" });
    const store = adapter.vectorStore(COLLECTION, dummyEmbeddings);
    // Orthogonal vectors, one per chunk: the ranking is a fixed order, so only the filter decides what comes back.
    const vectors = rows.map((_, index) => rows.map((_, other) => (other === index ? 1 : 0)));
    await store.addVectors(vectors, rows.map((row) => row.chunk), { ids: rows.map((_, index) => `chunk-${index}`) });
    const search = async (metadata: unknown) => {
      const normalized = normalizeMetadataFilter(metadata);
      const filter = await adapter.searchFilter({ collectionName: COLLECTION, ...(normalized ? { metadata: normalized } : {}) });
      const results = await store.similaritySearchVectorWithScore(rows.map(() => 0.5), rows.length, filter);
      return results.map(([document]) => rows.findIndex((row) => row.chunk.metadata.documentId === document.metadata.documentId
        && row.chunk.metadata.chunkIndex === document.metadata.chunkIndex));
    };
    return { rows, search };
  }

  it("every chunk carries its file's sourceType, and the filter selects one kind of file", async () => {
    const { rows, search } = await indexedStore();
    for (const { chunk } of rows) assert.equal(typeof chunk.metadata.sourceType, "string");
    const hits = await search({ sourceType: "xlsx" });
    assert.ok(hits.length > 0, "the workbook is found");
    assert.ok(hits.every((index) => rows[index]!.file === "office-locations.xlsx"), "only the workbook's chunks");
    assert.equal(hits.length, rows.filter((row) => row.file === "office-locations.xlsx").length, "all of them");
    // The spreadsheet use case of the roadmap: several kinds in one list.
    const spreadsheets = await search({ sourceType: { in: ["csv", "xlsx"] } });
    assert.ok(spreadsheets.length > 0);
    assert.ok(spreadsheets.every((index) => ["office-locations.xlsx", "price-list.csv"].includes(rows[index]!.file)));
    assert.equal(spreadsheets.length, rows.filter((row) => ["office-locations.xlsx", "price-list.csv"].includes(row.file)).length);
  });

  it("a range on pageNumber selects the handbook chunks that start on those pages", async () => {
    const { rows, search } = await indexedStore();
    const handbook = rows.filter((row) => row.file === "employee-handbook.pdf");
    for (const { chunk } of handbook) {
      assert.equal(typeof chunk.metadata.pageNumber, "number", "a number, as the validation promises");
    }
    const firstPage = Math.min(...handbook.map((row) => row.chunk.metadata.pageNumber as number));
    const hits = await search({ pageNumber: { lte: firstPage } });
    assert.ok(hits.length > 0, "the first page has chunks");
    assert.ok(hits.every((index) => rows[index]!.file === "employee-handbook.pdf"), "no other file has pages");
    assert.ok(hits.every((index) => (rows[index]!.chunk.metadata.pageNumber as number) <= firstPage));
    // The rest of the handbook does not pass the bound, and a range names a chunk's first page, not its pageEnd.
    assert.ok(hits.length < handbook.length, "the bound excludes the later pages");
  });

  it("section equality names the heading path exactly as ingestion writes it", async () => {
    const { rows, search } = await indexedStore();
    const markdown = rows.filter((row) => row.file === "izin-politikasi.md");
    for (const { chunk } of markdown) assert.equal(typeof chunk.metadata.section, "string");
    const section = markdown[0]!.chunk.metadata.section as string;
    assert.ok(section.length > 0);
    const hits = await search({ section });
    assert.ok(hits.length > 0);
    assert.ok(hits.every((index) => rows[index]!.chunk.metadata.section === section));
    // A part of the path is no match: equality is of the whole heading path, there is no contains operator.
    const partial = await search({ section: section.split(" > ")[0] });
    if (!markdown.some((row) => row.chunk.metadata.section === section.split(" > ")[0])) {
      assert.equal(partial.filter((index) => rows[index]!.file === "izin-politikasi.md").length, 0);
    }
  });

  it("the workbook chunks carry their sheet and rows, the records their recordId", async () => {
    const { rows, search } = await indexedStore();
    const workbook = rows.filter((row) => row.file === "office-locations.xlsx");
    for (const { chunk } of workbook) {
      assert.equal(typeof chunk.metadata.sheet, "string");
      assert.equal(typeof chunk.metadata.rowStart, "number");
      assert.equal(typeof chunk.metadata.rowEnd, "number");
    }
    const sheet = workbook[0]!.chunk.metadata.sheet as string;
    const sheetHits = await search({ sheet });
    assert.ok(sheetHits.length > 0);
    assert.ok(sheetHits.every((index) => rows[index]!.chunk.metadata.sheet === sheet));

    const records = rows.filter((row) => row.file === "service-escalations.jsonl");
    for (const { chunk } of records) assert.equal(typeof chunk.metadata.recordId, "string");
    const recordId = records[0]!.chunk.metadata.recordId as string;
    const recordHits = await search({ recordId });
    assert.ok(recordHits.length > 0);
    assert.ok(recordHits.every((index) => rows[index]!.chunk.metadata.recordId === recordId));
  });

  it("the presentation chunks carry their slideNumber, and the filter selects one slide", async () => {
    const { rows, search } = await indexedStore();
    const deck = rows.filter((row) => row.file === "sales-kickoff.pptx");
    assert.ok(deck.length > 0, "the corpus deck is chunked");
    for (const { chunk } of deck) assert.equal(typeof chunk.metadata.slideNumber, "number", "a number, as the validation promises");
    const slide = deck[0]!.chunk.metadata.slideNumber as number;
    const hits = await search({ slideNumber: slide });
    assert.ok(hits.length > 0);
    assert.ok(hits.every((index) => rows[index]!.file === "sales-kickoff.pptx"), "no other format has slides");
    assert.ok(hits.every((index) => rows[index]!.chunk.metadata.slideNumber === slide));
    // A range over the deck — "the first half of the presentation" — admits only chunks of early slides.
    const lastSlide = Math.max(...deck.map((row) => row.chunk.metadata.slideNumber as number));
    const early = await search({ slideNumber: { lte: slide } });
    assert.ok(early.every((index) => (rows[index]!.chunk.metadata.slideNumber ?? lastSlide) <= slide));
  });

  it("a chunk that spans pages carries pageEnd, and the range answers on it", async () => {
    const { rows, search } = await indexedStore();
    const handbook = rows.filter((row) => row.file === "employee-handbook.pdf");
    const spanning = handbook.filter((row) => typeof row.chunk.metadata.pageEnd === "number" && row.chunk.metadata.pageEnd !== row.chunk.metadata.pageNumber);
    assert.ok(spanning.length > 0, "the handbook has chunks spanning pages — the field the filter names");
    for (const { chunk } of spanning) assert.equal(typeof chunk.metadata.pageEnd, "number");
    const widest = spanning[0]!.chunk.metadata;
    const hits = await search({ pageNumber: widest.pageNumber, pageEnd: widest.pageEnd });
    assert.ok(hits.length > 0, "the exact span selects its chunk");
    assert.ok(hits.every((index) => rows[index]!.chunk.metadata.pageNumber === widest.pageNumber && rows[index]!.chunk.metadata.pageEnd === widest.pageEnd));
  });

  it("the files OCR would read carry no ocr fields with OCR off, so the provenance filter behaves honestly", async () => {
    const { rows, search } = await indexedStore();
    assert.equal(rows.filter((row) => OCR_OFF_EMPTY_FILES.includes(row.file)).length, 0, "nothing of them is indexed");
    for (const { chunk } of rows) {
      assert.equal(chunk.metadata.ocr, undefined, "no chunk of a text-layer corpus is OCR-marked");
      assert.equal(chunk.metadata.ocrConfidence, undefined);
    }
    // The honest consequence the docs describe: `"ocr": true` matches nothing here, and the text layer —
    // every chunk — is `{"ocr": {"ne": true}}`. The positive half, real OCR'd chunks passing the same wiring,
    // is in test/integration/ocr.real.test.ts, because the real engine downloads its language data once.
    assert.equal((await search({ ocr: true })).length, 0);
    const everything = await search({ ocr: { ne: true } });
    assert.equal(everything.length, rows.length, "absent-or-different: every chunk is the text layer");
    assert.equal((await search({ ocrConfidence: { gte: 0 } })).length, 0, "no chunk carries the confidence either");
  });

  it("an intrinsic field and a record's own field AND-ed in one filter", async () => {
    const { rows, search } = await indexedStore();
    // The showcase of the feature: jsonl chunks only, and only the records whose own `team` field matches — the
    // record field written hashed by the ingestion, named by its path in the request.
    const teams = new Set(rows.filter((row) => row.file === "service-escalations.jsonl").map((row) => {
      const key = Object.keys(row.chunk.metadata).find((name) => name.startsWith("json_team_"));
      return key ? (row.chunk.metadata[key] as string) : undefined;
    }));
    const team = [...teams].find((value) => value !== undefined);
    assert.ok(team, "the corpus records carry a team");
    const hits = await search({ sourceType: "jsonl", team });
    assert.ok(hits.length > 0);
    assert.ok(hits.every((index) => rows[index]!.file === "service-escalations.jsonl"));
    const key = Object.keys(rows[0]!.chunk.metadata).find((name) => name.startsWith("json_team_")) ?? "json_team_";
    assert.ok(hits.every((index) => {
      const metadata = rows[index]!.chunk.metadata;
      const teamKey = Object.keys(metadata).find((name) => name.startsWith("json_team_"));
      return teamKey ? metadata[teamKey] === team : false;
    }, key));
    // Without the team condition the jsonl chunks are more: the record field really narrows them.
    const all = await search({ sourceType: "jsonl" });
    assert.ok(all.length > hits.length, "the record field narrows the file kind");
  });
});
