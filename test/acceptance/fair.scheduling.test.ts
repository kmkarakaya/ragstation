import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { createApp } from "../../src/app.js";
import { openTestAdminAuth } from "../helpers/testAdminAuth.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../../src/collections/sqliteRegistry.js";
import type { CollectionRegistry, IndexJob } from "../../src/collections/types.js";
import { config as loadedConfig, type ResolvedConfig } from "../../src/config.js";
import { clearEmbeddingInstances, getEmbeddings } from "../../src/embeddings/index.js";
import { createIndexJobRunner, type IndexJobRunner } from "../../src/indexing/jobRunner.js";
import type { buildPhysicalCollection } from "../../src/indexing/buildPhysicalCollection.js";

// The job queue and the scheduler as API clients see them: the real registry, job runner and routes; only the
// physical build is replaced (it waits until the test lets it finish).
const runtimeConfig: ResolvedConfig = {
  ...loadedConfig,
  rateLimitEnabled: false,
  maxConcurrentIndexJobs: 1,
};
const context = { tenantId: "default", userId: "u", requestId: "r" };

let registry: CollectionRegistry;
let runner: IndexJobRunner;
let server: Server;
let baseUrl: string;
const finishers = new Map<string, () => void>();
const started: string[] = [];

const build = (async (input: Parameters<typeof buildPhysicalCollection>[0]) => {
  started.push(input.jobId!);
  await new Promise<void>((resolve, reject) => {
    finishers.set(input.jobId!, resolve);
    input.signal?.addEventListener("abort", () => reject(new Error("Build aborted")), { once: true });
  });
  return { indexedFileCount: 1, parsedSourceDocumentCount: 1, chunkCount: 1 };
}) as unknown as typeof buildPhysicalCollection;

async function createCollection(name: string) {
  return registry.createCollection(context, {
    displayName: name,
    embeddingModel: "onnx-community/embeddinggemma-2-ONNX",
    distanceMetric: "l2",
    chunkSize: 500,
    chunkOverlap: 50,
    retrievalK: 5,
    retrievalDistanceThreshold: 1,
  });
}

async function waitFor(check: () => boolean, label: string) {
  for (let i = 0; i < 300; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for: ${label}`);
}

before(async () => {
  registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
  // Saved as an admin would in the panel (Settings > Load), so GET /v1/admin/settings shows what the runner uses.
  await (registry as SqliteRegistry).saveServerSettings([{ key: "maxConcurrentIndexJobs", value: 1 }], "test");
  runner = createIndexJobRunner({ registry, runtimeConfig, log: () => {}, jobDeps: { buildPhysicalCollection: build } });
  const app = createApp({ runtimeConfig, registry, jobRunner: runner, logEvent: () => {}, adminAuth: openTestAdminAuth() });
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  for (const finish of finishers.values()) finish();
  await runner.drain();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  registry.close?.();
});

describe("index job queue through the API", () => {
  it("a job waiting for a slot has a queuePosition, a live message, and shows in /runtime and in COLLECTION_INDEXING", async () => {
    const first = await createCollection("First");
    const second = await createCollection("Second");
    const third = await createCollection("Third");
    const jobs: IndexJob[] = [];
    for (const collection of [first, second, third]) jobs.push(await registry.beginIndexJob(context, collection.id));
    jobs.forEach((job) => runner.start(job.id));
    await waitFor(() => started.length === 1, "first job started");

    const waiting = await (await fetch(`${baseUrl}/v1/admin/jobs/${jobs[2].id}`)).json() as any;
    assert.equal(waiting.job.status, "queued");
    assert.equal(waiting.job.queuePosition, 2);
    assert.equal(waiting.job.progress.message, "Waiting for 2 other index jobs (1 run at a time).");

    const running = await (await fetch(`${baseUrl}/v1/admin/jobs/${jobs[0].id}`)).json() as any;
    assert.equal(running.job.queuePosition, null);

    const list = await (await fetch(`${baseUrl}/v1/admin/jobs`)).json() as any;
    const listed = list.jobs.find((item: any) => item.job.id === jobs[1].id);
    assert.equal(listed.job.queuePosition, 1);
    assert.equal(listed.job.progress.message, "Waiting for 1 other index job (1 run at a time).");

    const runtime = await (await fetch(`${baseUrl}/v1/admin/runtime`)).json() as any;
    assert.deepEqual(runtime.indexJobs, { running: 1, queued: 2, maxConcurrent: 1 });

    // The setting as the admin panel shows it (Settings > Load).
    const settings = await (await fetch(`${baseUrl}/v1/admin/settings`)).json() as any;
    const jobsAtOnce = settings.groups.flatMap((group: any) => group.settings).find((entry: any) => entry.key === "maxConcurrentIndexJobs");
    assert.equal(jobsAtOnce.value, 1);

    // A search on a collection whose first index job still waits says so.
    const search = await fetch(`${baseUrl}/v1/rag/collections/${third.id}/retrieve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "anything" }),
    });
    assert.equal(search.status, 503);
    const body = await search.json() as any;
    assert.equal(body.code, "COLLECTION_INDEXING");
    assert.equal(body.details.jobStatus, "queued");
    assert.equal(body.details.queuePosition, 2);

    // Cancelling a waiting job takes it out of the queue; the others move up.
    await runner.abort(jobs[1].id);
    const moved = await (await fetch(`${baseUrl}/v1/admin/jobs/${jobs[2].id}`)).json() as any;
    assert.equal(moved.job.queuePosition, 1);

    finishers.get(jobs[0].id)!();
    await waitFor(() => started.length === 2, "third job started");
    assert.equal(started[1], jobs[2].id, "the cancelled job never started");
    const nowRunning = await (await fetch(`${baseUrl}/v1/admin/jobs/${jobs[2].id}`)).json() as any;
    assert.equal(nowRunning.job.status, "running");
    assert.equal(nowRunning.job.queuePosition, null);
    finishers.get(jobs[2].id)!();
    await runner.drain();
  });
});

describe("external embedding service through the scheduler", () => {
  let fake: Server;
  let fakeUrl: string;
  const requests: Array<{ input: string[]; aborted: boolean }> = [];
  let release: (() => void) | null = null;

  before(async () => {
    fake = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        const body = JSON.parse(raw) as { input: string[] };
        const record = { input: body.input, aborted: false };
        requests.push(record);
        req.on("close", () => { if (!res.writableEnded) record.aborted = true; });
        const answer = () => {
          if (res.destroyed) return;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ data: body.input.map((text, index) => ({ index, embedding: [text.length, 1] })) }));
        };
        if (body.input[0] === "slow") release = answer;
        else answer();
      });
    });
    await new Promise<void>((resolve) => fake.listen(0, () => resolve()));
    fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`;
  });

  after(async () => {
    clearEmbeddingInstances();
    fake.closeAllConnections?.();
    await new Promise<void>((resolve) => fake.close(() => resolve()));
  });

  it("merges waiting searches into one request and never sends a search whose client gave up", async () => {
    const embeddings = getEmbeddings(runtimeConfig, {
      provider: "openai-compatible",
      model: "fake-model",
      serviceId: "embed-fake",
      connection: { serviceId: "embed-fake", baseUrl: fakeUrl, apiKey: "k", version: "v1" },
    }) as any;
    // The first search holds the query lane until the test answers it.
    const slow = embeddings.embedQuery("slow");
    await waitFor(() => requests.length === 1, "first request");
    const gaveUp = new AbortController();
    const abandoned = embeddings.embedQuery("abandoned", { signal: gaveUp.signal });
    const a = embeddings.embedQuery("aa");
    const b = embeddings.embedQuery("bbb");
    gaveUp.abort();
    await assert.rejects(abandoned, { name: "AbortError" });
    release!();
    assert.deepEqual(await slow, [4, 1]);
    assert.deepEqual(await a, [2, 1]);
    assert.deepEqual(await b, [3, 1]);
    assert.equal(requests.length, 2, "the two waiting searches went in one request");
    assert.deepEqual(requests[1].input, ["aa", "bbb"]);
    assert.ok(!requests.some((request) => request.input.includes("abandoned")), "the abandoned search was never sent");
  });

  it("cancels the request to the service when its only search gives up", async () => {
    clearEmbeddingInstances();
    const embeddings = getEmbeddings(runtimeConfig, {
      provider: "openai-compatible",
      model: "fake-model",
      serviceId: "embed-fake",
      connection: { serviceId: "embed-fake", baseUrl: fakeUrl, apiKey: "k", version: "v1" },
    }) as any;
    const gaveUp = new AbortController();
    const before = requests.length;
    const search = embeddings.embedQuery("slow", { signal: gaveUp.signal });
    await waitFor(() => requests.length === before + 1, "request sent");
    gaveUp.abort();
    await assert.rejects(search, { name: "AbortError" });
    await waitFor(() => requests[before].aborted, "the HTTP request was cancelled");
  });
});
