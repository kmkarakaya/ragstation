import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { Document } from "@langchain/core/documents";
import {
  SqliteKeywordIndex,
  SqliteKeywordRetriever,
  buildKeywordQuery,
  chunkKey,
  fuseWithKeywords,
  keywordIndexPath,
  normalizeForKeywords,
  normalizeAndStemForKeywords,
  type KeywordChunk,
} from "../src/keywordIndex/index.js";
import { STEM_CACHE_LIMIT, stemCache } from "../src/keywordIndex/normalize.js";

function chunk(id: string, text: string, overrides: Partial<KeywordChunk> = {}): KeywordChunk {
  return { id, sourcePath: "a.txt", title: "", text, ...overrides };
}

function doc(documentId: string, chunkIndex: number, pageContent: string): Document {
  return new Document({ pageContent, metadata: { documentId, chunkIndex } });
}

describe("normalizeForKeywords", () => {
  it("folds Turkish letters and case to ASCII", () => {
    const cases: [string, string][] = [
      ["İSTANBUL", "istanbul"],
      ["ISPARTA", "isparta"],
      ["ısparta", "isparta"],
      ["çalışanları", "calisanlari"],
      ["ağacı", "agaci"],
      ["ŞUBE", "sube"],
      ["Şube", "sube"],
      ["öğrenci", "ogrenci"],
      ["üniversite", "universite"],
    ];
    for (const [input, expected] of cases) assert.equal(normalizeForKeywords(input), expected, input);
  });
});

describe("stem cache", () => {
  it("stems a repeated word once and stays bounded", () => {
    stemCache.clear();
    normalizeAndStemForKeywords("sözleşmesinde sözleşmesinde sözleşmesinde");
    assert.deepEqual([...stemCache], [["sözleşmesinde", "sözleşme"]]);
    normalizeAndStemForKeywords(Array.from({ length: STEM_CACHE_LIMIT + 5 }, (_, i) => `w${"abcdefghij"[i % 10]}${i.toString(26).replace(/\d/g, (d) => "klmnopqrst"[Number(d)]!)}`).join(" "));
    assert.ok(stemCache.size <= STEM_CACHE_LIMIT);
  });
});

describe("buildKeywordQuery", () => {
  it("quotes tokens and adds a prefix star only from 3 characters", () => {
    assert.equal(buildKeywordQuery("ab abc"), '"ab" OR "abc"*');
  });

  it("drops 1-character tokens and returns null when nothing is left", () => {
    assert.equal(buildKeywordQuery("?"), null);
    assert.equal(buildKeywordQuery("a b"), null);
    assert.equal(buildKeywordQuery(""), null);
    assert.equal(buildKeywordQuery("a hello"), '"hello"*');
  });

  it("dedupes keeping the first occurrence", () => {
    assert.equal(buildKeywordQuery("Izin izin IZIN gunu izin"), '"izin"* OR "gunu"*');
  });

  it("carries an inflected word in two forms: its stem and the word as typed", () => {
    // The stem is what the index stores; the word as typed bridges indexes written before stemming shipped
    // (a hardened stem is not a prefix of the soft form stored there) and stems too short to use.
    assert.equal(buildKeywordQuery("kitabı"), '"kitap"* OR "kitabi"*');
    assert.equal(buildKeywordQuery("sözleşmesinde"), '"sozlesme"* OR "sozlesmesinde"*');
  });

  it("keeps the word as typed when the stem is too short to use", () => {
    // "günü" stems to "g" and the English "line" to "l" through a chance harmony fit — both under the minimum
    // token length, so the stem can never be asked for; the word as typed still matches itself.
    assert.equal(buildKeywordQuery("günü"), '"gunu"*');
    assert.equal(buildKeywordQuery("line"), '"line"*');
    // Two letters are another word, not a family: "deniz" stems to "de", "müdür" to "mü", "line5" to "l5".
    assert.equal(buildKeywordQuery("Deniz müdür line5"), '"deniz"* OR "mudur"* OR "line5"*');
    assert.equal(normalizeAndStemForKeywords("Deniz müdür line5"), "deniz mudur line5");
  });

  it("counts words, not forms, against the 32-word limit", () => {
    // Every inflected word takes two terms (stem and as typed); they must not halve the words a question may use.
    const question = `${Array.from({ length: 20 }, (_, i) => `evlerinde${i}`).join(" ")} kod9912`;
    assert.ok(buildKeywordQuery(question)!.includes('"kod9912"*'));
  });

  it("reads a decomposed (NFD) question like the composed one", () => {
    for (const word of ["sözleşmesinde", "İzinlerinizi", "çalışanların"]) {
      assert.equal(buildKeywordQuery(word.normalize("NFD")), buildKeywordQuery(word), word);
      assert.equal(normalizeAndStemForKeywords(word.normalize("NFD")), normalizeAndStemForKeywords(word), word);
    }
  });

  it("keeps words whole in scripts that write with combining marks", () => {
    const cases: [string, string, string][] = [
      ["Hindi", "हिन्दी भाषा की नीति", "भाषा नीति"],
      ["Bengali", "বাংলা ভাষার নিয়ম", "বাংলা নিয়ম"],
      ["Tamil", "தமிழ் மொழி விதி", "தமிழ் மொழி"],
      ["Arabic with harakat, plain text", "محمد رسول", "مُحَمَّد"],
      ["Hebrew with niqqud", "שָׁלוֹם עולם", "שָׁלוֹם"],
      ["a mark that does not compose", "a q\u0307uote here", "q\u0307uote"],
    ];
    for (const [name, text, question] of cases) {
      const index = new SqliteKeywordIndex(":memory:");
      index.addChunks("p", [chunk("1", text)]);
      const query = buildKeywordQuery(question);
      assert.ok(query, name);
      assert.deepEqual(index.search("p", query!, 5).map((hit) => hit.id), ["1"], name);
      index.close();
    }
  });

  it("keeps at most the first 32 tokens", () => {
    const question = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    const parts = buildKeywordQuery(question)!.split(" OR ");
    assert.equal(parts.length, 32);
    assert.equal(parts[0], '"word0"*');
    assert.equal(parts[31], '"word31"*');
  });

  it("strips quotes and operators, so the query stays valid FTS5", () => {
    assert.equal(buildKeywordQuery('"hello" AND (world) -x* NEAR'), '"hello"* OR "and"* OR "world"* OR "near"*');
    const index = new SqliteKeywordIndex(":memory:");
    index.addChunks("p", [chunk("1", "hello world")]);
    assert.doesNotThrow(() => index.search("p", buildKeywordQuery('"hello" OR ) ( * ^ :')!, 5));
    index.close();
  });

  it("finds Turkish text from an ASCII question through the store", () => {
    const index = new SqliteKeywordIndex(":memory:");
    index.addChunks("p", [
      chunk("1", "Tüm çalışanları ilgilendirir."),
      chunk("2", "Yıllık izin günü sayısı yirmi gündür."),
      chunk("3", "Alakasız bir paragraf."),
    ]);
    assert.deepEqual(index.search("p", buildKeywordQuery("calisan")!, 5).map((h) => h.id), ["1"]);
    assert.deepEqual(index.search("p", buildKeywordQuery("izin gunu")!, 5).map((h) => h.id), ["2"]);
    assert.deepEqual(index.search("p", buildKeywordQuery("İZİN GÜNÜ")!, 5).map((h) => h.id), ["2"]);
    index.close();
  });
});

describe("SqliteKeywordIndex", () => {
  it("creates tables idempotently and reports them", () => {
    const index = new SqliteKeywordIndex(":memory:");
    assert.equal(index.hasTable("c1"), false);
    index.createTable("c1");
    index.createTable("c1");
    assert.equal(index.hasTable("c1"), true);
    assert.deepEqual(index.listTables(), ["c1"]);
    index.close();
  });

  it("creates the table on addChunks and ranks a title-and-text match above a single mention", () => {
    const index = new SqliteKeywordIndex(":memory:");
    index.addChunks("c1", [
      chunk("once", "Some long paragraph about many things that mentions budget one time only in passing among words."),
      chunk("both", "Budget planning for the year.", { title: "Budget" }),
      chunk("none", "Nothing relevant here."),
    ]);
    assert.equal(index.hasTable("c1"), true);
    const hits = index.search("c1", buildKeywordQuery("budget")!, 10);
    assert.deepEqual(hits, [
      { id: "both", rank: 1 },
      { id: "once", rank: 2 },
    ]);
    assert.equal(index.search("c1", buildKeywordQuery("budget")!, 1).length, 1);
    index.close();
  });

  it("deletes by source path and counts rows", () => {
    const index = new SqliteKeywordIndex(":memory:");
    index.addChunks("c1", [
      chunk("1", "alpha", { sourcePath: "a.txt" }),
      chunk("2", "alpha beta", { sourcePath: "a.txt" }),
      chunk("3", "alpha", { sourcePath: "b.txt" }),
    ]);
    assert.equal(index.deleteBySourcePath("c1", "a.txt"), 2);
    assert.deepEqual(index.search("c1", '"alpha"', 10).map((h) => h.id), ["3"]);
    assert.equal(index.deleteBySourcePath("c1", "missing.txt"), 0);
    assert.equal(index.deleteBySourcePath("nope", "a.txt"), 0);
    index.close();
  });

  it("reaches rows written before stemming shipped, through the word as typed", () => {
    // A pre-stemming index holds the inflected forms, folded only ("kitabi"). The hardened stem of the question
    // ("kitap") is no prefix of them, but the question also carries the word as typed, and that one is — so an
    // index keeps answering until its next rebuild, no forced re-index.
    const dir = mkdtempSync(path.join(os.tmpdir(), "kw-legacy-"));
    try {
      const dbFile = path.join(dir, "keyword-index.sqlite");
      const table = `kw_${createHash("sha1").update("legacy").digest("hex").slice(0, 24)}`;
      const legacy = new Database(dbFile);
      legacy.exec(
        `CREATE TABLE keyword_tables (physical_collection TEXT PRIMARY KEY, table_name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
         CREATE VIRTUAL TABLE ${table} USING fts5(chunk_id UNINDEXED, source_path UNINDEXED, body, tokenize = 'unicode61 remove_diacritics 2')`,
      );
      legacy.prepare("INSERT INTO keyword_tables (physical_collection, table_name, created_at) VALUES (?, ?, ?)").run(
        "legacy",
        table,
        new Date().toISOString(),
      );
      legacy.prepare(`INSERT INTO ${table} (chunk_id, source_path, body) VALUES (?, ?, ?)`).run(
        "c1",
        "sozlesme.txt",
        normalizeForKeywords("Kitabı rafa kaldırdım."),
      );
      legacy.close();

      const index = new SqliteKeywordIndex(dbFile);
      try {
        const hits = index.search("legacy", buildKeywordQuery("kitabı nerede")!, 5);
        assert.deepEqual(hits.map((h) => h.id), ["c1"]);
      } finally {
        index.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("joins the inflected mention and the bare question in one index, and keeps degenerate stems findable", () => {
    const index = new SqliteKeywordIndex(":memory:");
    index.addChunks("p", [
      chunk("infl", "Sözleşmesinde açıkça yazıyor."),
      chunk("base", "Sözleşme imzalandı."),
      chunk("line", "The line is open."),
      chunk("gunu", "Günü gelince haber ver."),
    ]);
    // whichever form the question carries, both mentions answer — the stem they share is what the index stores
    for (const q of ["sözleşme", "sözleşmesinde"]) {
      assert.deepEqual(index.search("p", buildKeywordQuery(q)!, 5).map((h) => h.id).sort(), ["base", "infl"], q);
    }
    // words whose stem is under the minimum length are stored as written, so they still match themselves
    assert.deepEqual(index.search("p", buildKeywordQuery("line")!, 5).map((h) => h.id), ["line"]);
    assert.deepEqual(index.search("p", buildKeywordQuery("günü")!, 5).map((h) => h.id), ["gunu"]);
    index.close();
  });

  it("still finds a word as written when the question is typed without Turkish letters", () => {
    // The stem of the ASCII form cannot be worked out (no vowel harmony to read), so the index must hold the word
    // as written beside its stem, as it did before stemming.
    const index = new SqliteKeywordIndex(":memory:");
    index.addChunks("p", [chunk("reg", "Yönetmeliğin maddesi"), chunk("glass", "Bardağı kaldırdım."), chunk("days", "Günlerimde")]);
    for (const [question, id] of [["yonetmeligin", "reg"], ["bardagi", "glass"], ["gunlerimde", "days"]] as const) {
      assert.deepEqual(index.search("p", buildKeywordQuery(question)!, 5).map((h) => h.id), [id], question);
    }
    index.close();
  });

  it("drops tables and forgets them; dropping a missing table is a no-op", () => {
    const index = new SqliteKeywordIndex(":memory:");
    index.addChunks("c1", [chunk("1", "alpha")]);
    index.addChunks("c2", [chunk("1", "alpha")]);
    assert.deepEqual(index.listTables(), ["c1", "c2"]);
    index.dropTable("c1");
    index.dropTable("never");
    assert.deepEqual(index.listTables(), ["c2"]);
    assert.equal(index.hasTable("c1"), false);
    assert.deepEqual(index.search("c1", '"alpha"', 5), []);
    index.addChunks("c1", [chunk("9", "beta")]);
    assert.deepEqual(index.search("c1", '"alpha"', 5), []);
    index.close();
  });

  it("searches within given files, and the limit still fills up", () => {
    const index = new SqliteKeywordIndex(":memory:");
    index.addChunks("c1", [
      chunk("a1", "alpha overview of the contract", { sourcePath: "/data/a.txt" }),
      chunk("a2", "alpha again in the contract", { sourcePath: "/data/a.txt" }),
      chunk("b1", "alpha of the other contract", { sourcePath: "/data/b.txt" }),
      chunk("hr1", "alpha of the leave policy", { sourcePath: "hr/policies/leave.txt" }),
      chunk("tr1", "alpha of the çalışan raporu", { sourcePath: "/data/çalışan raporu 2026.txt" }),
    ]);
    // One file: its chunks in rank order, nothing of the others.
    assert.deepEqual(
      index.search("c1", '"alpha"', 10, ["/data/a.txt"]).map((hit) => hit.id),
      ["a1", "a2"],
    );
    // Several files at once: every one of them present, no other file.
    assert.deepEqual(
      index.search("c1", '"alpha"', 10, ["/data/a.txt", "hr/policies/leave.txt"]).map((hit) => hit.id).sort(),
      ["a1", "a2", "hr1"],
    );
    // The limit is applied after the file condition, so the named files' rows fill it (b.txt has a match too).
    assert.equal(index.search("c1", '"alpha"', 2, ["/data/a.txt"]).length, 2);
    // A file with no rows next to files that have some, and names with spaces and Turkish letters.
    assert.deepEqual(index.search("c1", '"alpha"', 10, ["/data/none.txt", "/data/a.txt"]).map((hit) => hit.id), ["a1", "a2"]);
    assert.deepEqual(
      index.search("c1", '"alpha"', 10, ["/data/çalışan raporu 2026.txt"]).map((hit) => hit.id),
      ["tr1"],
    );
    // "No files" is no hits, not every file; and no file list at all is the whole collection.
    assert.deepEqual(index.search("c1", '"alpha"', 10, []), []);
    assert.equal(index.search("c1", '"alpha"', 10).length, 5);
    index.close();
  });

  it("searches a file list longer than one statement may carry in batches, ranked as one list would", () => {
    // The file list of a search is not only what a request named: a search that also reads the paths the index
    // stores its documents under can name more files than the setting allows, and SQLite binds at most
    // SQLITE_MAX_VARIABLE_NUMBER parameters in one statement. A bound of two over these six paths: the hits must be
    // the ones one statement over the whole list gives, in the same order, and a chunk of two batches counts once.
    const index = new SqliteKeywordIndex(":memory:");
    const paths = ["/data/a.txt", "/data/b.txt", "/data/c.txt", "/data/d.txt", "/data/e.txt", "/data/f.txt"];
    index.addChunks("c1", [
      chunk("a1", "alpha of the first contract", { sourcePath: paths[0]! }),
      chunk("a2", "alpha alpha again in the first contract", { sourcePath: paths[0]! }),
      chunk("c1", "alpha of the third contract", { sourcePath: paths[2]! }),
      // The same chunk id in two files, so two batches: it is one hit, at its better score.
      chunk("shared", "alpha", { sourcePath: paths[1]! }),
      chunk("shared", "alpha alpha alpha budget", { sourcePath: paths[3]! }),
      chunk("e1", "alpha of the fifth contract", { sourcePath: paths[4]! }),
      chunk("out", "alpha outside the list", { sourcePath: "/data/other.txt" }),
    ]);
    const query = buildKeywordQuery("alpha")!;
    const whole = index.search("c1", query, 10, paths);
    assert.deepEqual(index.search("c1", query, 10, paths, 2), whole, "the batches are ranked as one statement is");
    assert.deepEqual(index.search("c1", query, 1, paths, 1), [{ id: "shared", rank: 1 }], "the limit still applies to the merged hits");
    assert.deepEqual(whole.map((hit) => hit.id), ["shared", "a2", "a1", "c1", "e1"], "the hits of the named files, best first");
    assert.deepEqual(whole.map((hit) => hit.rank), [1, 2, 3, 4, 5], "and counted once, in rank order");
    // A bound of one and of the whole length are the two ends: every size in between answers the same.
    for (const bound of [1, 2, 3, 5, 6, 7]) {
      assert.deepEqual(index.search("c1", query, 10, paths, bound), whole, `bound ${bound}`);
    }
    // Without a bound nothing changes: the whole list is one statement, as it always was.
    assert.deepEqual(index.search("c1", query, 10, paths), whole);
    index.close();
  });

  it("keeps physical collections apart", () => {
    const index = new SqliteKeywordIndex(":memory:");
    index.addChunks("c1", [chunk("a", "alpha")]);
    index.addChunks("c2", [chunk("b", "alpha")]);
    assert.deepEqual(index.search("c1", '"alpha"', 5).map((h) => h.id), ["a"]);
    assert.deepEqual(index.search("c2", '"alpha"', 5).map((h) => h.id), ["b"]);
    index.close();
  });

  it("returns nothing for a missing table", () => {
    const index = new SqliteKeywordIndex(":memory:");
    assert.deepEqual(index.search("missing", '"alpha"', 5), []);
    index.close();
  });

  it("works with physical names holding quotes, spaces and SQL", () => {
    const index = new SqliteKeywordIndex(":memory:");
    const evil = `x"; DROP TABLE keyword_tables; -- 'y z`;
    index.addChunks(evil, [chunk("1", "alpha")]);
    index.addChunks("normal", [chunk("2", "alpha")]);
    assert.deepEqual(index.search(evil, '"alpha"', 5).map((h) => h.id), ["1"]);
    assert.deepEqual(index.listTables().sort(), [evil, "normal"].sort());
    index.dropTable(evil);
    assert.deepEqual(index.listTables(), ["normal"]);
    index.close();
  });

  it("dedupes duplicate chunk ids in a search", () => {
    const index = new SqliteKeywordIndex(":memory:");
    index.addChunks("c1", [chunk("1", "alpha alpha"), chunk("1", "alpha"), chunk("2", "alpha beta gamma delta")]);
    const hits = index.search("c1", '"alpha"', 10);
    assert.deepEqual(hits.map((h) => h.id).sort(), ["1", "2"]);
    assert.deepEqual(hits.map((h) => h.rank), [1, 2]);
    index.close();
  });

  it("derives the index path next to the registry", () => {
    const result = keywordIndexPath("data/registry.sqlite").replace(/\\/g, "/");
    assert.equal(result, "data/keyword-index.sqlite");
  });

  it("keeps the rollback journal on disk, like the registry (no WAL files)", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ragstation-kw-"));
    const file = path.join(dir, "keyword-index.sqlite");
    const index = new SqliteKeywordIndex(file);
    try {
      index.addChunks("p", [chunk("d:0", "alpha")]);
      assert.equal(existsSync(`${file}-wal`), false);
      assert.equal(existsSync(`${file}-shm`), false);
    } finally {
      index.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** An index with chunks "d:0".."d:n" whose texts mention the given words, and a fetchByIds over matching docs. */
function setup(texts: string[]) {
  const index = new SqliteKeywordIndex(":memory:");
  const docs = texts.map((text, i) => doc("d", i, text));
  index.addChunks(
    "p",
    docs.map((d) => chunk(chunkKey(d), d.pageContent)),
  );
  const fetchByIds = async (ids: string[]) => docs.filter((d) => ids.includes(chunkKey(d))).map((d) => doc(String(d.metadata.documentId), d.metadata.chunkIndex as number, d.pageContent));
  return { index, docs, fetchByIds };
}

describe("SqliteKeywordRetriever", () => {
  it("reports no_terms", async () => {
    const { index, fetchByIds } = setup(["alpha"]);
    const retriever = new SqliteKeywordRetriever({ index, physicalCollection: "p", limit: 5, fetchByIds });
    assert.deepEqual(await retriever.invoke("? a"), []);
    assert.deepEqual(retriever.outcome, { applied: false, reason: "no_terms", matches: 0 });
  });

  it("reports keyword_index_missing", async () => {
    const { index, fetchByIds } = setup(["alpha"]);
    const retriever = new SqliteKeywordRetriever({ index, physicalCollection: "other", limit: 5, fetchByIds });
    assert.deepEqual(await retriever.invoke("alpha"), []);
    assert.deepEqual(retriever.outcome, { applied: false, reason: "keyword_index_missing", matches: 0 });
  });

  it("reports keyword_index_missing before no_terms", async () => {
    const { index, fetchByIds } = setup(["alpha"]);
    const retriever = new SqliteKeywordRetriever({ index, physicalCollection: "other", limit: 5, fetchByIds });
    await retriever.invoke("?");
    assert.equal(retriever.outcome.reason, "keyword_index_missing");
  });

  it("returns documents in keyword order with keywordRank, skipping ids that were not fetched", async () => {
    const { index, fetchByIds } = setup(["gamma", "alpha beta", "alpha", "alpha alpha alpha"]);
    const retriever = new SqliteKeywordRetriever({
      index,
      physicalCollection: "p",
      limit: 5,
      fetchByIds: async (ids) => (await fetchByIds(ids)).filter((d) => d.pageContent !== "alpha"),
    });
    const result = await retriever.invoke("alpha");
    assert.equal(result.length, 2);
    assert.deepEqual(result.map((d) => d.metadata.keywordRank), [1, 3]);
    assert.deepEqual(retriever.outcome, { applied: true, matches: 2 });
  });

  it("applies with zero matches when nothing is found", async () => {
    const { index, fetchByIds } = setup(["alpha"]);
    const retriever = new SqliteKeywordRetriever({ index, physicalCollection: "p", limit: 5, fetchByIds });
    assert.deepEqual(await retriever.invoke("zzzz"), []);
    assert.deepEqual(retriever.outcome, { applied: true, matches: 0 });
  });

  it("lets errors propagate", async () => {
    const { index } = setup(["alpha"]);
    const retriever = new SqliteKeywordRetriever({
      index,
      physicalCollection: "p",
      limit: 5,
      fetchByIds: async () => {
        throw new Error("chroma down");
      },
    });
    await assert.rejects(() => retriever.invoke("alpha"), /chroma down/);
  });
});

describe("chunkKey", () => {
  it("prefers the document id, else documentId:chunkIndex", () => {
    assert.equal(chunkKey(new Document({ id: "x:1", pageContent: "t", metadata: {} })), "x:1");
    assert.equal(chunkKey(doc("abc", 4, "t")), "abc:4");
  });
});

describe("fuseWithKeywords", () => {
  it("ranks a chunk found by both lists first", async () => {
    // vector order: v0, shared, v2; keyword finds only shared (and k-only)
    const { index, docs, fetchByIds } = setup(["vector zero", "needle shared", "vector two", "needle needle needle konly"]);
    const vectorDocs = [docs[0], docs[1], docs[2]];
    const retriever = new SqliteKeywordRetriever({ index, physicalCollection: "p", limit: 10, fetchByIds });
    const { docs: fused, outcome } = await fuseWithKeywords({ question: "needle", vectorDocs, keywordRetriever: retriever, keywordWeight: 1 });
    assert.equal(fused[0].pageContent, "needle shared");
    assert.deepEqual(outcome, { applied: true, matches: 2 });
    assert.equal(fused.length, 4);
  });

  it("lets a high weight put a keyword-only chunk above vector-only ones", async () => {
    const { index, docs, fetchByIds } = setup(["vector zero", "vector one", "vector two", "needle only"]);
    const vectorDocs = [docs[0], docs[1], docs[2]];
    const make = () => new SqliteKeywordRetriever({ index, physicalCollection: "p", limit: 10, fetchByIds });
    const low = await fuseWithKeywords({ question: "needle", vectorDocs, keywordRetriever: make(), keywordWeight: 1 });
    assert.equal(low.docs[1].pageContent, "needle only"); // ties with the best vector hit, ahead of the others
    assert.equal(low.docs[0].pageContent, "vector zero");
    const high = await fuseWithKeywords({ question: "needle", vectorDocs, keywordRetriever: make(), keywordWeight: 10 });
    assert.equal(high.docs[0].pageContent, "needle only");
    assert.equal(high.docs[0].metadata.keywordRank, 1);
  });

  it("returns the vector documents unchanged when the keyword search is not applied", async () => {
    const { index, docs, fetchByIds } = setup(["alpha", "beta"]);
    const vectorDocs = [docs[1], docs[0]];
    const retriever = new SqliteKeywordRetriever({ index, physicalCollection: "gone", limit: 10, fetchByIds });
    const result = await fuseWithKeywords({ question: "alpha", vectorDocs, keywordRetriever: retriever, keywordWeight: 5 });
    assert.equal(result.docs, vectorDocs);
    assert.deepEqual(result.outcome, { applied: false, reason: "keyword_index_missing", matches: 0 });

    const noTerms = new SqliteKeywordRetriever({ index, physicalCollection: "p", limit: 10, fetchByIds });
    const second = await fuseWithKeywords({ question: "?", vectorDocs, keywordRetriever: noTerms, keywordWeight: 5 });
    assert.deepEqual(second.docs.map((d) => d.pageContent), ["beta", "alpha"]);
    assert.equal(second.outcome.reason, "no_terms");
  });

  it("copies keywordRank onto the vector document object when a chunk is in both lists", async () => {
    const { index, docs, fetchByIds } = setup(["needle one", "other", "needle needle needle two"]);
    const vectorDocs = [docs[0], docs[1], docs[2]];
    const retriever = new SqliteKeywordRetriever({ index, physicalCollection: "p", limit: 10, fetchByIds });
    const { docs: fused } = await fuseWithKeywords({ question: "needle", vectorDocs, keywordRetriever: retriever, keywordWeight: 1 });
    const one = fused.find((d) => d.pageContent === "needle one")!;
    const two = fused.find((d) => d.pageContent === "needle needle needle two")!;
    const other = fused.find((d) => d.pageContent === "other")!;
    assert.equal(one, docs[0]);
    assert.equal(two.metadata.keywordRank, 1);
    assert.equal(one.metadata.keywordRank, 2);
    assert.equal(other.metadata.keywordRank, undefined);
  });
});
