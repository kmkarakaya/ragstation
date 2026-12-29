import assert from "node:assert/strict";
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
import { VectorStoreUnreachableError } from "../src/vectorStores/types.js";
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
      overrides: { retrievalK: 8 },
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
      hitWithinThreshold: 1, noAnswerCount: 0, correctlyRejected: null, meanSearchMs: 12,
    };
    const results = [{
      id: "q1", question: "Q?", expectFile: "a.md", expectContains: null,
      firstHitRank: 1, bestDistance: 0.2, hitWithinThreshold: true, correctlyRejected: null,
      passages: [{ sourcePath: "a.md", distance: 0.2, hit: true }], searchMs: 12,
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
        id: `run-${i}`, collectionId: collection.id, tenantId: tenantA.tenantId, status: "done", overrides: null,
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
  let retrieveAnswer: (question: string) => { sources: Array<{ content: string; sourcePath: string; distanceScore: number }> };

  afterEach(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    registry?.close?.();
    registry = undefined;
    retrieveCalls = [];
  });

  /** The runs started since the last start(), so a test can wait for them to end. */
  let runsEnded: Promise<void>[] = [];

  async function start(options: { adminAuth?: boolean } = {}) {
    runsEnded = [];
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    if (options.adminAuth) await seedAdminUsers(registry, USERS);
    const runtimeConfig: ResolvedConfig = { ...config, chat: { ...config.chat } };
    const adminAuth = options.adminAuth ? createAdminAuthService({ users: registry }) : openTestAdminAuth();
    // Runs execute in line: the test awaits them by polling the run row.
    const enqueue = (work: () => Promise<void>) => {
      runsEnded.push(work().catch(() => {}));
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
          return retrieveAnswer(question) as never;
        },
      },
      healthChecks: {
        checkChromaHealth: async () => ({ ok: true, latencyMs: 0, details: { reachable: true, collectionReadable: true } }),
      },
    });
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return { registry };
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
    retrieveAnswer = (question) => {
      if (question.includes("agreement")) {
        return {
          sources: [
            { content: "noise", sourcePath: "other.md", distanceScore: 0.4 },
            { content: "The agreement ends on 31 December 2026.", sourcePath: "agreement.md", distanceScore: 0.5 },
          ],
        };
      }
      return { sources: [{ content: "unrelated", sourcePath: "other.md", distanceScore: 1.5 }] };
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
    assert.equal(retrieveCalls.length, 1, "the second question is not searched");
  });

  it("a run stops when it is interrupted (shutdown), and stays interrupted", async () => {
    const { reg, collection, runId } = await runWhile((reg) => reg.interruptRunningEvalRuns());
    assert.equal(retrieveCalls.length, 1);
    assert.equal((await reg.getEvalRun(tenantA, collection.id, runId))?.status, "interrupted");
    // Also when the search in flight ends the run: it cannot turn an interrupted run into a finished one.
    await reg.finishEvalRun({ id: runId, status: "failed", error: "model closed" });
    assert.equal((await reg.getEvalRun(tenantA, collection.id, runId))?.status, "interrupted");
  });

  it("a run fails when the collection's index is swapped while it goes", async () => {
    const { reg, collection, runId } = await runWhile((reg, collection) =>
      reg.updateCollection(tenantA, collection.id, { activePhysicalCollection: "phys_docs_v2" }));
    assert.equal(retrieveCalls.length, 1);
    const run = await reg.getEvalRun(tenantA, collection.id, runId);
    assert.equal(run?.status, "failed");
    assert.match(run?.error ?? "", /re-indexed/);
  });

  it("an internal error's text never reaches the client", async () => {
    const { reg, collection, runId } = await runWhile(async () => {
      throw new Error("SQLITE_ERROR at C:/srv/data/registry.sqlite");
    });
    const run = await reg.getEvalRun(tenantA, collection.id, runId);
    assert.equal(run?.status, "failed");
    assert.doesNotMatch(run?.error ?? "", /SQLITE|registry/);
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

  it("a run says when the vector store cannot be reached", async () => {
    const { reg, collection, runId } = await runWhile(async () => {
      throw new VectorStoreUnreachableError("connect ECONNREFUSED 10.0.0.5:8000");
    });
    const run = await reg.getEvalRun(tenantA, collection.id, runId);
    assert.match(run?.error ?? "", /vector store cannot be reached/);
    assert.doesNotMatch(run?.error ?? "", /10\.0\.0\.5/);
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
    assert.equal(retrieveCalls.length, 1);
    const options = retrieveCalls[0].options as {
      k?: number; mmr?: { lambda?: number }; rerank?: unknown; collectionName?: string;
    };
    assert.equal(options.k, 9, "the override k reaches retrieveSources");
    assert.equal(options.mmr?.lambda, 0.8);
    assert.equal(options.rerank, undefined, "rerankModel null in overrides = no rerank object even when the collection had none");
    assert.equal(options.collectionName, "phys_docs", "searches the active physical collection");

    // Invalid overrides are a 400 before anything starts.
    const bad = await call("POST", `/v1/admin/collections/${collection.id}/evaluation/runs`, {
      body: { overrides: { retrievalK: 99 } },
      // (no such run is started: the answer is the 400 alone)
      headers: tenantHeaders,
    });
    assert.equal(bad.status, 400);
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
