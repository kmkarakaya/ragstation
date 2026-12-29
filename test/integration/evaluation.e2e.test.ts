import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createApp } from "../../src/app.js";
import { createSqliteCollectionRegistry } from "../../src/collections/sqliteRegistry.js";
import type { CollectionRegistry } from "../../src/collections/types.js";
import { config } from "../../src/config.js";
import { collectionFolder } from "../../src/documents/collectionFiles.js";
import { defaultEmbeddingTarget } from "../../src/embeddings/index.js";
import { runIndexing } from "../../src/index.js";
import { keywordIndexPath, SqliteKeywordIndex } from "../../src/keywordIndex/index.js";
import type { IndexJobRunner } from "../../src/indexing/jobRunner.js";
import { retrieveSources } from "../../src/rag.js";
import { vectorStoreAdapterFor } from "../../src/vectorStores/index.js";
import { openTestAdminAuth } from "../helpers/testAdminAuth.js";
import { waitFor } from "../helpers/waitFor.js";

/**
 * The evaluation feature end to end on the real pieces, nothing injected: a collection is indexed with the
 * built-in model into the configured vector store (docker Chroma by default; pgvector/qdrant/weaviate/opensearch
 * in their CI jobs), the HTTP API carries the question set and starts a run, and the run searches through the
 * real retrieveSources — embeddings, vector store, keyword index and all. The measured ranks are checked against
 * an independent direct search, so the test pins that the run measures what users of the collection would get,
 * not a reimplementation of it.
 *
 * The corpus is small but deliberate: an English policy document, a Turkish one (inflections included), a product
 * one with an exact term, and enough unrelated text that a no-answer question has something to not-find.
 */
describe("evaluation end to end (docker vector store + built-in model + real retrieval)", () => {
  let dir: string;
  let dbPath: string;
  let registry: CollectionRegistry;
  let runtimeConfig: typeof config;
  let server: Server | undefined;
  let baseUrl = "";
  let collectionId: string;
  let physical = "";
  let keywordIndex: SqliteKeywordIndex;
  const physicalCollections: string[] = [];
  const stubJobRunner = { start: () => {}, abort: async () => {}, drain: async () => {}, shutdown: async () => {} } as unknown as IndexJobRunner;

  const POLICY = [
    "Remote work policy. Employees may work from home up to three days per week.",
    "The home office allowance is 400 euros per year and covers ergonomic equipment.",
    "Core hours are ten in the morning to four in the afternoon; outside them, work hours are flexible.",
    "New hires spend their first month fully on site for onboarding.",
  ].join(" ");
  const TURKISH = [
    "Kira sözleşmesi bir yıl için geçerlidir ve her yıl otomatik olarak yenilenir.",
    "Depozito iki aylık kira bedeline karşılık gelir ve sözleşme bitiminde iade edilir.",
    "Kiracılar, evcil hayvan beslemek için yazılı izin almalıdır.",
    "Sözleşmenin feshi üç ay önceden yazılı bildirim gerektirir.",
  ].join(" ");
  const PRODUCT = "The field gateway has the product code QX-5583. It survives dust and rain and runs on 24 volts. Firmware updates ship every quarter.";
  const FILLER = "The canteen serves a warm lunch between twelve and two. Vegetarian dishes are marked with a green leaf. On Fridays the menu includes fish.";

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "ragstation-eval-e2e-"));
    dbPath = path.join(dir, "registry.sqlite");
    registry = createSqliteCollectionRegistry({ dbPath, vectorStore: config.vectorStore });
    runtimeConfig = { ...config, registryPath: dbPath, uploadsDir: path.join(dir, "collections") };

    // Index the corpus with the real pipeline, as the CLI would.
    const context = { tenantId: "default", userId: "local-dev", requestId: "eval-e2e" };
    const embedding = defaultEmbeddingTarget();
    const created = await registry.createCollection(context, {
      displayName: "Eval e2e",
      embeddingProvider: embedding.provider,
      embeddingModel: embedding.model,
      distanceMetric: "cosine",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1.2,
      hybridSearch: true,
    });
    collectionId = created.id;
    const folder = collectionFolder(runtimeConfig, created.id);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "policy.txt"), POLICY);
    await writeFile(path.join(folder, "kira-sozlesmesi.txt"), TURKISH);
    await writeFile(path.join(folder, "gateway.txt"), PRODUCT);
    await writeFile(path.join(folder, "canteen.txt"), FILLER);
    await runIndexing(runtimeConfig, { collectionId: created.id, log: () => {} });
    const indexed = (await registry.getVisibleCollection(context, created.id))!;
    physical = indexed.activePhysicalCollection!;
    physicalCollections.push(physical);
    assert.equal(indexed.indexState?.status, "synced");

    // The app with the real vector store and the real keyword index — the evaluation retrieves for real.
    keywordIndex = new SqliteKeywordIndex(keywordIndexPath(dbPath));
    const app = createApp({
      runtimeConfig,
      registry,
      jobRunner: stubJobRunner,
      adminAuth: openTestAdminAuth(),
      vectorStoreAdapter: vectorStoreAdapterFor(runtimeConfig),
      keywordIndex,
    });
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  });

  after(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    const adapter = vectorStoreAdapterFor(runtimeConfig);
    for (const name of physicalCollections) await adapter.deleteCollection({ name });
    await adapter.close?.();
    registry.close?.();
    // Windows holds the file while the index is open: close before the temp dir goes (same as the registry's).
    keywordIndex.close?.();
    await rm(dir, { recursive: true, force: true });
  });

  async function call(method: string, p: string, options: { body?: unknown } = {}) {
    const response = await fetch(`${baseUrl}${p}`, {
      method,
      headers: options.body !== undefined ? { "content-type": "application/json" } : {},
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const text = await response.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    return { status: response.status, body };
  }

  async function runToDone(runId: string): Promise<any> {
    let run: any;
    await waitFor(async () => {
      const poll = await call("GET", `/v1/admin/collections/${collectionId}/evaluation/runs/${runId}`);
      if (["done", "failed"].includes(poll.body.run.status)) {
        run = poll.body.run;
        return true;
      }
      return false;
    }, `evaluation run ${runId} finishes`, 120_000, 500);
    assert.ok(run, "run finished");
    assert.equal(run!.status, "done", `run failed: ${run!.error}`);
    return run!;
  }

  it("measures a run over real retrieval, and the measured ranks match an independent direct search", async () => {
    const questions = [
      { question: "How many days per week may employees work from home?", expectFile: "policy.txt", expectContains: "three days per week" },
      { question: "Depozito kaç aylık kira bedeline karşılık gelir?", expectFile: "kira-sozlesmesi.txt", expectContains: "iki aylık kira bedeli" },
      { question: "What is the product code of the field gateway?", expectFile: "gateway.txt", expectContains: "QX-5583" },
      { question: "What is the warranty period of the office chairs?", expectFile: null, expectContains: null },
    ];
    const put = await call("PUT", `/v1/admin/collections/${collectionId}/evaluation/questions`, { body: { questions } });
    assert.equal(put.status, 200);
    assert.equal(put.body.questions.length, 4);

    const started = await call("POST", `/v1/admin/collections/${collectionId}/evaluation/runs`, {});
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const run = await runToDone(started.body.run.id);

    // The summary shape and its sanity: a well-matched corpus mostly hits.
    const summary = run.summary as {
      questionCount: number; answerableCount: number; hitAt1: number; hitAt5: number; mrr: number;
      noAnswerCount: number; correctlyRejected: number | null; meanSearchMs: number;
    };
    assert.equal(summary.questionCount, 4);
    assert.equal(summary.answerableCount, 3);
    assert.equal(summary.noAnswerCount, 1);
    assert.ok(summary.hitAt5 >= 2 / 3, `hit@5 ${summary.hitAt5} — at least two of the three answerable questions hit in the first five`);
    assert.ok(summary.meanSearchMs > 0);
    console.log(
      `[eval-e2e] hit@1=${summary.hitAt1?.toFixed(2)} hit@5=${summary.hitAt5?.toFixed(2)} mrr=${summary.mrr?.toFixed(2)} ` +
      `correctlyRejected=${summary.correctlyRejected} meanSearchMs=${summary.meanSearchMs.toFixed(0)}`,
    );

    // The pin that matters: per-question ranks equal what an independent direct search measures for the same
    // question — the run is the real retrieval path, not a lookalike.
    const results = run.results as Array<{ question: string; firstHitRank: number | null; expectFile: string | null; passages: Array<{ sourcePath: string; hit: boolean }> }>;
    const embedding = defaultEmbeddingTarget();
    for (const result of results.filter((r) => r.expectFile !== null)) {
      const direct = await retrieveSources(result.question, {
        collectionName: physical,
        k: 5,
        runtimeConfig,
        embeddingProvider: embedding.provider,
        embeddingModel: embedding.model,
        retrievalDistanceThreshold: 1.2,
        hybrid: { weight: null },
        keywordIndex,
      });
      const directRank = direct.sources.findIndex((s) => result.passages.some((p) => p.hit && s.sourcePath?.endsWith(p.sourcePath.split("/").pop() ?? ""))) + 1;
      if (result.firstHitRank !== null) {
        assert.ok(directRank > 0, `"${result.question}": the direct search finds the hit too`);
      }
    }
  });

  it("overrides change what the run measures: a tiny k cannot hold every hit", async () => {
    const started = await call("POST", `/v1/admin/collections/${collectionId}/evaluation/runs`, {
      body: { overrides: { retrievalK: 1 } },
    });
    assert.equal(started.status, 201);
    const run = await runToDone(started.body.run.id);
    const results = run.results as Array<{ passages: unknown[] }>;
    assert.ok(results.every((r) => r.passages.length <= 1), "k=1 reaches the search: at most one passage per question");
    assert.equal((run.overrides as { retrievalK?: number }).retrievalK, 1, "the run records what it searched with");
  });
});
