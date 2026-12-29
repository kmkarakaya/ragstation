/**
 * Retrieval-quality evaluation (`npm run eval`). Run it before and after a change to ingestion, chunking or the
 * embedded text, and compare the two tables.
 *
 * It does NOT start the server, Chroma or any HTTP: it loads and splits every file of test/eval/corpus/ with the
 * same functions the indexer uses (loadFileDocuments, splitDocumentsInProcess), embeds the chunks and the questions
 * of test/eval/questions.json with the real built-in model in this process, and searches them by brute force
 * (squared L2 distance on normalised vectors, the same number Chroma's `l2` returns).
 *
 * A question is a HIT when a retrieved chunk comes from the expected file AND its text contains the expected
 * phrase (case-insensitive, whitespace-normalised), however the chunks happen to be cut.
 *
 * Usage: npm run eval -- [--chunk-size N] [--chunk-overlap N] [--k N] [--threshold X] [--corpus DIR] [--questions FILE]
 *        [--no-titles] [--no-dedupe] [--embedding-model ID] [--rerank] [--rerank-model ID] [--candidates N] [--min-score X]
 *        [--hybrid] [--keyword-weight N] [--neighbours N] [--mmr] [--lambda X] [--no-ocr] [--ocr-languages eng,tur]
 *        [--no-files] [--limit-to-expected]
 * --no-ocr       read the corpus the way a collection with OCR switched off does: scanned PDF pages and image
 *                 files contribute no chunks, so their questions miss.
 * --no-files     ignore a question's `files` (the documents it names) and search the whole corpus, so the same
 *                 benchmark answers "what does searching within given documents change?" by two runs.
 * --limit-to-expected  the strongest form of the limit: each answerable question searches within its expected
 *                 document only (a question that names `files` keeps them), so the run says what the search gives
 *                 when the client always names the right document. No-answer questions have no expected document
 *                 and search the whole corpus, as without the flag. Conflicts with --no-files.
 * --ocr-languages  comma-separated tesseract.js-data codes; default eng,tur because the corpus has English and Turkish scans.
 * --neighbours N  also report whether the expected text is in the context /query builds: the passages found plus N
 *                 chunks on each side (1-3), joined as buildNeighbourContext does. Does not change the search.
 * --hybrid        hybrid search as the server does it: the vector candidates are fused with a BM25 keyword search (an
 *                 in-memory SQLite FTS5 index, the server's keywordIndex module) by weighted Reciprocal Rank Fusion, then
 *                 repeats left out, the distance threshold, the reranker pool and k, in retrieveSources' order.
 * --keyword-weight N  the keyword search's weight in the fusion, 0.1-10, default 1 (only with --hybrid).
 * --mmr               re-pick the kept candidates by maximal marginal relevance, as a collection with mmr on does;
 *                     the first pick stays the closest passage and each next one trades closeness against likeness
 *                     to the ones already picked. --lambda X (0-1, default 0.5) is that trade-off and needs --mmr.
 *                     Every run reports the mean pairwise cosine similarity of its first k, with or without --mmr.
 * Writes the full per-question result to .local/eval/<ISO timestamp>.json.
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { Document } from "@langchain/core/documents";
import { loadConfig, SETTING_DEFAULTS } from "../src/config.js";
import { BuiltinEmbeddings, closeBuiltinModels } from "../src/embeddings/builtin.js";
import { builtinEmbeddingModelIds, DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import { loadLocalModels } from "../src/localModels/catalog.js";
import { documentEmbeddingBatchSize } from "../src/embeddings/index.js";
import { chunkTitle, splitDocumentsInProcess } from "../src/ingestion/chunking.js";
import { canonicalDistance, CHUNK_DISTANCE_KEY } from "../src/vectorStores/types.js";
import { fuseWithKeywords, KEYWORD_WEIGHT_DEFAULT, KEYWORD_WEIGHT_MAX, KEYWORD_WEIGHT_MIN, SqliteKeywordIndex, SqliteKeywordRetriever, type KeywordOutcome } from "../src/keywordIndex/index.js";
import { overFetchCount, removeOverlappingSources, sourceLocation } from "../src/rag.js";
import { mmrPickIndexes } from "../src/mmr.js";
import { buildNeighbourContext } from "../src/neighbours.js";
import { loadRerankModelWithTransformers } from "../src/reranking/builtinReranker.js";
import { builtinRerankModelIds, DEFAULT_BUILTIN_RERANK_MODEL, DEFAULT_RERANK_CANDIDATES, getBuiltinRerankModelSpec } from "../src/reranking/models.js";
import { loadFileDocuments, sourceTypeForExtension } from "../src/ingestion/pipeline.js";
import { matchesExpectedFile } from "./evalSource.js";
import { normalizeOcrLanguages } from "../src/ocr/settings.js";
import { closeOcrWorkers } from "../src/ocr/tesseract.js";

// ---------------------------------------------------------------------------------------------------------------
// What is embedded for a chunk, exactly as the indexer does it (buildPhysicalCollection.ts): the chunk text, and
// its title (chunkTitle: the words of the file name, sheet, section) in the model's title slot.
// ---------------------------------------------------------------------------------------------------------------
export function embeddedTextForChunk(chunk: Document): string {
  return chunk.pageContent;
}

/** The title the indexer embeds a chunk with (src/ingestion/chunking.ts chunkTitle); `--no-titles` leaves it out. */
export function embeddedTitleForChunk(chunk: Document): string | undefined {
  return process.argv.includes("--no-titles") ? undefined : chunkTitle(chunk.metadata);
}

type Expectation = { file: string; contains: string; page?: number; slide?: number; sheet?: string; section?: string; record?: string };
/**
 * A question's corpus file names, as the API's `files` names a document: the search reads only those (the eval's
 * equivalent of `retrieveSources`' `sourcePaths` — the corpus files are the collection's documents). Absent: the
 * whole corpus. `--no-files` leaves them out, so the same benchmark runs with and without the limit.
 */
type Question = { id: string; question: string; expect: Expectation | null; files?: string[] };

type Chunk = {
  file: string;
  sourcePath: string;
  text: string;
  metadata: Record<string, unknown>;
  /** What the keyword index holds as the chunk's title (chunkTitle, as the indexer does; also with --no-titles). */
  keywordTitle: string;
  vector: number[];
};

type Retrieved = { file: string; distance: number; rerankScore?: number; hit: boolean; location: Record<string, unknown>; snippet: string };

type QuestionResult = {
  id: string;
  question: string;
  expect: Expectation | null;
  type: string;
  /** The file's extension is not supported by the ingestion pipeline: nothing of it can be retrieved. */
  unsupportedFile: boolean;
  /** The expected phrase occurs in one loaded document of the file (false: lost by the loader or split across documents). */
  inLoadedText: boolean | null;
  /** 1-based rank of the first hit among the top k, null when none. */
  firstHitRank: number | null;
  /** Mean pairwise cosine similarity of the first k passages (lower = more varied); null under two passages. */
  meanPairwiseSimilarity: number | null;
  firstHitDistance: number | null;
  /** Some hit lies within the distance threshold (what a real query would pass on to the model). */
  hitWithinThreshold: boolean;
  /** true / false when the first hit's metadata carries the expected location field(s); null = not applicable. */
  locationCorrect: boolean | null;
  bestDistance: number | null;
  /** The best passage's rerank score (--rerank only). */
  bestRerankScore?: number | null;
  /** The expected text is in the context /query would build (--neighbours only). */
  contextHit: boolean | null;
  /** The characters of that context (found passages plus neighbours). */
  contextChars: number | null;
  /** The characters of the passages found, without the neighbours. */
  foundChars: number;
  /** What the keyword search did (--hybrid only). */
  keyword?: KeywordOutcome;
  /** The documents this run searched within, when the question names some and --no-files is not given. */
  files?: string[];
  /** --limit-to-expected only: the one expected document this run searched within. */
  limitedTo?: string;
  /** No-answer questions: the best distance is above the threshold, so nothing would be passed on. */
  correctRejection: boolean | null;
  retrieved: Retrieved[];
};

// ---------------------------------------------------------------------------------------------------------------
function normalise(text: string): string {
  return text.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** The eval's own search runs on the one scale every adapter returns: `canonicalDistance("l2", …)`. */
const squaredL2 = (a: number[], b: number[]): number => canonicalDistance("l2", a, b);

function mean(values: number[]): number | null {
  return values.length === 0 ? null : values.reduce((s, v) => s + v, 0) / values.length;
}

type LocationKey = "page" | "slide" | "sheet" | "section" | "record";
const LOCATION_KEYS: LocationKey[] = ["page", "slide", "sheet", "section", "record"];

/** A location field of a chunk: top-level metadata first, then LangChain's `loc` object. */
function locationValue(metadata: Record<string, unknown>, key: LocationKey): unknown {
  const aliases = key === "page" ? ["pageNumber", "page"] : key === "slide" ? ["slideNumber", "slide"] : key === "record" ? ["recordId", "record"] : [key];
  const loc = typeof metadata.loc === "object" && metadata.loc !== null ? (metadata.loc as Record<string, unknown>) : {};
  for (const alias of aliases) {
    if (metadata[alias] !== undefined && metadata[alias] !== null) return metadata[alias];
    if (loc[alias] !== undefined && loc[alias] !== null) return loc[alias];
  }
  return undefined;
}

function locationOf(metadata: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of LOCATION_KEYS) {
    const value = locationValue(metadata, key);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** true / false when at least one expected location field is present on the chunk; null otherwise. */
function checkLocation(expect: Expectation, metadata: Record<string, unknown>): boolean | null {
  let known = 0;
  let correct = 0;
  for (const key of LOCATION_KEYS) {
    const wanted = expect[key];
    if (wanted === undefined) continue;
    const actual = locationValue(metadata, key);
    if (actual === undefined) continue;
    known += 1;
    // A section is a heading path ("Policy > Remote access"); the question names the heading it is under.
    const value = key === "section" ? String(actual).split(" > ").at(-1)! : String(actual);
    // A passage that runs across a page break is on every page from pageNumber to pageEnd.
    const pageEnd = key === "page" && typeof metadata.pageEnd === "number" ? metadata.pageEnd : undefined;
    if (pageEnd !== undefined && Number(wanted) >= Number(actual) && Number(wanted) <= pageEnd) correct += 1;
    else if (normalise(value) === normalise(String(wanted))) correct += 1;
  }
  return known === 0 ? null : correct === known;
}

function pct(part: number, total: number): string {
  return total === 0 ? "-" : `${Math.round((part / total) * 100)}%`;
}

function fixed(value: number | null, digits = 3): string {
  return value === null ? "-" : value.toFixed(digits);
}

// ---------------------------------------------------------------------------------------------------------------
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "chunk-size": { type: "string" },
      "chunk-overlap": { type: "string" },
      k: { type: "string" },
      threshold: { type: "string" },
      neighbours: { type: "string" },
      corpus: { type: "string" },
      questions: { type: "string" },
      "no-titles": { type: "boolean" },
      "no-dedupe": { type: "boolean" },
      rerank: { type: "boolean" },
      mmr: { type: "boolean" },
      lambda: { type: "string" },
      hybrid: { type: "boolean" },
      "keyword-weight": { type: "string" },
      "rerank-model": { type: "string" },
      "embedding-model": { type: "string" },
      candidates: { type: "string" },
      "min-score": { type: "string" },
      "no-ocr": { type: "boolean" },
      "ocr-languages": { type: "string" },
      "no-files": { type: "boolean" },
      "limit-to-expected": { type: "boolean" },
    },
  });
  const number = (name: string, fallback: number): number => {
    const raw = values[name as keyof typeof values];
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) throw new Error(`--${name} must be a number, got "${raw}".`);
    return parsed;
  };
  const chunkSize = number("chunk-size", SETTING_DEFAULTS.chunkSize);
  const chunkOverlap = number("chunk-overlap", SETTING_DEFAULTS.chunkOverlap);
  const k = number("k", SETTING_DEFAULTS.retrievalK);
  const threshold = number("threshold", SETTING_DEFAULTS.retrievalDistanceThreshold);
  // --neighbours N: also report whether the expected text is in the context /query builds (the passages found plus N on each side).
  const neighbourWindow = values.neighbours === undefined ? null : number("neighbours", 1);
  if (neighbourWindow !== null && (!Number.isInteger(neighbourWindow) || neighbourWindow < 1 || neighbourWindow > 3)) {
    throw new Error(`--neighbours must be 1, 2 or 3, got ${values.neighbours}.`);
  }
  // Models an admin added (Retrieval models) are read from the registry, so they can be evaluated too.
  const config = loadConfig();
  if (fs.existsSync(config.registryPath)) {
    const registry = createSqliteCollectionRegistry({ dbPath: config.registryPath });
    await loadLocalModels(registry);
    registry.close?.();
  }
  const embeddingModel = values["embedding-model"] ?? DEFAULT_BUILTIN_EMBEDDING_MODEL;
  if (!builtinEmbeddingModelIds().includes(embeddingModel)) {
    throw new Error(`--embedding-model: ${embeddingModel} is not a ready built-in or added model (${builtinEmbeddingModelIds().join(", ")}).`);
  }
  const rerankModel = values["rerank-model"] ?? DEFAULT_BUILTIN_RERANK_MODEL;
  const rerank = values.rerank === true || values["rerank-model"] !== undefined;
  const rerankSpec = getBuiltinRerankModelSpec(rerankModel);
  if (rerank && !rerankSpec) throw new Error(`--rerank-model: ${rerankModel} is not a ready built-in or added rerank model (${builtinRerankModelIds().join(", ")}).`);
  const rerankCandidates = number("candidates", DEFAULT_RERANK_CANDIDATES);
  const minScore = values["min-score"] === undefined ? null : number("min-score", 0);
  const hybrid = values.hybrid === true;
  if (values["keyword-weight"] !== undefined && !hybrid) throw new Error("--keyword-weight needs --hybrid.");
  const keywordWeight = number("keyword-weight", KEYWORD_WEIGHT_DEFAULT);
  if (keywordWeight < KEYWORD_WEIGHT_MIN || keywordWeight > KEYWORD_WEIGHT_MAX) {
    throw new Error(`--keyword-weight must be between ${KEYWORD_WEIGHT_MIN} and ${KEYWORD_WEIGHT_MAX}, got ${keywordWeight}.`);
  }
  const mmr = values.mmr === true;
  if (values.lambda !== undefined && !mmr) throw new Error("--lambda needs --mmr.");
  const mmrLambda = number("lambda", 0.5);
  if (mmrLambda < 0 || mmrLambda > 1) throw new Error(`--lambda must be between 0 and 1, got ${mmrLambda}.`);
  const ocrLanguages = normalizeOcrLanguages((values["ocr-languages"] ?? "eng,tur").split(","));
  const ocr = values["no-ocr"] === true
    ? undefined
    : { languages: ocrLanguages, cacheDir: path.join(config.embedding.cacheDir, "ocr") };
  const corpusDir = path.resolve(values.corpus ?? "test/eval/corpus");
  const questionsFile = path.resolve(values.questions ?? "test/eval/questions.json");
  const questions = JSON.parse(fs.readFileSync(questionsFile, "utf8")) as Question[];
  // A question that names documents is searched within them, as the API's `files` searches; --no-files drops that
  // limit, so one benchmark file answers "what does the limit cost?" by two runs of the same questions.
  const ignoreFiles = values["no-files"] === true;
  // --limit-to-expected: each answerable question searches within its expected document only.
  const limitToExpected = values["limit-to-expected"] === true;
  if (ignoreFiles && limitToExpected) throw new Error("--no-files and --limit-to-expected contradict each other; give one or the other.");

  // ---- Load and split ----------------------------------------------------------------------------------------
  const fileNames = fs.readdirSync(corpusDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
  const fileStatus: Array<{ file: string; status: "ok" | "unsupported" | "failed"; documents: number; chunks: number; error?: string }> = [];
  const loadedTextByFile = new Map<string, string[]>();
  const chunkRecords: Array<Omit<Chunk, "vector"> & { embedText: string; embedTitle?: string }> = [];

  for (const file of fileNames) {
    const extension = path.extname(file).toLowerCase();
    const sourceType = sourceTypeForExtension(extension);
    if (!sourceType) {
      fileStatus.push({ file, status: "unsupported", documents: 0, chunks: 0 });
      continue;
    }
    try {
      const filePath = path.join(corpusDir, file);
      const { documents, warnings } = await loadFileDocuments({ filePath, extension, sourceType, ocr });
      for (const warning of warnings) console.log(`  warning ${file}: ${warning.code} ${warning.message}`);
      const chunks = await splitDocumentsInProcess(documents, { chunkSize, chunkOverlap });
      loadedTextByFile.set(file, documents.map((d) => normalise(d.pageContent)));
      for (const chunk of chunks) {
        chunkRecords.push({
          file,
          sourcePath: String(chunk.metadata.sourcePath ?? filePath),
          text: chunk.pageContent,
          metadata: chunk.metadata as Record<string, unknown>,
          keywordTitle: chunkTitle(chunk.metadata) ?? "",
          embedText: embeddedTextForChunk(chunk),
          embedTitle: embeddedTitleForChunk(chunk),
        });
      }
      fileStatus.push({ file, status: "ok", documents: documents.length, chunks: chunks.length });
    } catch (error) {
      fileStatus.push({ file, status: "failed", documents: 0, chunks: 0, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // ---- Embed -------------------------------------------------------------------------------------------------
  const embeddings = new BuiltinEmbeddings({
    model: embeddingModel,
    cacheDir: config.embedding.cacheDir,
    threads: config.embedding.builtinThreads,
  });
  console.log(`Corpus: ${fileNames.length} files, ${chunkRecords.length} chunks (chunkSize ${chunkSize}, overlap ${chunkOverlap}); model ${embeddingModel}; k ${k}, threshold ${threshold}`
    + `; OCR ${ocr ? ocr.languages.join("+") : "off"}`
    + (hybrid ? `; hybrid on, keyword weight ${keywordWeight}` : "")
    + (rerank ? `; rerank ${rerankModel}, ${rerankCandidates} candidates, min score ${minScore ?? "none"}` : "")
    + (mmr ? `; mmr on, lambda ${mmrLambda}` : ""));
  // In process (no worker): the eval runs one request at a time.
  const reranker = rerank
    ? await loadRerankModelWithTransformers(rerankSpec!, config.embedding.cacheDir, { threads: config.embedding.builtinThreads })
    : null;
  let rerankMs = 0;
  const started = Date.now();
  // The same call the indexer makes (titles in the model's title slot), in batches like embedDocuments.
  const vectors: number[][] = [];
  const batchSize = documentEmbeddingBatchSize("builtin"); // the indexer's batch size (padding can shift vectors)
  for (let start = 0; start < chunkRecords.length; start += batchSize) {
    const batch = chunkRecords.slice(start, start + batchSize).map((c) => ({ text: c.embedText, title: c.embedTitle }));
    vectors.push(...await embeddings.embedTitledDocumentBatch(batch));
  }
  const chunks: Chunk[] = chunkRecords.map((c, i) => ({ file: c.file, sourcePath: c.sourcePath, text: c.text, metadata: c.metadata, keywordTitle: c.keywordTitle, vector: vectors[i] }));
  // --hybrid: the same keyword index the server keeps, in memory; chunk ids are `eval:<index>` (also the Documents' ids).
  const keywordIndex = hybrid ? new SqliteKeywordIndex(":memory:") : null;
  const evalCollection = "eval";
  const chunkId = (index: number): string => `eval:${index}`;
  keywordIndex?.addChunks(evalCollection, chunks.map((c, i) => ({ id: chunkId(i), sourcePath: c.sourcePath, title: c.keywordTitle, text: c.text })));
  console.log(`Embedded ${chunks.length} chunks in ${((Date.now() - started) / 1000).toFixed(1)} s; embedding ${questions.length} questions...`);

  // ---- Answer every question ---------------------------------------------------------------------------------
  const unsupportedFiles = new Set(fileStatus.filter((f) => f.status !== "ok").map((f) => f.file));
  const results: QuestionResult[] = [];
  for (const item of questions) {
    const queryVector = await embeddings.embedQuery(item.question);
    // A question that names documents: only their chunks are candidates, as a `files` search's database filters
    // before it takes the closest ones. The distances are the ones the whole-corpus search would have given.
    const namedPaths = !ignoreFiles && item.files && item.files.length > 0
      ? new Set(chunks.filter((chunk) => item.files!.includes(chunk.file)).map((chunk) => chunk.sourcePath))
      : null;
    // --limit-to-expected: the same, limited to the one document that holds the answer (a question that names
    // documents keeps its own list, the more specific limit).
    const expectedPaths = namedPaths === null && limitToExpected && item.expect
      ? new Set(chunks.filter((chunk) => matchesExpectedFile(chunk.sourcePath, item.expect!.file)).map((chunk) => chunk.sourcePath))
      : null;
    const scopedSourcePaths = namedPaths ?? expectedPaths;
    // As retrieveSources does: over-fetch, leave out repeats of a better passage, keep k (--no-dedupe: plain top k).
    const sorted = chunks
      .map((chunk, index) => ({ chunk, index, distance: squaredL2(queryVector, chunk.vector) }))
      .filter((entry) => scopedSourcePaths === null || scopedSourcePaths.has(entry.chunk.sourcePath))
      .sort((a, b) => a.distance - b.distance);
    const keep = rerank ? Math.max(k, rerankCandidates) : k;
    type Pooled = { chunk: Chunk; index: number; distance: number; rerankScore?: number };
    const dedupe = !process.argv.includes("--no-dedupe");
    let pool: Pooled[] = sorted.slice(0, keep);
    // The candidates before the cut to `keep`: what MMR re-picks from (as the server's over-fetched pool).
    let preSlicePool: Pooled[] = pool;
    let keyword: KeywordOutcome | undefined;
    if (hybrid) {
      // As retrieveSources does: the vector candidates (with their distance) and the keyword hits, fused; then
      // repeats left out, the threshold on every passage, the reranker's pool, k.
      const fetchCount = dedupe ? overFetchCount(keep) : keep;
      const toDocument = (index: number, distance: number): Document => new Document({
        id: chunkId(index),
        pageContent: chunks[index].text,
        metadata: { ...chunks[index].metadata, [CHUNK_DISTANCE_KEY]: distance },
      });
      const retriever = new SqliteKeywordRetriever({
        index: keywordIndex!,
        physicalCollection: evalCollection,
        limit: fetchCount, // the same number of candidates the vector search fetched
        // The keyword half reads the same documents the vector half was limited to.
        ...(scopedSourcePaths ? { sourcePaths: [...scopedSourcePaths] } : {}),
        fetchByIds: async (ids) => ids
          .map((id) => Number(id.slice("eval:".length)))
          .filter((index) => Number.isInteger(index) && index >= 0 && index < chunks.length)
          .map((index) => toDocument(index, squaredL2(queryVector, chunks[index].vector))),
      });
      const fusion = await fuseWithKeywords({
        question: item.question,
        vectorDocs: sorted.slice(0, fetchCount).map((c) => toDocument(c.index, c.distance)),
        keywordRetriever: retriever,
        keywordWeight,
      });
      keyword = fusion.outcome;
      const fused: Pooled[] = fusion.docs.map((doc) => {
        const index = Number(String(doc.id).slice("eval:".length));
        return { chunk: chunks[index], index, distance: doc.metadata[CHUNK_DISTANCE_KEY] as number };
      });
      let distinct = fused;
      if (dedupe) {
        const kept = new Set(removeOverlappingSources(fused.map((c) => ({
          sourcePath: c.chunk.sourcePath, chunkIndex: c.index, content: c.chunk.text, distanceScore: c.distance,
        }))).map((source) => source.chunkIndex));
        distinct = fused.filter((c) => kept.has(c.index));
      }
      preSlicePool = distinct.filter((c) => c.distance <= threshold);
      pool = preSlicePool.slice(0, keep);
    } else if (dedupe) {
      const candidates = sorted.slice(0, overFetchCount(keep));
      const kept = new Set(removeOverlappingSources(candidates.map((c) => ({
        sourcePath: c.chunk.sourcePath, chunkIndex: c.index, content: c.chunk.text, distanceScore: c.distance,
      }))).map((source) => source.chunkIndex));
      preSlicePool = candidates.filter((c) => kept.has(c.index));
      pool = preSlicePool.slice(0, keep);
    }
    // As retrieveSources does with MMR: the over-fetched candidates are re-picked by Maximal Marginal Relevance
    // (the vectors are in memory here, where the server reads them back from the store). With a reranker the
    // picks are the pool it scores (keep = its candidate count), without it the k passages themselves.
    if (mmr) {
      const picks = mmrPickIndexes({
        queryVector,
        poolVectors: preSlicePool.map((c) => c.chunk.vector),
        lambda: mmrLambda,
        count: keep,
      });
      pool = picks.map((index) => preSlicePool[index]!);
    }
    // As retrieveSources does with a reranker: score the candidates, best first, drop those under the min score.
    if (reranker) {
      const rerankStarted = Date.now();
      const scores = await reranker.score(item.question, pool.map((c) => c.chunk.text));
      rerankMs += Date.now() - rerankStarted;
      pool = pool.map((c, i) => ({ ...c, rerankScore: scores[i] }))
        .sort((a, b) => b.rerankScore! - a.rerankScore!)
        .filter((c) => minScore === null || c.rerankScore! >= minScore);
    }
    const ranked = pool.slice(0, k);
    // How alike the first k passages are: the mean pairwise cosine similarity of their vectors. This is the
    // redundancy MMR trades against relevance; reported for every run so a baseline and an --mmr run compare.
    let meanPairwiseSimilarity: number | null = null;
    if (ranked.length >= 2) {
      const cos = (a: number[], b: number[]) => {
        let dot = 0, na = 0, nb = 0;
        for (let i = 0; i < a.length; i += 1) { dot += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; }
        return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb));
      };
      let sum = 0, pairs = 0;
      for (let i = 0; i < ranked.length; i += 1) {
        for (let j = i + 1; j < ranked.length; j += 1) {
          sum += cos(ranked[i]!.chunk.vector, ranked[j]!.chunk.vector);
          pairs += 1;
        }
      }
      meanPairwiseSimilarity = sum / pairs;
    }
    const expect = item.expect;
    const needle = expect ? normalise(expect.contains) : "";
    // As answerQuestion does with neighbouring passages (no context limit): in the eval the array index is the chunkIndex.
    let contextHit: boolean | null = null;
    let contextChars: number | null = null;
    if (neighbourWindow !== null) {
      const asSource = (index: number) => ({
        sourcePath: chunks[index].sourcePath, chunkIndex: index, content: chunks[index].text, ...sourceLocation(chunks[index].metadata),
      });
      const neighbours: ReturnType<typeof asSource>[] = [];
      for (const c of ranked) {
        for (let index = c.index - neighbourWindow; index <= c.index + neighbourWindow; index += 1) {
          if (index >= 0 && index < chunks.length && chunks[index].sourcePath === c.chunk.sourcePath) neighbours.push(asSource(index));
        }
      }
      const { blocks } = buildNeighbourContext({ found: ranked.map((c) => asSource(c.index)), neighbours, window: neighbourWindow, remainingChars: null });
      contextHit = expect !== null && blocks.some((block) => matchesExpectedFile(String(block.sourcePath), expect.file) && normalise(block.content).includes(needle));
      contextChars = blocks.reduce((sum, block) => sum + block.content.length, 0);
    }
    const retrieved: Retrieved[] = ranked.map(({ chunk, distance, rerankScore }) => ({
      file: chunk.file,
      distance,
      ...(rerankScore !== undefined ? { rerankScore } : {}),
      hit: expect !== null && matchesExpectedFile(chunk.sourcePath, expect.file) && normalise(chunk.text).includes(needle),
      location: locationOf(chunk.metadata),
      snippet: chunk.text.replace(/\s+/g, " ").slice(0, 120),
    }));
    const firstHitIndex = retrieved.findIndex((r) => r.hit);
    const firstHit = firstHitIndex >= 0 ? ranked[firstHitIndex] : null;
    // Fused order is not distance order: with --hybrid the best distance is the smallest one among the passages that remain.
    const bestDistance = hybrid
      ? (ranked.length === 0 ? null : Math.min(...ranked.map((c) => c.distance)))
      : ranked[0]?.distance ?? null;
    results.push({
      id: item.id,
      question: item.question,
      expect,
      type: expect ? path.extname(expect.file).slice(1).toLowerCase() : "no-answer",
      unsupportedFile: expect !== null && unsupportedFiles.has(expect.file),
      inLoadedText: expect === null || !loadedTextByFile.has(expect.file)
        ? null
        : loadedTextByFile.get(expect.file)!.some((text) => text.includes(needle)),
      firstHitRank: firstHitIndex >= 0 ? firstHitIndex + 1 : null,
      meanPairwiseSimilarity,
      firstHitDistance: firstHit ? firstHit.distance : null,
      hitWithinThreshold: retrieved.some((r, i) => r.hit && ranked[i].distance <= threshold),
      locationCorrect: expect && firstHit ? checkLocation(expect, firstHit.chunk.metadata) : null,
      bestDistance,
      bestRerankScore: ranked[0]?.rerankScore ?? null,
      contextHit,
      contextChars,
      foundChars: ranked.reduce((sum, c) => sum + c.chunk.text.length, 0),
      correctRejection: expect === null ? bestDistance === null || bestDistance > threshold : null,
      ...(keyword ? { keyword } : {}),
      // The documents this run searched within (absent: the whole corpus, or --no-files).
      ...(namedPaths ? { files: item.files } : {}),
      ...(expectedPaths ? { limitedTo: item.expect!.file } : {}),
      retrieved,
    });
  }

  // ---- Report ------------------------------------------------------------------------------------------------
  const types = [...new Set(results.filter((r) => r.expect).map((r) => r.type))].sort();
  const summarise = (subset: QuestionResult[]) => {
    const n = subset.length;
    const hit1 = subset.filter((r) => r.firstHitRank === 1).length;
    const hitK = subset.filter((r) => r.firstHitRank !== null).length;
    const mrr = n === 0 ? null : subset.reduce((s, r) => s + (r.firstHitRank ? 1 / r.firstHitRank : 0), 0) / n;
    const passesThreshold = subset.filter((r) => r.firstHitDistance !== null && r.firstHitDistance <= threshold).length;
    const withinThreshold = subset.filter((r) => r.hitWithinThreshold).length;
    const locApplicable = subset.filter((r) => r.locationCorrect !== null);
    const locCorrect = locApplicable.filter((r) => r.locationCorrect).length;
    return {
      n, hit1, hitK, mrr, passesThreshold, withinThreshold,
      locCorrect, locApplicable: locApplicable.length,
      unsupported: subset.filter((r) => r.unsupportedFile).length,
      meanHitDistance: mean(subset.filter((r) => r.firstHitDistance !== null).map((r) => r.firstHitDistance!)),
    };
  };
  const answerable = results.filter((r) => r.expect);
  const noAnswer = results.filter((r) => !r.expect);
  const overall = summarise(answerable);
  const perType = Object.fromEntries(types.map((t) => [t, summarise(answerable.filter((r) => r.type === t))]));
  const rejected = noAnswer.filter((r) => r.correctRejection).length;
  const noAnswerMeanBest = mean(noAnswer.filter((r) => r.bestDistance !== null).map((r) => r.bestDistance!));

  const header = ["type", "n", "hit@1", `hit@${k}`, "MRR", "<=thr", "hit<=thr", "location", "unsup", "hitDist"];
  const row = (label: string, s: ReturnType<typeof summarise>) => [
    label, String(s.n), pct(s.hit1, s.n), pct(s.hitK, s.n), fixed(s.mrr, 2), pct(s.passesThreshold, s.n), pct(s.withinThreshold, s.n),
    s.locApplicable === 0 ? "n/a" : `${s.locCorrect}/${s.locApplicable}`, String(s.unsupported), fixed(s.meanHitDistance),
  ];
  const rows = [header, ...types.map((t) => row(t, perType[t])), row("ALL", overall)];
  const widths = header.map((_, c) => Math.max(...rows.map((r) => r[c].length)));
  console.log("");
  for (const [i, r] of rows.entries()) {
    console.log(r.map((cell, c) => (c === 0 ? cell.padEnd(widths[c]) : cell.padStart(widths[c]))).join("  "));
    if (i === 0 || i === rows.length - 2) console.log(widths.map((w) => "-".repeat(w)).join("  "));
  }
  console.log(`\nNo-answer questions: ${rejected}/${noAnswer.length} correctly rejected (best distance > ${threshold}); mean best distance ${fixed(noAnswerMeanBest)}`);
  console.log(`Answerable questions: mean distance of the first hit ${fixed(overall.meanHitDistance)}`);
  const pairwise = mean(results.filter((r) => r.meanPairwiseSimilarity !== null).map((r) => r.meanPairwiseSimilarity!));
  console.log(`Passage diversity: mean pairwise cosine similarity within the first ${k} passages ${fixed(pairwise)} (lower = more varied)`);
  if (neighbourWindow !== null) {
    const ctx = answerable.filter((r) => r.contextHit).length;
    console.log(`Neighbours (window ${neighbourWindow}): expected text in the context for ${ctx}/${answerable.length} answerable questions (hit@${k} ${overall.hitK}/${answerable.length}); mean context ${fixed(mean(results.map((r) => r.contextChars!)), 0)} chars (passages found only: ${fixed(mean(results.map((r) => r.foundChars)), 0)})`);
  }
  if (rerank) {
    const scores = (subset: QuestionResult[]) => subset.map((r) => r.bestRerankScore).filter((v): v is number => v !== null);
    const answerableScores = scores(answerable);
    const noAnswerScores = scores(noAnswer);
    console.log(`Rerank: ${(rerankMs / results.length).toFixed(0)} ms per question; best score answerable mean ${fixed(mean(answerableScores))} (min ${fixed(answerableScores.length ? Math.min(...answerableScores) : null)}), no-answer mean ${fixed(mean(noAnswerScores))} (max ${fixed(noAnswerScores.length ? Math.max(...noAnswerScores) : null)}); no-answer left with no passage: ${noAnswer.filter((r) => r.retrieved.length === 0).length}/${noAnswer.length}`);
  }
  if (hybrid) {
    const outcomes = results.map((r) => r.keyword!);
    const notApplied = outcomes.filter((o) => !o.applied);
    const reasons = new Map<string, number>();
    for (const o of notApplied) reasons.set(o.reason ?? "unknown", (reasons.get(o.reason ?? "unknown") ?? 0) + 1);
    console.log(`Keyword search (weight ${keywordWeight}): mean matches ${fixed(mean(outcomes.map((o) => o.matches)), 1)}; not applied for ${notApplied.length}/${results.length} questions`
      + (reasons.size > 0 ? ` (${[...reasons].map(([reason, n]) => `${reason}: ${n}`).join(", ")})` : ""));
  }
  const scoped = results.filter((r) => r.files !== undefined);
  if (scoped.length > 0) {
    console.log(`File-scoped questions: ${scoped.length} searched within the documents they name${scoped.some((r) => r.firstHitRank === null) ? `, ${scoped.filter((r) => r.firstHitRank === null).length} of them missed` : ""}; --no-files drops the limit for a comparison run`);
  }
  const limited = results.filter((r) => r.limitedTo !== undefined);
  if (limited.length > 0) {
    console.log(`--limit-to-expected: ${limited.length} questions searched within their expected document only${limited.some((r) => r.firstHitRank === null) ? `, ${limited.filter((r) => r.firstHitRank === null).length} of them missed` : ""}`);
  }
  const unsupportedList = fileStatus.filter((f) => f.status === "unsupported").map((f) => f.file);
  console.log(`Unsupported files (${unsupportedList.length}): ${unsupportedList.join(", ") || "none"}`);
  for (const failed of fileStatus.filter((f) => f.status === "failed")) console.log(`Failed to load ${failed.file}: ${failed.error}`);
  const notInText = answerable.filter((r) => r.inLoadedText === false);
  if (notInText.length > 0) {
    console.log(`Phrase not inside any single loaded document (loader loss or split across pages): ${notInText.map((r) => r.id).join(", ")}`);
  }
  const misses = answerable.filter((r) => r.firstHitRank === null && !r.unsupportedFile);
  if (misses.length > 0) {
    console.log("\nMisses on supported files:");
    for (const r of misses) {
      const top = r.retrieved[0];
      console.log(`  ${r.id}: expected ${r.expect!.file}; best was ${top?.file ?? "-"} at ${fixed(top?.distance ?? null)}`);
    }
  }

  const outDir = path.resolve(".local/eval");
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `${new Date().toISOString().replace(/:/g, "-")}.json`);
  fs.writeFileSync(outFile, JSON.stringify({
    startedAt: new Date().toISOString(),
    parameters: {
      chunkSize, chunkOverlap, k, threshold, model: embeddingModel,
      ...(ignoreFiles ? { noFiles: true } : {}),
      ...(limitToExpected ? { limitToExpected: true } : {}),
      ...(neighbourWindow !== null ? { neighbours: neighbourWindow } : {}),
      ...(hybrid ? { hybrid: true, keywordWeight } : {}),
      ...(rerank ? { rerankModel, rerankCandidates, minScore, rerankMsPerQuestion: Math.round(rerankMs / results.length) } : {}),
    },
    files: fileStatus,
    summary: { overall, perType, noAnswer: { n: noAnswer.length, correctlyRejected: rejected, meanBestDistance: noAnswerMeanBest } },
    questions: results,
  }, null, 2));
  console.log(`\nFull result: ${path.relative(process.cwd(), outFile)}`);
}

try {
  await main();
} finally {
  await Promise.all([closeBuiltinModels(), closeOcrWorkers()]);
}
