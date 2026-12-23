import type { CallbackManagerForRetrieverRun } from "@langchain/core/callbacks/manager";
import { Document } from "@langchain/core/documents";
import { BaseRetriever } from "@langchain/core/retrievers";
import { EnsembleRetriever } from "@langchain/classic/retrievers/ensemble";
import { RRF_CONSTANT } from "./limits.js";
import { buildKeywordQuery } from "./normalize.js";
import type { KeywordIndex } from "./store.js";

export type KeywordOutcome = {
  applied: boolean;
  reason?: "keyword_index_missing" | "no_terms" | "failed";
  matches: number;
};

/** The id a chunk has in Chroma and in the keyword index: `document.id`, else `<documentId>:<chunkIndex>`. */
export function chunkKey(doc: Document): string {
  if (doc.id) return doc.id;
  return `${String(doc.metadata?.documentId)}:${String(doc.metadata?.chunkIndex)}`;
}

/** Returns documents that are already ranked (for example the vector search results). */
export class PrecomputedRetriever extends BaseRetriever {
  static lc_name(): string {
    return "PrecomputedRetriever";
  }
  lc_namespace = ["ragstation", "retrievers", "precomputed"];

  private readonly docs: Document[];

  constructor(docs: Document[]) {
    super();
    this.docs = docs;
  }

  async _getRelevantDocuments(): Promise<Document[]> {
    return this.docs;
  }
}

export type SqliteKeywordRetrieverOptions = {
  index: KeywordIndex;
  physicalCollection: string;
  limit: number;
  /**
   * The stored `sourcePath` values this search reads; absent = the whole collection. The index applies it in its
   * own SQL, before the ranking, so a hybrid search within given documents fuses the vector hits and the keyword
   * hits of the same files.
   */
  sourcePaths?: readonly string[];
  /**
   * How many of `sourcePaths` one SQL statement may carry. A longer list is searched in batches of that many and
   * the hits merged by their bm25 score, which ranks them as one statement over the whole list would (`KeywordIndex.search`).
   * The caller passes the same bound it holds the vector store's filter to, so neither database is handed a longer
   * list than a request may name.
   */
  maxSourcePathsPerQuery?: number;
  /** Loads the chunks with these ids (any order; ids that do not exist are left out). */
  fetchByIds: (ids: string[]) => Promise<Document[]>;
};

/** BM25 search over the keyword index; the documents come back in keyword-rank order with `metadata.keywordRank`. */
export class SqliteKeywordRetriever extends BaseRetriever {
  static lc_name(): string {
    return "SqliteKeywordRetriever";
  }
  lc_namespace = ["ragstation", "retrievers", "sqlite_keyword"];

  /** What the last call did. */
  outcome: KeywordOutcome = { applied: false, matches: 0 };
  /** The documents the last call returned. */
  lastDocs: Document[] = [];

  private readonly options: SqliteKeywordRetrieverOptions;

  constructor(options: SqliteKeywordRetrieverOptions) {
    super();
    this.options = options;
  }

  async _getRelevantDocuments(question: string, _runManager?: CallbackManagerForRetrieverRun): Promise<Document[]> {
    const { index, physicalCollection, limit, sourcePaths, maxSourcePathsPerQuery, fetchByIds } = this.options;
    this.lastDocs = [];
    // A missing index is reported before a question without words: it is the state the admin can fix.
    if (!index.hasTable(physicalCollection)) {
      this.outcome = { applied: false, reason: "keyword_index_missing", matches: 0 };
      return [];
    }
    const ftsQuery = buildKeywordQuery(question);
    if (ftsQuery === null) {
      this.outcome = { applied: false, reason: "no_terms", matches: 0 };
      return [];
    }
    const hits = index.search(physicalCollection, ftsQuery, limit, sourcePaths, maxSourcePathsPerQuery);
    const fetched = hits.length > 0 ? await fetchByIds(hits.map((hit) => hit.id)) : [];
    const byId = new Map<string, Document>();
    for (const doc of fetched) byId.set(chunkKey(doc), doc);
    const docs: Document[] = [];
    for (const hit of hits) {
      const doc = byId.get(hit.id);
      if (!doc) continue;
      docs.push(new Document({ id: doc.id, pageContent: doc.pageContent, metadata: { ...doc.metadata, keywordRank: hit.rank } }));
    }
    this.outcome = { applied: true, matches: docs.length };
    this.lastDocs = docs;
    return docs;
  }
}

/**
 * Merges the vector results with the keyword results by weighted Reciprocal Rank Fusion. When the keyword search
 * did not apply, the vector documents come back unchanged. A fused document carries `keywordRank` when the keyword
 * search found it, also when the vector document object is the one the ensemble kept.
 */
export async function fuseWithKeywords(options: {
  question: string;
  vectorDocs: Document[];
  keywordRetriever: SqliteKeywordRetriever;
  keywordWeight: number;
}): Promise<{ docs: Document[]; outcome: KeywordOutcome }> {
  const { question, vectorDocs, keywordRetriever, keywordWeight } = options;
  // EnsembleRetriever merges by pageContent, not by id: two chunks with the same text (the same file twice) count
  // as one and the vector copy is kept. The twin would be left out as a repeat anyway; the kept copy may then miss
  // its keywordRank, because ranks are matched by chunk id below.
  const ensemble = new EnsembleRetriever({
    retrievers: [new PrecomputedRetriever(vectorDocs), keywordRetriever],
    weights: [1, keywordWeight],
    c: RRF_CONSTANT,
  });
  const fused = await ensemble.invoke(question);
  const outcome = keywordRetriever.outcome;
  if (!outcome.applied) return { docs: vectorDocs, outcome };

  const ranks = new Map<string, number>();
  for (const doc of keywordRetriever.lastDocs) {
    const rank = doc.metadata?.keywordRank;
    if (typeof rank === "number") ranks.set(chunkKey(doc), rank);
  }
  const docs = fused.map((doc) => {
    const rank = ranks.get(chunkKey(doc));
    if (rank !== undefined) doc.metadata = { ...doc.metadata, keywordRank: rank };
    return doc;
  });
  return { docs, outcome };
}
