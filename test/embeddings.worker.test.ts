import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { config } from "../src/config.js";
import {
  BuiltinEmbeddings,
  BuiltinModelLoadError,
  builtinModelRuntimeStates,
  clearLoadedBuiltinModels,
  closeBuiltinModels,
  type BuiltinModelLoader,
} from "../src/embeddings/builtin.js";
import { createWorkerModelLoader } from "../src/embeddings/builtinWorkerHost.js";
import { waitFor } from "./helpers/waitFor.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL, getBuiltinEmbeddingModelSpec } from "../src/embeddings/models.js";

const MODEL = DEFAULT_BUILTIN_EMBEDDING_MODEL;
const FAKE_WORKER = new URL("./fixtures/fakeEmbeddingWorker.ts", import.meta.url);
const spec = getBuiltinEmbeddingModelSpec(MODEL)!;

function fakeLoader(workerData: Record<string, unknown>): BuiltinModelLoader {
  return createWorkerModelLoader({ workerUrl: FAKE_WORKER, workerData });
}

let cacheDirCounter = 0;
/** A cache dir per test, so each test gets its own model (and worker). */
function freshCacheDir(): string {
  cacheDirCounter += 1;
  return `worker-test-${cacheDirCounter}`;
}

afterEach(async () => {
  await closeBuiltinModels();
  clearLoadedBuiltinModels();
});

describe("built-in embeddings in a worker thread", () => {
  it("keeps the main thread free while a batch is being embedded", async () => {
    const embeddings = new BuiltinEmbeddings({ model: MODEL, cacheDir: freshCacheDir(), loader: fakeLoader({ busyMs: 300 }), batchSize: 2 });
    await embeddings.embedQuery("warm up"); // the worker is loaded
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 20);
    try {
      const vectors = await embeddings.embedDocuments(["a", "b", "c", "d"]); // two batches, ~600 ms of blocking
      assert.equal(vectors.length, 4);
    } finally {
      clearInterval(timer);
    }
    // With the batches on the main thread there would be almost no ticks; in a worker there are many.
    assert.ok(ticks >= 10, `expected the main thread to keep running, got ${ticks} ticks`);
  });

  it("forwards the worker's download progress while it loads, and no more once it is loaded", async () => {
    const seen: Array<{ file: string; loaded: number; total: number }> = [];
    const steps = [{ file: "model.onnx", loaded: 10, total: 100 }, { file: "model.onnx", loaded: 100, total: 100 }, { file: "tokenizer.json", loaded: 5, total: 5 }];
    const model = await fakeLoader({ progress: steps })(spec, freshCacheDir(), { onProgress: (progress) => seen.push(progress) });
    try {
      assert.deepEqual(seen, steps);
      await model.embed(["x"]);
      assert.equal(seen.length, 3);
    } finally {
      await model.close?.();
    }
  });

  it("hands the model spec (pooling, prefixes, dimensions) to the worker", async () => {
    const added = { ...spec, id: "acme/added-model", pooling: "last_token" as const, dimensions: 5, queryPrefix: "Q: ", documentPrefix: "Doc: " };
    const model = await fakeLoader({ echoSpec: true })(added, freshCacheDir());
    try {
      assert.deepEqual(await model.embed(["anything"]), [[5, 3, 5, 3]]);
    } finally {
      await model.close?.();
    }
  });

  it("returns the worker's vectors normalized, in order", async () => {
    const embeddings = new BuiltinEmbeddings({ model: MODEL, cacheDir: freshCacheDir(), loader: fakeLoader({}), batchSize: 2 });
    const vectors = await embeddings.embedDocuments(["x", "yy", "zzz"]);
    const prefix = spec.documentPrefix.length;
    const expected = [1, 2, 3].map((length) => {
      const raw = [prefix + length, 1];
      const norm = Math.hypot(...raw);
      return raw.map((value) => Math.fround(value) / Math.fround(norm));
    });
    vectors.forEach((vector, index) => {
      assert.ok(Math.abs(vector[0] - expected[index][0]) < 1e-6);
      assert.ok(Math.abs(vector[1] - expected[index][1]) < 1e-6);
    });
  });

  it("embeds a query before document batches that are still queued", async () => {
    const model = await fakeLoader({ busyMs: 150 })(spec, freshCacheDir());
    const order: string[] = [];
    const run = (text: string, priority: "query" | "document") =>
      model.embed([text], { priority }).then(() => { order.push(text); });
    const all = [run("d1", "document"), run("d2", "document"), run("d3", "document")];
    all.push(run("q", "query"));
    await Promise.all(all);
    // d1 was already running; the query goes next, before the queued d2 and d3.
    assert.deepEqual(order, ["d1", "q", "d2", "d3"]);
    await model.close?.();
  });

  it("says when the model starts on a request", async () => {
    const model = await fakeLoader({ busyMs: 150 })(spec, freshCacheDir());
    const events: string[] = [];
    const hooks = (name: string) => ({ onStart: () => { events.push(`${name}:start`); } });
    const document = model.embed(["d1"], { priority: "document", ...hooks("d1") });
    const query = model.embed(["q1"], { priority: "query", ...hooks("q1") });
    await Promise.all([document, query]);
    assert.deepEqual(events, ["d1:start", "q1:start"]);
    await model.close?.();
  });

  it("lists each started model with its state and queue for GET /v1/admin/runtime", async () => {
    const embeddings = new BuiltinEmbeddings({ model: MODEL, cacheDir: freshCacheDir(), loader: fakeLoader({ busyMs: 200 }), batchSize: 1 });
    const waits: string[] = [];
    await embeddings.embedQuery("loads the model", { onWaiting: (reason) => { waits.push(reason); } });
    assert.deepEqual(waits, ["model_loading"]);
    const indexing = embeddings.embedDocuments(["a", "b"]);
    // The worker is a thread and the batch takes its own time to start: wait for the runtime state to report
    // it, instead of sleeping and hoping the machine got that far.
    await waitFor(() => builtinModelRuntimeStates()[0]?.busyWith === "document", "the runtime state to report the indexing batch");
    const [state] = builtinModelRuntimeStates();
    assert.equal(state.model, MODEL);
    assert.equal(state.state, "ready");
    assert.equal(state.busyWith, "document");
    const query = embeddings.embedQuery("search while indexing", { onWaiting: (reason) => { waits.push(reason); } });
    // The query's own hook says when it found the model busy: that is the event to wait for.
    await waitFor(() => waits.includes("indexing"), "the query to report that it waits for the indexing batch");
    assert.deepEqual(waits, ["model_loading", "indexing"]);
    await Promise.all([indexing, query]);
  });

  it("fails the request the worker crashed on and runs the waiting ones on a new worker", async () => {
    const embeddings = new BuiltinEmbeddings({ model: MODEL, cacheDir: freshCacheDir(), loader: fakeLoader({ busyMs: 100, crashOnText: "CRASH" }) });
    await embeddings.embedQuery("before");
    const crashing = embeddings.embedQuery("CRASH");
    const waiting = embeddings.embedQuery("queued behind the crash");
    await assert.rejects(crashing, /stopped unexpectedly \(exit code 3\)\. The next request starts it again\./);
    // A query still waiting in the model's queue was never sent to the crashed worker: it runs on the new one.
    assert.equal((await waiting).length, 2);
    const after = await embeddings.embedQuery("after");
    assert.equal(after.length, 2);
  });

  it("reports a load failure as BuiltinModelLoadError and tries again on the next request", async () => {
    let loads = 0;
    const failing = fakeLoader({ failLoad: "Not enough free disk space to download it." });
    const loader: BuiltinModelLoader = (modelSpec, cacheDir) => { loads += 1; return failing(modelSpec, cacheDir); };
    const embeddings = new BuiltinEmbeddings({ model: MODEL, cacheDir: freshCacheDir(), loader });
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(embeddings.embedQuery("q"), (error: unknown) => {
        assert.ok(error instanceof BuiltinModelLoadError);
        assert.match(error.message, /could not be loaded: Not enough free disk space/);
        return true;
      });
    }
    assert.equal(loads, 2);
  });

  it("an abort signal stops a load that is still running, and an aborted one never starts a worker", async () => {
    const loader = fakeLoader({ neverLoad: true });
    const controller = new AbortController();
    const loading = loader(spec, freshCacheDir(), { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    await assert.rejects(loading, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "AbortError");
      assert.match(error.message, /cancelled/);
      return true;
    });

    const already = new AbortController();
    already.abort();
    await assert.rejects(loader(spec, freshCacheDir(), { signal: already.signal }), /cancelled/);
  });

  it("closeBuiltinModels stops the workers and rejects requests still waiting", async () => {
    const embeddings = new BuiltinEmbeddings({ model: MODEL, cacheDir: freshCacheDir(), loader: fakeLoader({ busyMs: 1000 }) });
    await embeddings.embedQuery("loaded");
    const pending = embeddings.embedQuery("long");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await closeBuiltinModels();
    await assert.rejects(pending, /was stopped/);
  });

  it("an idle worker does not keep the process alive", async () => {
    const model = await fakeLoader({})(spec, freshCacheDir());
    await model.embed(["x"]);
    // Not closed on purpose: if the idle worker were ref'd, this test file would never exit (node --test would hang).
    assert.ok(model);
  });

  it("the HTTP server answers while a long embedding runs", async () => {
    const embeddings = new BuiltinEmbeddings({ model: MODEL, cacheDir: freshCacheDir(), loader: fakeLoader({ busyMs: 800 }), batchSize: 1 });
    await embeddings.embedQuery("loaded");
    const app = createApp({ runtimeConfig: config });
    const server: Server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    try {
      const { port } = server.address() as AddressInfo;
      const embedding = embeddings.embedDocuments(["a", "b", "c"]); // ~2.4 s of blocking in the worker
      await new Promise((resolve) => setTimeout(resolve, 100));
      const started = performance.now();
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      const elapsed = performance.now() - started;
      assert.equal(response.status, 200);
      assert.ok(elapsed < 500, `GET /health took ${Math.round(elapsed)} ms while embedding`);
      await embedding;
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("starts the real worker script (its imports resolve under tsx and in dist)", async () => {
    // An unknown model id makes the real builtinWorker report a load error before it touches transformers.js,
    // so this checks the worker's module graph without a model.
    const loader = createWorkerModelLoader();
    await assert.rejects(loader({ ...spec, id: "not-a-model" }, "unused"), /not-a-model is not a supported built-in embedding model\./);
  });

  it("loads transformers.js only in the worker, never in the server's main thread", async () => {
    const root = path.resolve(process.cwd(), "src");
    const files = (await fs.readdir(root, { recursive: true })).filter((file) => file.endsWith(".ts"));
    const importers: string[] = [];
    for (const file of files) {
      if ((await fs.readFile(path.join(root, file), "utf8")).includes("@huggingface/transformers")) importers.push(file.split(path.sep).join("/"));
    }
    // Both import it lazily inside their loaders, which only their workers (builtinWorker.ts, rerankWorker.ts) call
    // (and the eval script, which runs in process).
    assert.deepEqual(importers.sort(), ["embeddings/builtin.ts", "reranking/builtinReranker.ts"]);
    const builtin = await fs.readFile(path.join(root, "embeddings", "builtin.ts"), "utf8");
    assert.ok(builtin.includes("this.loader = fields.loader ?? loadBuiltinModelInWorker;"));
    const callers: string[] = [];
    for (const file of files) {
      if ((await fs.readFile(path.join(root, file), "utf8")).includes("loadBuiltinModelWithTransformers(")) callers.push(file.split(path.sep).join("/"));
    }
    assert.deepEqual(callers.sort(), ["embeddings/builtinWorker.ts"]);
  });
});
