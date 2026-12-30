import assert from "node:assert/strict";
import Database from "better-sqlite3";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import type { RagCollection } from "../src/collections/types.js";
import { MAX_EVAL_RUNS_KEPT } from "../src/evaluation/types.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { createAdminAuthService } from "../src/http/adminAuth.js";
import type { RequestContext } from "../src/http/requestContext.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";
import { searchCollection } from "../src/collections/searchCollection.js";
import { DEFAULT_BUILTIN_RERANK_MODEL } from "../src/reranking/models.js";
import { VectorStoreUnreachableError } from "../src/vectorStores/types.js";
import { makeTestRuntimeConfig, writeCollectionFiles } from "./helpers/collections.js";
import { openTestAdminAuth } from "./helpers/testAdminAuth.js";
import { loginAs, mutate, seedAdminUsers } from "./helpers/authSession.js";
import { waitFor } from "./helpers/waitFor.js";

const stubJobRunner = { start: () => {}, abort: async () => {}, drain: async () => {}, shutdown: async () => {} } as unknown as IndexJobRunner;
const tenantA: RequestContext = { tenantId: "tenant-a", userId: "admin", requestId: "r" };
const tenantB: RequestContext = { tenantId: "tenant-b", userId: "admin", requestId: "r" };

const USERS = [
  { username: "viewer", role: "viewer" as const, tenantId: "tenant-a" },
  { username: "operator", role: "operator" as const, tenantId: "tenant-a" },
  { username: "admin", role: "admin" as const, tenantId: "tenant-a" },
];

const builtinCollection = (displayName: string) => ({
  displayName,
  embeddingProvider: "builtin" as const,
  embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
  distanceMetric: "l2" as const,
  chunkSize: 500,
  chunkOverlap: 100,
  retrievalK: 5,
  retrievalDistanceThreshold: 1,
});

describe("evaluation questions and runs in the registry", () => {
  it("replaces and lists questions in order, per tenant; deleting the collection sheds them", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const collection = await registry.createCollection(tenantA, builtinCollection("Docs"));
    assert.deepEqual(await registry.listEvalQuestions(tenantA, collection.id), []);

    const questions = [
      { id: "q1", question: "First?", expectFile: "a.md", expectContains: "one" },
      { id: "q2", question: "Second?", expectFile: null, expectContains: null },
    ];
    await registry.replaceEvalQuestions({ tenantId: tenantA.tenantId, collectionId: collection.id, questions });
    const listed = await registry.listEvalQuestions(tenantA, collection.id);
    assert.deepEqual(listed.map((q) => q.id), ["q1", "q2"], "position order kept");
    assert.equal(listed[1].expectFile, null);
    assert.deepEqual(await registry.listEvalQuestions(tenantB, collection.id), [], "another tenant sees none");

    await registry.replaceEvalQuestions({ tenantId: tenantA.tenantId, collectionId: collection.id, questions: [questions[1]] });
    assert.deepEqual((await registry.listEvalQuestions(tenantA, collection.id)).map((q) => q.id), ["q2"], "the set is replaced, not merged");

    await registry.deleteCollection(tenantA, collection.id);
    assert.deepEqual(await registry.listEvalQuestions(tenantA, collection.id), [], "cascade");
    registry.close?.();
  });

  it("runs their lifecycle: create running, progress, finish done; interrupt sweep; delete", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const collection = await registry.createCollection(tenantA, builtinCollection("Docs"));
    const run = {
      id: "run-1",
      collectionId: collection.id,
      tenantId: tenantA.tenantId,
      status: "running" as const,
      overrides: { retrievalK: 8 }, settings: null,
      questions: [{ id: "q1", question: "Q?", expectFile: "a.md", expectContains: null }],
      progressDone: 0,
      progressTotal: 1,
      summary: null,
      results: null,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    await registry.createEvalRun(run);
    assert.equal((await registry.getEvalRun(tenantA, collection.id, "run-1"))?.status, "running");
    assert.equal(await registry.getEvalRun(tenantB, collection.id, "run-1"), null, "another tenant sees none");

    await registry.updateEvalRunProgress({ id: "run-1", progressDone: 1 });
    assert.equal((await registry.getEvalRun(tenantA, collection.id, "run-1"))?.progressDone, 1);

    const summary = {
      questionCount: 1, answerableCount: 1, hitAt1: 1, hitAt5: 1, mrr: 1,
      hitWithinThreshold: 1, hitVisible: 1, noAnswerCount: 0, correctlyRejected: null, errorCount: 0, meanSearchMs: 12,
    };
    const results = [{
      id: "q1", question: "Q?", expectFile: "a.md", expectContains: null,
      firstHitRank: 1, bestDistance: 0.2, hitWithinThreshold: true, hitVisible: true, correctlyRejected: null,
      passages: [{ sourcePath: "a.md", distance: 0.2, hit: true }], searchMs: 12, error: null,
    }];
    await registry.finishEvalRun({ id: "run-1", status: "done", summary, results });
    const finished = await registry.getEvalRun(tenantA, collection.id, "run-1");
    assert.equal(finished?.status, "done");
    assert.equal(finished?.summary?.hitAt1, 1);
    assert.equal(finished?.results?.[0]?.firstHitRank, 1);
    assert.ok(finished?.finishedAt, "finished_at stamped");
    assert.deepEqual((await registry.listEvalRuns(tenantA, collection.id)).map((r) => r.id), ["run-1"]);

    // A run left running is interrupted by the startup sweep, not by delete.
    await registry.createEvalRun({ ...run, id: "run-2" });
    assert.equal(await registry.interruptRunningEvalRuns(), 1);
    assert.equal((await registry.getEvalRun(tenantA, collection.id, "run-2"))?.status, "interrupted");
    assert.equal(await registry.interruptRunningEvalRuns(), 0, "nothing running anymore");

    await registry.deleteEvalRun({ tenantId: tenantA.tenantId, collectionId: collection.id, runId: "run-2" });
    assert.deepEqual((await registry.listEvalRuns(tenantA, collection.id)).map((r) => r.id), ["run-1"]);

    await registry.deleteCollection(tenantA, collection.id);
    assert.deepEqual(await registry.listEvalRuns(tenantA, collection.id), [], "cascade");
    registry.close?.();
  });
});

describe("how many runs are kept", () => {
  it("a new run sheds the oldest finished one beyond the limit", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const collection = await registry.createCollection(tenantA, builtinCollection("Docs"));
    for (let i = 0; i < MAX_EVAL_RUNS_KEPT + 3; i += 1) {
      await registry.createEvalRun({
        id: `run-${i}`, collectionId: collection.id, tenantId: tenantA.tenantId, status: "done", overrides: null, settings: null,
        questions: [], progressDone: 0, progressTotal: 0, summary: null, results: null, error: null,
        startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), finishedAt: null,
      });
    }
    const runs = await registry.listEvalRuns(tenantA, collection.id);
    assert.equal(runs.length, MAX_EVAL_RUNS_KEPT);
    assert.equal(runs[0].id, `run-${MAX_EVAL_RUNS_KEPT + 2}`);
    assert.equal(runs.at(-1)!.id, "run-3", "the three oldest are gone");
    registry.close?.();
  });
});

describe("the evaluation API", () => {
  let server: Server | undefined;
  let registry: SqliteRegistry | undefined;
  let baseUrl = "";
  /** What the injected retrieve saw, call by call. */
  let retrieveCalls: Array<{ question: string; options: Record<string, unknown> }> = [];
  let retrieveAnswer: (question: string, options: { k?: number; retrievalDistanceThreshold?: number }) => { sources: Array<{ content: string; sourcePath: string; distanceScore: number }> };

  afterEach(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    registry?.close?.();
    registry = undefined;
    retrieveCalls = [];
    for (const cleanup of cleanups) await cleanup();
    cleanups = [];
  });

  /** The runs started since the last start(), so a test can wait for them to end. */
  let runsEnded: Promise<void>[] = [];

  let cleanups: Array<() => Promise<void>> = [];

  async function start(options: { adminAuth?: boolean; runtimeConfig?: ResolvedConfig; held?: Array<() => Promise<void>> } = {}) {
    runsEnded = [];
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    if (options.adminAuth) await seedAdminUsers(registry, USERS);
    const runtimeConfig: ResolvedConfig = options.runtimeConfig ?? { ...config, chat: { ...config.chat } };
    const adminAuth = options.adminAuth ? createAdminAuthService({ users: registry }) : openTestAdminAuth();
    // Runs execute in line: the test awaits them by polling the run row.
    const enqueue = (work: () => Promise<void>) => {
      if (options.held) options.held.push(work);
      else runsEnded.push(work().catch(() => {}));
    };
    const app = createApp({
      runtimeConfig,
      registry,
      jobRunner: stubJobRunner,
      adminAuth,
      evaluation: {
        enqueue,
        retrieve: async (question, options) => {
          retrieveCalls.push({ question, options: options as Record<string, unknown> });
          return retrieveAnswer(question, options as { k?: number; retrievalDistanceThreshold?: number }) as never;
        },
      },
      healthChecks: {
        checkChromaHealth: async () => ({ ok: true, latencyMs: 0, details: { reachable: true, collectionReadable: true } }),
      },
    });
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return { registry, onCleanup: (cleanup: () => Promise<void>) => cleanups.push(cleanup) };
  }

  async function call(method: string, path: string, options: { body?: unknown; headers?: Record<string, string> } = {}) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...(options.body !== undefined ? { "content-type": "application/json" } : {}), ...(options.headers ?? {}) },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const text = await response.text();
    let body: any = text;
    try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    return { status: response.status, body };
  }

  const tenantHeaders = { "x-tenant-id": "tenant-a", "x-user-id": "admin" };

  async function seedReadyCollection(reg: SqliteRegistry): Promise<RagCollection> {
    const collection = await reg.createCollection(tenantA, builtinCollection("Docs"));
    await reg.updateCollection(tenantA, collection.id, {
      status: "ready",
      activePhysicalCollection: "phys_docs",
      activeVersion: "v1",
      activeEmbeddingProvider: "builtin",
      activeEmbeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
    });
    return { ...collection, activePhysicalCollection: "phys_docs" } as RagCollection;
  }

  const QUESTIONS = [
    { question: "When does the agreement end?", expectFile: "agreement.md", expectContains: "ends on 31 December" },
    { question: "What is the meaning of life?", expectFile: null, expectContains: null },
  ];

  it("questions: put replaces the set, get lists it; the shape rules are enforced", async () => {
    const { registry: reg } = await start();
    const collection = await seedReadyCollection(reg);

    const empty = await call("GET", `/v1/admin/collections/${collection.id}/evaluation/questions`, { headers: tenantHeaders });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.questions, []);

    const put = await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: { questions: QUESTIONS },
      headers: tenantHeaders,
    });
    assert.equal(put.status, 200);
    assert.equal(put.body.questions.length, 2);
    assert.ok(put.body.questions[0].id, "ids generated");
    assert.equal(put.body.questions[0].expectFile, "agreement.md");

    const listed = await call("GET", `/v1/admin/collections/${collection.id}/evaluation/questions`, { headers: tenantHeaders });
    assert.equal(listed.body.questions.length, 2);

    // Shape rules: a no-answer question cannot expect a passage; strict object; length bounds.
    const badShape = await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: { questions: [{ question: "q", expectFile: null, expectContains: "x" }] },
      headers: tenantHeaders,
    });
    assert.equal(badShape.status, 400);
    assert.match((badShape.body as { message?: string }).message ?? "", /no-answer/);
    // The message is what the audit row keeps, so it names the position and never the question's text.
    const secret = await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: { questions: [{ question: "What is Ayse's salary?", expectFile: null, expectContains: "x" }] },
      headers: tenantHeaders,
    });
    assert.equal(secret.status, 400);
    assert.doesNotMatch(JSON.stringify(secret.body), /salary/);
    const longFile = await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: { questions: [{ question: "q", expectFile: "a".repeat(1001), expectContains: null }] },
      headers: tenantHeaders,
    });
    assert.equal(longFile.status, 400, "expectFile is bounded");
    const unknownKey = await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: { questions: [{ question: "q", expectFile: "a.md", expectContains: null, extra: 1 }] },
      headers: tenantHeaders,
    });
    assert.equal(unknownKey.status, 400);

    // Another tenant never reaches the collection's evaluation (the admin API answers 403 for a collection
    // that exists but is not the tenant's — the same as every other collection-scoped admin route).
    const foreign = await call("GET", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      headers: { "x-tenant-id": "tenant-b", "x-user-id": "admin" },
    });
    assert.equal(foreign.status, 403);
  });

  it("a run searches every question through the retrieval path and measures the summary", async () => {
    const { registry: reg } = await start();
    const collection = await seedReadyCollection(reg);
    await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: { questions: QUESTIONS },
      headers: tenantHeaders,
    });

    // The fake retrieval: the agreement question hits at rank 2; the no-answer question's best passage stays
    // beyond the collection's distance threshold of 1 — the correct rejection.
    retrieveAnswer = (question, { retrievalDistanceThreshold }) => {
      if (question.includes("agreement")) {
        return {
          sources: [
            { content: "noise", sourcePath: "other.md", distanceScore: 0.4 },
            { content: "The agreement ends on 31 December 2026.", sourcePath: "agreement.md", distanceScore: 0.5 },
          ],
        };
      }
      // As retrieveSources does: nothing beyond the threshold comes back.
      return { sources: [{ content: "unrelated", sourcePath: "other.md", distanceScore: 1.5 }].filter((s) => s.distanceScore <= retrievalDistanceThreshold!) };
    };

    const started = await call("POST", `/v1/admin/collections/${collection.id}/evaluation/runs`, {
      body: { overrides: { retrievalK: 8 } },
      headers: tenantHeaders,
    });
    assert.equal(started.status, 201);
    const runId = started.body.run.id;
    assert.equal(started.body.run.progress.total, 2);

    // Poll until done.
    let finished: any;
    await waitFor(async () => {
      const poll = await call("GET", `/v1/admin/collections/${collection.id}/evaluation/runs/${runId}`, { headers: tenantHeaders });
      if (poll.body.run.status === "done") {
        finished = poll.body.run;
        return true;
      }
      assert.notEqual(poll.body.run.status, "failed", `run failed: ${poll.body.run.error}`);
      return false;
    }, "evaluation run finishes", 30_000, 100);
    assert.ok(finished);
    assert.equal(finished!.summary.answerableCount, 1);
    assert.equal(finished!.summary.hitAt1, 0, "the hit is rank 2, not 1");
    assert.equal(finished!.summary.hitAt5, 1);
    assert.equal(finished!.summary.noAnswerCount, 1);
    assert.equal(finished!.summary.correctlyRejected, 1, "the no-answer question stayed beyond the threshold");
  });

  it("a run is refused without questions, and on a collection never indexed", async () => {
    const { registry: reg } = await start();
    const collection = await seedReadyCollection(reg);
    const noQuestions = await call("POST", `/v1/admin/collections/${collection.id}/evaluation/runs`, { headers: tenantHeaders });
    assert.equal(noQuestions.status, 409);
    assert.equal(noQuestions.body.code, "EVALUATION_RUN_REFUSED");
    assert.equal((noQuestions.body as { details?: { reason?: string } }).details?.reason, "no_questions");

    const neverIndexed = await reg.createCollection(tenantA, builtinCollection("Fresh"));
    await call("PUT", `/v1/admin/collections/${neverIndexed.id}/evaluation/questions`, {
      body: { questions: QUESTIONS },
      headers: tenantHeaders,
    });
    const refused = await call("POST", `/v1/admin/collections/${neverIndexed.id}/evaluation/runs`, { headers: tenantHeaders });
    assert.equal(refused.status, 409);
    assert.equal((refused.body as { details?: { reason?: string } }).details?.reason, "never_indexed");
  });

  it("one run per collection at a time: a second start is refused, and nothing queues behind it", async () => {
    const { registry: reg } = await start();
    const collection = await seedReadyCollection(reg);
    await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: { questions: [QUESTIONS[0]] },
      headers: tenantHeaders,
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    retrieveAnswer = () => gate.then(() => ({ sources: [] })) as never;

    const url = `/v1/admin/collections/${collection.id}/evaluation/runs`;
    const first = await call("POST", url, { headers: tenantHeaders });
    assert.equal(first.status, 201);
    const second = await call("POST", url, { headers: tenantHeaders });
    assert.equal(second.status, 409);
    assert.equal(second.body.code, "EVALUATION_RUN_REFUSED");
    assert.equal(second.body.details.reason, "run_active");
    release();
    await waitFor(async () => (await call("GET", `${url}/${first.body.run.id}`, { headers: tenantHeaders })).body.run.status === "done",
      "first run finishes", 30_000, 50);
    assert.equal((await call("POST", url, { headers: tenantHeaders })).status, 201, "a finished run frees the collection");
  });

  /** Starts a run of two questions; `during` happens inside the first search. */
  async function runWhile(during: (reg: SqliteRegistry, collection: RagCollection) => Promise<unknown>) {
    const { registry: reg } = await start();
    const collection = await seedReadyCollection(reg);
    await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: { questions: QUESTIONS },
      headers: tenantHeaders,
    });
    retrieveAnswer = () => (retrieveCalls.length === 1
      ? during(reg, collection).then(() => ({ sources: [] }))
      : { sources: [] }) as never;
    const started = await call("POST", `/v1/admin/collections/${collection.id}/evaluation/runs`, { headers: tenantHeaders });
    assert.equal(started.status, 201);
    await Promise.all(runsEnded);
    return { reg, collection, runId: started.body.run.id as string };
  }

  it("a run stops when its collection is deleted", async () => {
    await runWhile((reg, collection) => reg.deleteCollection(tenantA, collection.id));
    assert.equal(retrieveCalls.length, 2, "the two searches of the question in flight; the second question is not searched");
  });

  it("a run stops when it is interrupted (shutdown), and stays interrupted", async () => {
    const { reg, collection, runId } = await runWhile((reg) => reg.interruptRunningEvalRuns());
    assert.equal(retrieveCalls.length, 2, "the two searches of the question in flight");
    assert.equal((await reg.getEvalRun(tenantA, collection.id, runId))?.status, "interrupted");
    // Also when the search in flight ends the run: it cannot turn an interrupted run into a finished one.
    await reg.finishEvalRun({ id: runId, status: "failed", error: "model closed" });
    assert.equal((await reg.getEvalRun(tenantA, collection.id, runId))?.status, "interrupted");
  });

  it("a run fails when the collection's index is swapped while it goes", async () => {
    const { reg, collection, runId } = await runWhile((reg, collection) =>
      reg.updateCollection(tenantA, collection.id, { activePhysicalCollection: "phys_docs_v2" }));
    assert.equal(retrieveCalls.length, 2);
    const run = await reg.getEvalRun(tenantA, collection.id, runId);
    assert.equal(run?.status, "failed");
    assert.match(run?.error ?? "", /re-indexed/);
  });

  it("an internal error's text never reaches the client — not in the run's, not in a question's error", async () => {
    const { reg, collection, runId } = await runWhile(async () => {
      throw new Error("SQLITE_ERROR at C:/srv/data/registry.sqlite");
    });
    const run = await reg.getEvalRun(tenantA, collection.id, runId);
    // One failing question no longer fails the run: the error is recorded on the question, sanitised the same way.
    assert.equal(run?.status, "done");
    const errored = run?.results?.find((result) => result.error !== null);
    assert.ok(errored, "the failed question carries an error");
    assert.match(errored!.error!, /internal error/);
    assert.doesNotMatch(errored!.error!, /SQLITE|registry/);
    assert.equal(run?.summary?.errorCount, 1);
    assert.equal(run?.summary?.answerableCount, 0, "the errored question is out of the shares; the other was a no-answer one");
  });

  for (const [step, answer] of [
    ["reranker", { rerank: { model: "m", applied: false, reason: "model_loading", candidates: 1 } }],
    ["keyword search", { keyword: { applied: false, reason: "keyword_index_missing", matches: 0, weight: 0.5 } }],
    ["MMR", { mmr: { applied: false, lambda: 0.5, candidates: 1, selected: 0, reason: "failed" } }],
  ] as const) {
    it(`a run whose ${step} could not run fails instead of measuring plain vector search`, async () => {
      const { registry: reg } = await start();
      const collection = await seedReadyCollection(reg);
      await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
        body: { questions: [QUESTIONS[0]] },
        headers: tenantHeaders,
      });
      retrieveAnswer = () => ({ sources: [], ...answer }) as never;
      const started = await call("POST", `/v1/admin/collections/${collection.id}/evaluation/runs`, { body: { overrides: {} }, headers: tenantHeaders });
      assert.equal(started.body.run.overrides, null, "nothing overridden is null");
      await Promise.all(runsEnded);
      const run = (await reg.getEvalRun(tenantA, collection.id, started.body.run.id))!;
      assert.equal(run.status, "failed");
      assert.match(run.error ?? "", new RegExp(step === "MMR" ? "MMR" : step));
      assert.equal(run.summary, null);
    });
  }

  it("a run whose questions all fail says why — when the vector store cannot be reached, without its address", async () => {
    const { registry: reg } = await start();
    const collection = await seedReadyCollection(reg);
    await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: { questions: QUESTIONS },
      headers: tenantHeaders,
    });
    retrieveAnswer = () => { throw new VectorStoreUnreachableError("connect ECONNREFUSED 10.0.0.5:8000"); };
    const started = await call("POST", `/v1/admin/collections/${collection.id}/evaluation/runs`, { headers: tenantHeaders });
    await Promise.all(runsEnded);
    const run = await reg.getEvalRun(tenantA, collection.id, started.body.run.id);
    assert.equal(run?.status, "failed");
    assert.match(run?.error ?? "", /vector store cannot be reached/);
    assert.doesNotMatch(run?.error ?? "", /10\.0\.0\.5/, "the address is internal detail");
    assert.match(run?.error ?? "", /in a row|No question/, "the failure is the questions', aggregated");
  });

  it("questions failing in a row stop the run early instead of burning the queue", async () => {
    const { registry: reg } = await start();
    const collection = await seedReadyCollection(reg);
    // Ten questions, every search failing: after the third in a row the run stops — seven are never searched.
    await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: { questions: Array.from({ length: 10 }, (_, i) => ({ question: `q${i}?`, expectFile: "a.md", expectContains: null })) },
      headers: tenantHeaders,
    });
    retrieveAnswer = () => { throw new VectorStoreUnreachableError("connect ECONNREFUSED 10.0.0.5:8000"); };
    const started = await call("POST", `/v1/admin/collections/${collection.id}/evaluation/runs`, { headers: tenantHeaders });
    await Promise.all(runsEnded);
    const run = await reg.getEvalRun(tenantA, collection.id, started.body.run.id);
    assert.equal(run?.status, "failed");
    assert.equal(retrieveCalls.length, 3, "three consecutive errors are evidence enough");
    assert.match(run?.error ?? "", /3 questions in a row/);
  });

  it("runs list newest first; a finished run deletes, a running one does not; unknown ids 404", async () => {
    const { registry: reg } = await start();
    const collection = await seedReadyCollection(reg);
    await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: { questions: [QUESTIONS[0]] },
      headers: tenantHeaders,
    });
    retrieveAnswer = () => ({ sources: [{ content: "The agreement ends on 31 December 2026.", sourcePath: "agreement.md", distanceScore: 0.3 }] });

    const missing = await call("GET", `/v1/admin/collections/${collection.id}/evaluation/runs/run-nope`, { headers: tenantHeaders });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, "EVALUATION_RUN_NOT_FOUND");

    const started = await call("POST", `/v1/admin/collections/${collection.id}/evaluation/runs`, { headers: tenantHeaders });
    assert.equal(started.status, 201);
    const runId = started.body.run.id;
    await waitFor(async () => {
      const poll = await call("GET", `/v1/admin/collections/${collection.id}/evaluation/runs/${runId}`, { headers: tenantHeaders });
      return poll.body.run.status === "done";
    }, "evaluation run finishes", 30_000, 100);

    const list = await call("GET", `/v1/admin/collections/${collection.id}/evaluation/runs`, { headers: tenantHeaders });
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.runs.map((r: { id: string }) => r.id), [runId]);

    const deleted = await call("DELETE", `/v1/admin/collections/${collection.id}/evaluation/runs/${runId}`, { headers: tenantHeaders });
    assert.equal(deleted.status, 204);
    const gone = await call("GET", `/v1/admin/collections/${collection.id}/evaluation/runs/${runId}`, { headers: tenantHeaders });
    assert.equal(gone.status, 404);
  });

  it("the overrides reach the search, and only them", async () => {
    const { registry: reg } = await start();
    const collection = await seedReadyCollection(reg);
    await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: { questions: [QUESTIONS[0]] },
      headers: tenantHeaders,
    });
    retrieveAnswer = () => ({ sources: [] });

    const started = await call("POST", `/v1/admin/collections/${collection.id}/evaluation/runs`, {
      body: { overrides: { retrievalK: 9, mmr: true, mmrLambda: 0.8, rerankModel: null } },
      headers: tenantHeaders,
    });
    assert.equal(started.status, 201);
    await waitFor(async () => {
      const poll = await call("GET", `/v1/admin/collections/${collection.id}/evaluation/runs/${started.body.run.id}`, { headers: tenantHeaders });
      return poll.body.run.status === "done" || poll.body.run.status === "failed";
    }, "evaluation run finishes", 30_000, 100);
    assert.equal(retrieveCalls.length, 2, "the measured search and the live one");
    const options = retrieveCalls[0].options as {
      k?: number; mmr?: { lambda?: number }; rerank?: unknown; collectionName?: string; retrievalDistanceThreshold?: number;
    };
    // k and the threshold do NOT reach the search: the measurement searches deep (at least EVAL_MEASURE_DEPTH)
    // and unfiltered, and applies both analytically — that is what makes hitWithinThreshold and hitVisible honest.
    assert.equal(options.k, 10, "measured at the evaluation depth, not the override's 9");
    assert.equal(options.retrievalDistanceThreshold, Number.MAX_SAFE_INTEGER, "unfiltered: the threshold is applied in the measurement");
    assert.equal(options.mmr?.lambda, 0.8);
    assert.equal(options.rerank, undefined, "rerankModel null in overrides = no rerank object even when the collection had none");
    assert.equal(options.collectionName, "phys_docs", "searches the active physical collection");
    const live = retrieveCalls[1].options as typeof options;
    assert.equal(live.k, 9, "the live search asks for the run's k");
    assert.equal(live.retrievalDistanceThreshold, 1, "inside the run's threshold");
    assert.equal(live.mmr?.lambda, 0.8);

    // The run records what it searched with: the collection's own settings with the overrides over them, so two
    // runs can be compared without guessing what the collection looked like back then.
    const runRow = await reg.getEvalRun(tenantA, collection.id, started.body.run.id);
    assert.equal(runRow?.settings?.retrievalK, 9, "the override is in the snapshot");
    assert.equal(runRow?.settings?.mmrLambda, 0.8);
    assert.equal(runRow?.settings?.rerankModel, null);
    assert.equal(runRow?.settings?.retrievalDistanceThreshold, 1, "the collection's own, not overridden");
    assert.equal(runRow?.settings?.hybridSearch, false, "the collection's own default");
    const listed = await call("GET", `/v1/admin/collections/${collection.id}/evaluation/runs/${started.body.run.id}`, { headers: tenantHeaders });
    assert.equal(listed.body.run.settings.retrievalK, 9, "the API answers the snapshot");

    // Invalid overrides are a 400 before anything starts.
    const bad = await call("POST", `/v1/admin/collections/${collection.id}/evaluation/runs`, {
      body: { overrides: { retrievalK: 99 } },
      // (no such run is started: the answer is the 400 alone)
      headers: tenantHeaders,
    });
    assert.equal(bad.status, 400);
  });

  it("a collection reranking through an external service is measured through it, and an override leaves it out", async () => {
    const { registry: reg } = await start();
    const service = await reg.createRerankService(tenantA, { displayName: "Reranker", baseUrl: "http://reranker/v1", apiKey: "k1" });
    const collection = await seedReadyCollection(reg);
    await reg.updateCollection(tenantA, collection.id, { rerankModel: "ext-reranker-x", rerankServiceId: service.id } as never);
    await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: { questions: [QUESTIONS[0]] },
      headers: tenantHeaders,
    });
    retrieveAnswer = () => ({ sources: [] });

    const run = async (overrides?: Record<string, unknown>) => {
      retrieveCalls = [];
      const started = await call("POST", `/v1/admin/collections/${collection.id}/evaluation/runs`, {
        body: overrides ? { overrides } : {},
        headers: tenantHeaders,
      });
      assert.equal(started.status, 201);
      await waitFor(async () => {
        const poll = await call("GET", `/v1/admin/collections/${collection.id}/evaluation/runs/${started.body.run.id}`, { headers: tenantHeaders });
        return poll.body.run.status === "done" || poll.body.run.status === "failed";
      }, "evaluation run finishes", 30_000, 100);
      return started.body.run.id;
    };

    // The collection's own reranker: both searches go through the external service — the measured one is given
    // the runner directly, the live one resolves it inside searchCollection. Never silently in vector order.
    await run();
    assert.equal(retrieveCalls.length, 2);
    for (const [i, what] of [[0, "measured"], [1, "live"]] as const) {
      const options = retrieveCalls[i].options as { rerank?: { model?: string }; rerankRunner?: unknown };
      assert.equal(options.rerank?.model, "ext-reranker-x", `${what} search scores with the service's model`);
      assert.equal(typeof options.rerankRunner, "function", `${what} search carries the external runner`);
    }

    // An override switching the reranker off: no rerank object, no runner, in either search.
    await run({ rerankModel: null });
    for (const [i, what] of [[0, "measured"], [1, "live"]] as const) {
      const options = retrieveCalls[i].options as { rerank?: unknown; rerankRunner?: unknown };
      assert.equal(options.rerank, undefined, `${what}: switched off is switched off`);
      assert.equal(options.rerankRunner, undefined, `${what}: no external runner`);
    }

    // An override naming another model reads in built-in terms (the override's promise): the rerank object is
    // there, but the external service is not — a different model is never sent to a service it was not chosen for.
    await run({ rerankModel: DEFAULT_BUILTIN_RERANK_MODEL });
    for (const [i, what] of [[0, "measured"], [1, "live"]] as const) {
      const options = retrieveCalls[i].options as { rerank?: { model?: string }; rerankRunner?: unknown };
      assert.equal(options.rerank?.model, DEFAULT_BUILTIN_RERANK_MODEL, `${what}: the override's model`);
      assert.equal(options.rerankRunner, undefined, `${what}: the service stays out of it`);
    }
  });

  it("question ids the client sends are kept, so a question can be followed across edits and runs", async () => {
    const { registry: reg } = await start();
    const collection = await seedReadyCollection(reg);
    const url = `/v1/admin/collections/${collection.id}/evaluation/questions`;

    const put = await call("PUT", url, {
      body: {
        questions: [
          { id: "agreement-end", question: "When does the agreement end?", expectFile: "agreement.md", expectContains: null },
          { question: "A new question without id?", expectFile: "agreement.md", expectContains: null },
        ],
      },
      headers: tenantHeaders,
    });
    assert.equal(put.status, 200);
    assert.equal(put.body.questions[0].id, "agreement-end", "the client-given id is kept");
    assert.ok(put.body.questions[1].id, "the one without gets a generated id");

    // An edit of the text keeps the id: it is the same question, and the runs of it stay comparable.
    const edit = await call("PUT", url, {
      body: { questions: [{ id: "agreement-end", question: "When does the agreement end, exactly?", expectFile: "agreement.md", expectContains: null }] },
      headers: tenantHeaders,
    });
    assert.equal(edit.body.questions[0].id, "agreement-end");
    const listed = await call("GET", url, { headers: tenantHeaders });
    assert.equal(listed.body.questions[0].id, "agreement-end");

    // Duplicate ids are refused — two questions sharing one would compare into each other across runs.
    const dupe = await call("PUT", url, {
      body: {
        questions: [
          { id: "same", question: "one?", expectFile: null, expectContains: null },
          { id: "same", question: "two?", expectFile: null, expectContains: null },
        ],
      },
      headers: tenantHeaders,
    });
    assert.equal(dupe.status, 400);
    assert.match((dupe.body as { message?: string }).message ?? "", /same id/);
    assert.equal(JSON.stringify(dupe.body).includes("one?"), false, "positions, not question texts");
  });

  it("PUT answers warnings for expectFile names that match nothing, match twice, or cannot be found", async () => {
    const made = await makeTestRuntimeConfig();
    const { registry: reg, onCleanup } = await start({ runtimeConfig: made.runtimeConfig });
    onCleanup(made.cleanup);
    const collection = await seedReadyCollection(reg);
    await writeCollectionFiles(made.runtimeConfig, collection.id, {
      "agreement.md": "text",
      "hidden.md": "text",
      "data.xyz": "text",
    });
    // Ambiguity needs the same bare name in two subfolders — writeCollectionFiles is flat.
    const fs = await import("node:fs/promises");
    const pathMod = await import("node:path");
    const { collectionFolder } = await import("../src/documents/collectionFiles.js");
    const folder = collectionFolder(made.runtimeConfig, collection.id);
    for (const sub of ["2025", "2026"]) {
      await fs.mkdir(pathMod.join(folder, sub), { recursive: true });
      await fs.writeFile(pathMod.join(folder, sub, "report.pdf"), "x");
    }
    await reg.hideDocument({ tenantId: tenantA.tenantId, collectionId: collection.id, fileName: "hidden.md", hiddenBy: "admin" });

    const put = await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: {
        questions: [
          { question: "hits fine?", expectFile: "agreement.md", expectContains: null },
          { question: "typo?", expectFile: "agreemnet.md", expectContains: null },
          { question: "bare name?", expectFile: "report.pdf", expectContains: null },
          { question: "full path?", expectFile: "2025/report.pdf", expectContains: null },
          { question: "hidden?", expectFile: "hidden.md", expectContains: null },
          { question: "unsupported?", expectFile: "data.xyz", expectContains: null },
          { question: "no answer?", expectFile: null, expectContains: null },
        ],
      },
      headers: tenantHeaders,
    });
    assert.equal(put.status, 200);
    const warnings = put.body.warnings as Array<{ questionIndex: number; expectFile: string; reason: string }>;
    const byIndex = new Map(warnings.map((w) => [w.questionIndex, w.reason]));
    assert.equal(byIndex.size, 4, "exactly the four broken ones warn");
    assert.equal(byIndex.get(1), "no_matching_document", "the typo");
    assert.equal(byIndex.get(2), "ambiguous_match", "the bare name in two subfolders");
    assert.equal(byIndex.get(4), "document_out_of_search", "the hidden one");
    assert.equal(byIndex.get(5), "document_not_supported", "the one the indexer skips");
    assert.equal(byIndex.has(0), false, "a clean match warns nothing");
    assert.equal(byIndex.has(3), false, "the full path is not ambiguous");
    assert.equal(byIndex.has(6), false, "a no-answer question has no file to check");
    // The write itself succeeded: warnings never block.
    assert.equal(put.body.questions.length, 7);
  });

  it("a running run cancels: it stops after the question in flight and keeps no results", async () => {
    const { registry: reg } = await start();
    const collection = await seedReadyCollection(reg);
    await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: { questions: QUESTIONS },
      headers: tenantHeaders,
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    retrieveAnswer = () => gate.then(() => ({ sources: [] })) as never;

    const runsUrl = `/v1/admin/collections/${collection.id}/evaluation/runs`;
    const started = await call("POST", runsUrl, { headers: tenantHeaders });
    assert.equal(started.status, 201);
    const runId = started.body.run.id;
    await waitFor(async () => retrieveCalls.length === 1, "the first question is in flight", 10_000, 20);

    const cancelled = await call("POST", `${runsUrl}/${runId}/cancel`, { headers: tenantHeaders });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.run.status, "cancelled");

    // The gate opens; the question in flight ends, but nothing more is searched and nothing is written over the cancel.
    release();
    await Promise.all(runsEnded);
    const run = await reg.getEvalRun(tenantA, collection.id, runId);
    assert.equal(run?.status, "cancelled", "finishEvalRun cannot overwrite a cancel");
    assert.equal(run?.results, null, "a cancelled run keeps no half-results");
    assert.equal(run?.progressDone, 0, "progress stays where the run was stopped");
    assert.equal(retrieveCalls.length, 2, "the question in flight ends its two searches; the second question is never searched");

    // What is not running cannot be cancelled; what is cancelled can be deleted.
    const again = await call("POST", `${runsUrl}/${runId}/cancel`, { headers: tenantHeaders });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "EVALUATION_RUN_NOT_ACTIVE");
    const missing = await call("POST", `${runsUrl}/run-nope/cancel`, { headers: tenantHeaders });
    assert.equal(missing.status, 404);
    const deleted = await call("DELETE", `${runsUrl}/${runId}`, { headers: tenantHeaders });
    assert.equal(deleted.status, 204, "a cancelled run deletes like a finished one");
  });

  it("hitVisible in the API: a hit beyond k or the threshold is measured but not visible", async () => {
    const { registry: reg } = await start();
    const collection = await seedReadyCollection(reg);
    await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: { questions: [QUESTIONS[0]] },
      headers: tenantHeaders,
    });
    // The hit is rank 2 within the threshold; the run overrides k to 1, so a live search would not show it.
    retrieveAnswer = (_question, { k }) => ({
      sources: [
        { content: "noise", sourcePath: "other.md", distanceScore: 0.4 },
        { content: "The agreement ends on 31 December 2026.", sourcePath: "agreement.md", distanceScore: 0.5 },
      ].slice(0, k),
    });
    const started = await call("POST", `/v1/admin/collections/${collection.id}/evaluation/runs`, {
      body: { overrides: { retrievalK: 1 } },
      headers: tenantHeaders,
    });
    await waitFor(async () => {
      const poll = await call("GET", `/v1/admin/collections/${collection.id}/evaluation/runs/${started.body.run.id}`, { headers: tenantHeaders });
      return poll.body.run.status === "done";
    }, "evaluation run finishes", 30_000, 100);
    const poll = await call("GET", `/v1/admin/collections/${collection.id}/evaluation/runs/${started.body.run.id}`, { headers: tenantHeaders });
    const result = poll.body.run.results[0];
    assert.equal(result.firstHitRank, 2, "the ranking measure is depth-honest");
    assert.equal(result.hitWithinThreshold, true, "close enough — not what hides it");
    assert.equal(result.hitVisible, false, "but k=1 truncates it: a live user never sees it");
    assert.equal(poll.body.run.summary.hitVisible, 0);
    assert.equal(poll.body.run.summary.hitAt5, 1, "hit@5 measures the ordering, not the truncation");
  });

  it("the live half of a question is the search /retrieve makes with the same settings", async () => {
    const { registry: reg } = await start();
    const seeded = await seedReadyCollection(reg);
    await reg.updateCollection(tenantA, seeded.id, {
      hybridSearch: true, keywordWeight: 0.7, mmr: true, mmrLambda: 0.3, rerankModel: DEFAULT_BUILTIN_RERANK_MODEL,
      rerankCandidates: 6, rerankMinScore: 0.2, retrievalK: 3, neighbourPassages: true,
    });
    const collection = (await reg.getVisibleCollection(tenantA, seeded.id))!;
    await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, { body: { questions: [QUESTIONS[0]] }, headers: tenantHeaders });
    retrieveAnswer = () => ({ sources: [] });
    await call("POST", `/v1/admin/collections/${collection.id}/evaluation/runs`, { headers: tenantHeaders });
    await Promise.all(runsEnded);

    const embedding = { provider: "builtin" as const, model: DEFAULT_BUILTIN_EMBEDDING_MODEL };
    let asRetrieve: Record<string, unknown> = {};
    await searchCollection(QUESTIONS[0].question, {
      collection, embedding, runtimeConfig: config, context: tenantA,
      retrieve: async (_question, options) => { asRetrieve = options as Record<string, unknown>; return { sources: [] } as never; },
    });
    const [measured, live] = retrieveCalls.map((entry) => entry.options);
    for (const key of ["k", "retrievalDistanceThreshold", "mmr", "rerank", "hybrid", "collectionName"]) {
      assert.deepEqual(live[key], asRetrieve[key], key);
    }
    // Ranked in a pool of the size a live search reranks: a depth of 10 would hide what rerankCandidates does.
    assert.equal(measured.k, 6);
    assert.deepEqual(measured.rerank, asRetrieve.rerank);
  });

  it("a step that cannot run for one question fails the run, never just that question", async () => {
    const { registry: reg } = await start();
    const collection = await seedReadyCollection(reg);
    await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, { body: { questions: QUESTIONS }, headers: tenantHeaders });
    retrieveAnswer = () => (retrieveCalls.length === 1
      ? { sources: [], rerank: { model: "m", applied: false, reason: "failed", candidates: 1 } }
      : { sources: [] }) as never;
    const started = await call("POST", `/v1/admin/collections/${collection.id}/evaluation/runs`, { headers: tenantHeaders });
    await Promise.all(runsEnded);
    const run = await reg.getEvalRun(tenantA, collection.id, started.body.run.id);
    assert.equal(run?.status, "failed");
    assert.match(run?.error ?? "", /reranker did not run/);
  });

  it("the server log gets the cause of a question's internal error", async (t) => {
    const logged = t.mock.method(console, "error", () => {});
    await runWhile(async () => { throw new Error("SQLITE_ERROR: boom"); });
    assert.ok(logged.mock.calls.some((entry) => entry.arguments.some((value) => String(value).includes("SQLITE_ERROR: boom"))));
  });

  it("the run list carries each run's settings", async () => {
    const { registry: reg } = await start();
    const collection = await seedReadyCollection(reg);
    await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, { body: { questions: [QUESTIONS[0]] }, headers: tenantHeaders });
    retrieveAnswer = () => ({ sources: [] });
    const url = `/v1/admin/collections/${collection.id}/evaluation/runs`;
    await call("POST", url, { headers: tenantHeaders });
    await Promise.all(runsEnded);
    assert.equal((await call("GET", url, { headers: tenantHeaders })).body.runs[0].settings?.retrievalK, collection.retrievalK);
  });

  it("a run that ends while it is being cancelled is answered with what it became", async () => {
    const { registry: reg } = await start();
    const collection = await seedReadyCollection(reg);
    await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, { body: { questions: [QUESTIONS[0]] }, headers: tenantHeaders });
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    retrieveAnswer = () => gate.then(() => ({ sources: [] })) as never;
    const url = `/v1/admin/collections/${collection.id}/evaluation/runs`;
    const started = await call("POST", url, { headers: tenantHeaders });
    const cancel = reg.cancelEvalRun.bind(reg);
    reg.cancelEvalRun = async (input) => {
      release();
      await Promise.all(runsEnded);
      return cancel(input);
    };
    const answer = await call("POST", `${url}/${started.body.run.id}/cancel`, { headers: tenantHeaders });
    assert.equal(answer.status, 409);
    assert.match((answer.body as { message: string }).message, /is done, not running/);
  });

  it("warnings count only documents search can return as ambiguous, and a long collection name keeps ids sendable", async () => {
    const made = await makeTestRuntimeConfig();
    const { registry: reg, onCleanup } = await start({ runtimeConfig: made.runtimeConfig });
    onCleanup(made.cleanup);
    const collection = await reg.createCollection(tenantA, builtinCollection("very long name ".repeat(14).trim()));
    await writeCollectionFiles(made.runtimeConfig, collection.id, { "report.md": "x" });
    const fs = await import("node:fs/promises");
    const pathMod = await import("node:path");
    const { collectionFolder } = await import("../src/documents/collectionFiles.js");
    const sub = pathMod.join(collectionFolder(made.runtimeConfig, collection.id), "old");
    await fs.mkdir(sub, { recursive: true });
    await fs.writeFile(pathMod.join(sub, "report.md"), "x");
    await reg.hideDocument({ tenantId: tenantA.tenantId, collectionId: collection.id, fileName: "old/report.md", hiddenBy: "admin" });

    const url = `/v1/admin/collections/${collection.id}/evaluation/questions`;
    const put = await call("PUT", url, { body: { questions: [{ question: "q?", expectFile: "report.md", expectContains: null }] }, headers: tenantHeaders });
    assert.deepEqual(put.body.warnings, []);
    const again = await call("PUT", url, { body: { questions: put.body.questions }, headers: tenantHeaders });
    assert.equal(again.status, 200, "what GET returns can be sent back");
  });

  it("a run stored before the measurement changed reads in today's shape", async () => {
    const { registry: reg } = await start();
    const collection = await seedReadyCollection(reg);
    await reg.createEvalRun({
      id: "old", collectionId: collection.id, tenantId: tenantA.tenantId, status: "done", overrides: null, settings: null,
      questions: [], progressDone: 1, progressTotal: 1,
      summary: { questionCount: 1, answerableCount: 1, hitAt1: 1, hitAt5: 1, mrr: 1, hitWithinThreshold: 1, noAnswerCount: 0, correctlyRejected: null, meanSearchMs: 1 } as never,
      results: [{ id: "q1", question: "Q?", expectFile: "a.md", expectContains: null, firstHitRank: 1, bestDistance: 0.2, hitWithinThreshold: true, correctlyRejected: null, passages: [], searchMs: 1 } as never],
      error: null, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    });
    const { run } = (await call("GET", `/v1/admin/collections/${collection.id}/evaluation/runs/old`, { headers: tenantHeaders })).body;
    assert.equal(run.summary.hitVisible, 1);
    assert.equal(run.summary.errorCount, 0);
    assert.equal(run.results[0].hitVisible, true);
    assert.equal(run.results[0].error, null);
  });

  /** A collection with these questions, each expecting a.md; `searched` sees every search of a started run. */
  async function seedQuestions(reg: SqliteRegistry, names: string[]) {
    const collection = await seedReadyCollection(reg);
    await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
      body: { questions: names.map((question) => ({ question, expectFile: "a.md", expectContains: null })) },
      headers: tenantHeaders,
    });
    return { collection, url: `/v1/admin/collections/${collection.id}/evaluation/runs` };
  }

  for (const reason of ["busy", "timeout"]) {
    it(`a reranker that is ${reason} on one question errors that question, not the run`, async () => {
      const { registry: reg } = await start();
      const { collection, url } = await seedQuestions(reg, ["slow?", "fine?"]);
      retrieveAnswer = (question) => (question === "slow?"
        ? { sources: [], rerank: { model: "m", applied: false, reason, candidates: 1 } }
        : { sources: [] }) as never;
      const started = await call("POST", url, { headers: tenantHeaders });
      await Promise.all(runsEnded);
      const run = await reg.getEvalRun(tenantA, collection.id, started.body.run.id);
      assert.equal(run?.status, "done");
      assert.equal(run?.summary?.errorCount, 1);
      assert.match(run?.results?.[0]?.error ?? "", new RegExp(reason));
    });
  }

  it("a success resets the count of failures in a row", async () => {
    const { registry: reg } = await start();
    const { collection, url } = await seedQuestions(reg, ["bad1", "bad2", "good1", "bad3", "bad4", "good2"]);
    retrieveAnswer = (question) => {
      if (question.startsWith("bad")) throw new VectorStoreUnreachableError("down");
      return { sources: [] };
    };
    const started = await call("POST", url, { headers: tenantHeaders });
    await Promise.all(runsEnded);
    const run = await reg.getEvalRun(tenantA, collection.id, started.body.run.id);
    assert.equal(run?.status, "done");
    assert.equal(run?.summary?.errorCount, 4);
  });

  it("a run cancelled while it waits its turn searches nothing, and the cancel is audited", async () => {
    const held: Array<() => Promise<void>> = [];
    const { registry: reg } = await start({ held });
    const { collection, url } = await seedQuestions(reg, ["q?"]);
    const started = await call("POST", url, { headers: tenantHeaders });
    const runId = started.body.run.id;
    assert.equal((await call("POST", `${url}/${runId}/cancel`, { headers: tenantHeaders })).status, 200);
    for (const work of held) await work();
    assert.equal(retrieveCalls.length, 0);
    assert.equal((await reg.getEvalRun(tenantA, collection.id, runId))?.status, "cancelled");
    await waitFor(async () => (await reg.listAuditLog!(tenantA, {})).auditLog.some((entry) => entry.operation === "evaluation_run_cancel"
      && entry.collectionId === collection.id && entry.status === "succeeded"), "the cancel's audit row", 5_000, 20);
  });

  it("warnings read a folder collection, take a source's whole path, and give none for a folder that is gone", async (t) => {
    const made = await makeTestRuntimeConfig();
    const fs = await import("node:fs/promises");
    const pathMod = await import("node:path");
    const root = pathMod.join(made.runtimeConfig.projectRoot, "shared");
    await fs.mkdir(pathMod.join(root, "hr"), { recursive: true });
    await fs.writeFile(pathMod.join(root, "hr", "leave.md"), "x");
    const runtimeConfig = { ...made.runtimeConfig, sourceFoldersDir: root };
    const { registry: reg, onCleanup } = await start({ runtimeConfig });
    onCleanup(made.cleanup);
    const logged = t.mock.method(console, "warn", () => {});
    const put = async (sourceFolder: string | null, names: string[]) => {
      const collection = await reg.createCollection(tenantA, { ...builtinCollection(sourceFolder ?? "uploads"), sourceFolder });
      if (!sourceFolder) await writeCollectionFiles(runtimeConfig, collection.id, { "a.md": "x" });
      const answer = await call("PUT", `/v1/admin/collections/${collection.id}/evaluation/questions`, {
        body: { questions: names.map((expectFile) => ({ question: "q?", expectFile: expectFile.replace("ID", collection.id), expectContains: null })) },
        headers: tenantHeaders,
      });
      assert.equal(answer.status, 200);
      return (answer.body.warnings as Array<{ questionIndex: number }>).map((warning) => warning.questionIndex);
    };
    assert.deepEqual(await put("hr", ["leave.md", "hr/leave.md", "none.md"]), [2]);
    const uploads = pathMod.relative(runtimeConfig.projectRoot, runtimeConfig.uploadsDir).split(pathMod.sep).join("/");
    assert.deepEqual(await put(null, [`${uploads}/ID/a.md`]), [], "the path /retrieve shows");
    assert.equal(logged.mock.callCount(), 0);
    assert.deepEqual(await put("gone", ["none.md"]), []);
    assert.equal(logged.mock.callCount(), 1);
  });

  it("a registry from before runs recorded their settings opens and records them", async () => {
    const made = await makeTestRuntimeConfig();
    const dbPath = made.runtimeConfig.registryPath;
    try {
      createSqliteCollectionRegistry({ dbPath }).close?.();
      const old = new Database(dbPath);
      old.exec("ALTER TABLE collection_eval_runs DROP COLUMN settings_json");
      old.close();
      const reopened = createSqliteCollectionRegistry({ dbPath });
      const collection = await reopened.createCollection(tenantA, builtinCollection("Docs"));
      await reopened.createEvalRun({
        id: "r", collectionId: collection.id, tenantId: tenantA.tenantId, status: "done", overrides: null, settings: { retrievalK: 3 } as never,
        questions: [], progressDone: 0, progressTotal: 0, summary: null, results: null, error: null,
        startedAt: new Date().toISOString(), finishedAt: null,
      });
      assert.equal((await reopened.listEvalRuns(tenantA, collection.id))[0]?.settings?.retrievalK, 3);
      reopened.close?.();
    } finally {
      await made.cleanup();
    }
  });

  it("roles and action tokens: a viewer reads but never writes; an operator writes with a token", async () => {
    const { registry: reg } = await start({ adminAuth: true });
    const collection = await seedReadyCollection(reg);
    const questions = `/v1/admin/collections/${collection.id}/evaluation/questions`;
    const runs = `/v1/admin/collections/${collection.id}/evaluation/runs`;
    retrieveAnswer = () => ({ sources: [] });

    const viewer = await loginAs(baseUrl, "viewer");
    assert.equal((await call("GET", questions, { headers: { cookie: viewer } })).status, 200);
    assert.equal((await call("GET", runs, { headers: { cookie: viewer } })).status, 200);
    for (const [method, path] of [["PUT", questions], ["POST", runs], ["DELETE", `${runs}/r1`]]) {
      const refused = await call(method, path, { headers: { cookie: viewer }, ...(method === "DELETE" ? {} : { body: {} }) });
      assert.equal(refused.status, 403, `viewer ${method}`);
    }

    const operator = await loginAs(baseUrl, "operator");
    assert.equal((await call("PUT", questions, { headers: { cookie: operator }, body: { questions: QUESTIONS } })).status, 403, "no action token");
    assert.equal((await mutate(baseUrl, operator, "PUT", questions, { questions: QUESTIONS })).status, 200);
    assert.equal((await mutate(baseUrl, operator, "POST", runs, {})).status, 201);
    await Promise.all(runsEnded);
  });
});
