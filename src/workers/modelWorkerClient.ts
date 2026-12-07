import { Worker } from "node:worker_threads";
import { spawnWorker } from "./spawnWorker.js";
import { errorText } from "../observability/errorText.js";

/**
 * The main-thread side of a worker thread that owns one local model (built-in embedding or rerank model).
 * onnxruntime-node runs inference synchronously on the thread that calls it, so the model lives in a worker and the
 * HTTP server keeps answering. One request runs in the worker at a time; queries go ahead of document batches.
 *
 * Protocol (every model worker):
 *   worker -> main  { type: "progress", file, loaded, total } (while loading, at most ~4 a second) | { type: "loaded" } | { type: "load-error", message }
 *   main -> worker  { type: "run", id, payload }
 *   worker -> main  { type: "result", id, result } | { type: "run-error", id, message }
 */

export type ModelRunPriority = "query" | "document";

/** Download progress of one file of a model that is loading (bytes). */
export type ModelLoadProgress = { file: string; loaded: number; total: number };

/**
 * A transformers.js `progress_callback` that passes the per-file "progress" events with a known size to `onProgress`
 * (shape: { status: "progress", name, file, progress, loaded, total }); undefined when there is nobody to tell.
 */
export function transformersProgressCallback(onProgress?: (progress: ModelLoadProgress) => void):
  ((info: { status: string; file?: string; loaded?: number; total?: number }) => void) | undefined {
  if (!onProgress) return undefined;
  return (info) => {
    if (info.status !== "progress" || !info.file || !(Number(info.total) > 0)) return;
    onProgress({ file: info.file, loaded: Number(info.loaded) || 0, total: Number(info.total) });
  };
}

export type ModelRunOptions = {
  priority?: ModelRunPriority;
  /** Called when the worker starts on this request. */
  onStart?: () => void;
};

export type ModelWorker<Payload, Result> = {
  run(payload: Payload, options?: ModelRunOptions): Promise<Result>;
  /** Called when the worker can no longer be used (it stopped), so the next request loads the model again. */
  onStopped(listener: () => void): void;
  close(): Promise<void>;
};

type WorkerMessage<Result> =
  | ({ type: "progress" } & ModelLoadProgress)
  | { type: "loaded" }
  | { type: "load-error"; message: string }
  | { type: "result"; id: number; result: Result }
  | { type: "run-error"; id: number; message: string };

type QueuedRun<Payload, Result> = {
  id: number;
  payload: Payload;
  priority: ModelRunPriority;
  onStart?: () => void;
  resolve: (result: Result) => void;
  reject: (error: Error) => void;
};

/** Every model worker that is starting or running, so they can all be stopped at shutdown. */
const liveWorkers = new Set<Worker>();
/** Workers stopped on purpose (close, shutdown): their exit is not reported as a crash. */
const closedWorkers = new WeakSet<Worker>();

/** Stops every model worker (server shutdown, tests). Requests still waiting are rejected. */
export async function closeModelWorkers(): Promise<void> {
  const workers = [...liveWorkers];
  liveWorkers.clear();
  workers.forEach((worker) => closedWorkers.add(worker));
  await Promise.allSettled(workers.map((worker) => worker.terminate()));
}

class WorkerClient<Payload, Result> implements ModelWorker<Payload, Result> {
  private readonly queue: Array<QueuedRun<Payload, Result>> = [];
  private running: QueuedRun<Payload, Result> | null = null;
  private nextId = 1;
  private stopped: Error | null = null;
  private readonly stoppedListeners: Array<() => void> = [];

  constructor(private readonly worker: Worker, label: string) {
    worker.on("message", (message: WorkerMessage<Result>) => this.onMessage(message));
    worker.on("error", (error) => this.stop(new Error(`The ${label} worker failed: ${error.message}`)));
    worker.on("exit", (code) => this.stop(new Error(closedWorkers.has(worker)
      ? `The ${label} worker was stopped (the server is shutting down).`
      : `The ${label} worker stopped unexpectedly (exit code ${code}). The next request starts it again.`)));
    this.syncRef();
  }

  run(payload: Payload, options: ModelRunOptions = {}): Promise<Result> {
    if (this.stopped) return Promise.reject(this.stopped);
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextId++, payload, priority: options.priority ?? "document", onStart: options.onStart, resolve, reject });
      this.pump();
    });
  }

  onStopped(listener: () => void): void {
    if (this.stopped) listener();
    else this.stoppedListeners.push(listener);
  }

  async close(): Promise<void> {
    closedWorkers.add(this.worker);
    liveWorkers.delete(this.worker);
    await this.worker.terminate();
  }

  private pump(): void {
    if (this.running || this.stopped || this.queue.length === 0) {
      this.syncRef();
      return;
    }
    const queryIndex = this.queue.findIndex((item) => item.priority === "query");
    const [next] = this.queue.splice(queryIndex >= 0 ? queryIndex : 0, 1);
    this.running = next;
    this.syncRef();
    this.worker.postMessage({ type: "run", id: next.id, payload: next.payload });
    try {
      next.onStart?.();
    } catch {
      // A progress callback must never break the queue.
    }
  }

  private onMessage(message: WorkerMessage<Result>): void {
    const running = this.running;
    if (!running || !("id" in message) || message.id !== running.id) return;
    this.running = null;
    if (message.type === "result") running.resolve(message.result);
    else if (message.type === "run-error") running.reject(new Error(message.message));
    this.pump();
  }

  /** Keeps the process alive only while there is work, so a CLI or test run can exit once it is done. */
  private syncRef(): void {
    if (this.running || this.queue.length > 0) this.worker.ref();
    else this.worker.unref();
  }

  private stop(error: Error): void {
    if (this.stopped) return;
    this.stopped = error;
    liveWorkers.delete(this.worker);
    const waiting = [...(this.running ? [this.running] : []), ...this.queue.splice(0)];
    this.running = null;
    waiting.forEach((item) => item.reject(error));
    this.stoppedListeners.splice(0).forEach((listener) => listener());
  }
}

/** Starts a model worker and resolves once it reports the model loaded. `label` names it in errors. */
export function startModelWorker<Payload, Result>(
  url: URL,
  workerData: Record<string, unknown>,
  label: string,
  options: { signal?: AbortSignal; /** Download progress while the model loads (before it is loaded). */ onProgress?: (progress: ModelLoadProgress) => void } = {},
): Promise<ModelWorker<Payload, Result>> {
  const { signal, onProgress } = options;
  const cancelled = () => Object.assign(new Error(`Loading the ${label} model was cancelled.`), { name: "AbortError" });
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelled());
      return;
    }
    const worker = spawnWorker(url, workerData);
    liveWorkers.add(worker);
    let settled = false;
    const onAbort = () => fail(cancelled());
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      liveWorkers.delete(worker);
      void worker.terminate();
      reject(error);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.once("error", (error) => fail(error));
    worker.once("exit", (code) => fail(new Error(`The ${label} worker exited while loading the model (exit code ${code}).`)));
    worker.on("message", function onLoad(message: WorkerMessage<Result>) {
      if (message.type === "progress") {
        if (settled) return;
        try {
          onProgress?.({ file: message.file, loaded: message.loaded, total: message.total });
        } catch {
          // A progress callback must never break the load.
        }
      } else if (message.type === "load-error") {
        worker.off("message", onLoad);
        fail(new Error(message.message));
      } else if (message.type === "loaded") {
        worker.off("message", onLoad);
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        worker.removeAllListeners("error");
        worker.removeAllListeners("exit");
        resolve(new WorkerClient<Payload, Result>(worker, label));
      }
    });
  });
}

/**
 * The worker side: answers "run" messages with `handle` (one at a time, in arrival order), after `load` succeeded.
 * `transfer` lists buffers to move instead of copy (vectors).
 */
export function serveModelWorker<Payload, Result>(
  port: import("node:worker_threads").MessagePort,
  load: (reportProgress: (progress: ModelLoadProgress) => void) => Promise<(payload: Payload) => Promise<Result>>,
  transfer: (result: Result) => ArrayBuffer[] = () => [],
): void {
  /** At most about four a second; a file's last report (loaded = total) is always sent. */
  let lastReport = 0;
  const reportProgress = (progress: ModelLoadProgress) => {
    const at = Date.now();
    if (at - lastReport < 250 && progress.loaded < progress.total) return;
    lastReport = at;
    port.postMessage({ type: "progress", file: progress.file, loaded: progress.loaded, total: progress.total });
  };
  void (async () => {
    let handle: (payload: Payload) => Promise<Result>;
    try {
      handle = await load(reportProgress);
    } catch (error) {
      // With the cause: only the message crosses the thread, and a failed download is "fetch failed" without it.
      port.postMessage({ type: "load-error", message: errorText(error) });
      return;
    }
    port.on("message", async (message: { type: string; id: number; payload: Payload }) => {
      if (message.type !== "run") return;
      try {
        const result = await handle(message.payload);
        port.postMessage({ type: "result", id: message.id, result }, transfer(result));
      } catch (error) {
        port.postMessage({ type: "run-error", id: message.id, message: error instanceof Error ? error.message : String(error) });
      }
    });
    port.postMessage({ type: "loaded" });
  })();
}
