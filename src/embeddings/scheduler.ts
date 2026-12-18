/**
 * One scheduler per embedding target (a built-in model, or an external service + model). Every query and
 * document embedding for that target goes through it, so the order is decided in one place:
 *
 * - Queries go first. Queries that wait together are sent as ONE call (up to MAX_MERGED_QUERIES texts): ten
 *   searches that arrive while the model is busy cost one more model round, not ten.
 * - Document batches (indexing) are taken from the jobs in turn (round-robin by job), not in arrival order, so a
 *   small job is never stuck behind every batch of a big one.
 * - Starvation guard: when document batches wait, queries may keep the target busy for at most
 *   DOCUMENT_STARVATION_MS (counted from when the last document batch finished, or the first one arrived); then
 *   the next document batch goes first. Only where queries and documents share one slot (the built-in model).
 * - A request whose caller gave up (abort signal) leaves the queue at once and is never sent. In a merged query
 *   call the others still get their vectors; the call itself is aborted only when every caller in it gave up.
 *
 * - Queue timeout: a query may carry a wait budget (queueTimeoutMs (Settings > Load)); if it is still queued when the budget
 *   runs out, it leaves the queue with a QueueTimeoutError.
 *
 * A call already sent cannot be taken back, so a query waits for the call that is running (one document batch on
 * the built-in model, or a merged query call) plus the merged query calls ahead of it.
 *
 * `exclusive` targets (the built-in model: one worker thread) run one call at a time of any kind. Other targets
 * (external services) have a query lane (one merged call in flight) and a document lane. The document lane takes its
 * calls from the service's CallSlots, shared by every model of that service, so the service gets at most its
 * maxParallelRequests indexing calls at once whatever models the collections use.
 */

import { QueueTimeoutError } from "../http/semaphore.js";

export type EmbedKind = "query" | "document";

/** What a queued query waits for. */
export type SchedulerWaitReason = "indexing" | "other_requests";

/** Sends one call to the model or service. `signal` aborts it (external services; a worker batch cannot stop). */
export type EmbeddingBackend = (texts: string[], kind: EmbedKind, signal: AbortSignal) => Promise<number[][]>;

/** Most query texts sent in one merged call. */
export const MAX_MERGED_QUERIES = 16;
/** While document batches wait, queries may keep an exclusive target busy for at most this long in a row. */
export const DOCUMENT_STARVATION_MS = 1000;

/**
 * Calls a service accepts at once, shared by all schedulers of that service (one per model). A freed or added slot
 * wakes the schedulers in turn, starting after the one served last, so no model of the service starves the others.
 */
export class CallSlots {
  private inFlight = 0;
  private readonly listeners: Array<() => void> = [];
  private next = 0;

  constructor(private max: number) {
    this.max = Math.max(1, max);
  }

  get limit(): number {
    return this.max;
  }

  get used(): number {
    return this.inFlight;
  }

  /** The service's maxParallelRequests changed: a higher value starts waiting calls at once. */
  setLimit(value: number): void {
    this.max = Math.max(1, value);
    this.notify();
  }

  tryAcquire(): boolean {
    if (this.inFlight >= this.max) return false;
    this.inFlight += 1;
    return true;
  }

  release(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.notify();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index !== -1) this.listeners.splice(index, 1);
    };
  }

  private notify(): void {
    const count = this.listeners.length;
    if (count === 0) return;
    const start = this.next % count;
    this.next = start + 1;
    for (let offset = 0; offset < count && this.inFlight < this.max; offset += 1) {
      this.listeners[(start + offset) % count]?.();
    }
  }
}

export type EmbeddingSchedulerOptions = {
  exclusive: boolean;
  /**
   * Document calls in flight at once (non-exclusive targets only), when the scheduler has no shared `documentSlots`.
   */
  maxDocumentCalls?: number;
  /** The service's shared document slots (non-exclusive targets): every model of the service draws from them. */
  documentSlots?: CallSlots;
  maxMergedQueries?: number;
  documentStarvationMs?: number;
  now?: () => number;
};

export type QueryRequestOptions = {
  signal?: AbortSignal;
  /** Called once, if the query has to wait, with what it waits for. */
  onWaiting?: (reason: SchedulerWaitReason) => void;
  /** Called when the call carrying this query is sent. */
  onStart?: () => void;
  /**
   * Wait budget: if the query is still queued at `startedAt + timeoutMs`, it leaves the queue and is rejected with a
   * QueueTimeoutError (waitedMs counted from `startedAt`).
   */
  queueTimeout?: { startedAt: number; timeoutMs: number };
  getCached?: () => number[] | undefined;
  onResolved?: (vector: number[]) => void;
};

export type DocumentRequestOptions = {
  /** Batches of the same job share one turn in the round-robin; batches without a job share the "" turn. */
  jobId?: string;
  signal?: AbortSignal;
};

export type EmbeddingSchedulerStatus = {
  /** What is being embedded now (a query call goes first when both lanes are busy). */
  busyWith: EmbedKind | null;
  queued: { query: number; document: number };
  inFlight: { query: number; document: number };
  /** Jobs with document batches waiting. */
  waitingJobs: number;
};

/** What every queued request has, whatever it resolves to. */
type Settleable = {
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  settled: boolean;
  /** Queue timeout of a waiting query. */
  queueTimer?: ReturnType<typeof setTimeout>;
};

type Pending<T> = Settleable & {
  resolve: (value: T) => void;
};

type QueryItem = Pending<number[]> & {
  text: string;
  onStart?: () => void;
  getCached?: () => number[] | undefined;
  onResolved?: (vector: number[]) => void;
};

type DocumentItem = Pending<number[][]> & {
  texts: string[];
  jobKey: string;
};

export function abortError(message = "The request was aborted."): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export class EmbeddingScheduler {
  private readonly queries: QueryItem[] = [];
  /** Waiting document batches per job; the map's order is the round-robin order. */
  private readonly documents = new Map<string, DocumentItem[]>();
  private queryCallsInFlight = 0;
  private documentCallsInFlight = 0;
  /** Set while document batches wait: since when they have been passed over (starvation guard). */
  private documentsWaitingSince: number | null = null;
  private readonly exclusive: boolean;
  private maxDocuments: number;
  private readonly slots: CallSlots | null;
  private readonly maxMerged: number;
  private readonly starvationMs: number;
  private readonly now: () => number;

  constructor(private backend: EmbeddingBackend, options: EmbeddingSchedulerOptions) {
    this.exclusive = options.exclusive;
    this.maxDocuments = options.exclusive ? 1 : Math.max(1, options.maxDocumentCalls ?? 1);
    this.slots = options.exclusive ? null : options.documentSlots ?? null;
    this.slots?.subscribe(() => this.pump());
    this.maxMerged = Math.max(1, options.maxMergedQueries ?? MAX_MERGED_QUERIES);
    this.starvationMs = options.documentStarvationMs ?? DOCUMENT_STARVATION_MS;
    this.now = options.now ?? Date.now;
  }

  /**
   * Replaces how calls are sent (an external service's URL or key changed): the queue, its order and its limits stay;
   * calls already sent finish on the old connection.
   */
  setBackend(backend: EmbeddingBackend): void {
    this.backend = backend;
  }

  /**
   * Changes how many document calls may be in flight (the service's maxParallelRequests was edited). A lower value
   * lets the calls already sent finish; an exclusive target always stays at 1.
   */
  setMaxDocumentCalls(value: number): void {
    if (this.exclusive) return;
    if (this.slots) {
      this.slots.setLimit(value);
      return;
    }
    this.maxDocuments = Math.max(1, value);
    this.pump();
  }

  /** Document calls allowed in flight at once (for a service: shared by all its models). */
  get maxDocumentCalls(): number {
    return this.slots ? this.slots.limit : this.maxDocuments;
  }

  embedQuery(text: string, options: QueryRequestOptions = {}): Promise<number[]> {
    if (options.signal?.aborted) return Promise.reject(abortError());
    return new Promise<number[]>((resolve, reject) => {
      const item: QueryItem = {
        text,
        resolve,
        reject,
        signal: options.signal,
        onStart: options.onStart,
        getCached: options.getCached,
        onResolved: options.onResolved,
        settled: false,
      };
      this.watchAbort(item, () => {
        const index = this.queries.indexOf(item);
        if (index !== -1) this.queries.splice(index, 1);
      });
      this.queries.push(item);
      this.pump();
      if (item.settled || !this.queries.includes(item)) return;
      if (options.queueTimeout) {
        const { startedAt, timeoutMs } = options.queueTimeout;
        item.queueTimer = setTimeout(() => {
          const index = this.queries.indexOf(item);
          if (index === -1) return; // already sent
          this.queries.splice(index, 1);
          this.settle(item, () => item.reject(new QueueTimeoutError(Math.max(0, this.now() - startedAt), timeoutMs)));
        }, Math.max(0, startedAt + timeoutMs - this.now()));
      }
      if (options.onWaiting) {
        try {
          options.onWaiting(this.waitReason());
        } catch {
          // A stage callback must never break the queue.
        }
      }
    });
  }

  /** Embeds ONE document batch (the caller decides the batch size). */
  embedDocuments(texts: string[], options: DocumentRequestOptions = {}): Promise<number[][]> {
    if (options.signal?.aborted) return Promise.reject(abortError());
    if (texts.length === 0) return Promise.resolve([]);
    const jobKey = options.jobId ?? "";
    return new Promise<number[][]>((resolve, reject) => {
      const item: DocumentItem = { texts, jobKey, resolve, reject, signal: options.signal, settled: false };
      this.watchAbort(item, () => this.removeDocument(item));
      let queue = this.documents.get(jobKey);
      if (!queue) {
        queue = [];
        this.documents.set(jobKey, queue);
      }
      queue.push(item);
      if (this.documentsWaitingSince === null && this.documentCallsInFlight === 0) this.documentsWaitingSince = this.now();
      this.pump();
    });
  }

  status(): EmbeddingSchedulerStatus {
    let documents = 0;
    for (const queue of this.documents.values()) documents += queue.length;
    return {
      busyWith: this.queryCallsInFlight > 0 ? "query" : this.documentCallsInFlight > 0 ? "document" : null,
      queued: { query: this.queries.length, document: documents },
      inFlight: { query: this.queryCallsInFlight, document: this.documentCallsInFlight },
      waitingJobs: this.documents.size,
    };
  }

  /** Rejects everything that waits (the model stopped, tests). Calls in flight finish or fail on their own. */
  rejectAll(error: Error): void {
    const waiting: Settleable[] = [...this.queries.splice(0)];
    for (const queue of this.documents.values()) waiting.push(...queue);
    this.documents.clear();
    this.documentsWaitingSince = null;
    for (const item of waiting) this.settle(item, () => item.reject(error));
  }

  private waitReason(): SchedulerWaitReason {
    // Exclusive: a query waits for whatever runs. Non-exclusive: queries only wait for the query lane.
    if (this.exclusive && this.documentCallsInFlight > 0) return "indexing";
    return "other_requests";
  }

  private hasDocuments(): boolean {
    return this.documents.size > 0;
  }

  private documentsStarved(): boolean {
    return this.documentsWaitingSince !== null && this.now() - this.documentsWaitingSince >= this.starvationMs;
  }

  private pump(): void {
    if (this.exclusive) {
      if (this.queryCallsInFlight + this.documentCallsInFlight > 0) return;
      if (this.queries.length > 0 && !(this.hasDocuments() && this.documentsStarved())) {
        this.sendQueries();
      } else if (this.hasDocuments()) {
        this.sendDocument();
      }
      return;
    }
    if (this.queries.length > 0 && this.queryCallsInFlight === 0) this.sendQueries();
    while (this.hasDocuments() && this.acquireDocumentCall()) this.sendDocument();
  }

  /** Takes a document call: from the service's shared slots, else from this scheduler's own limit. */
  private acquireDocumentCall(): boolean {
    if (this.slots) return this.slots.tryAcquire();
    return this.documentCallsInFlight < this.maxDocuments;
  }

  private sendQueries(): void {
    const queued = this.queries.splice(0, this.maxMerged);
    const batch: QueryItem[] = [];
    for (const item of queued) {
      const cached = item.getCached?.();
      if (cached) this.settle(item, () => item.resolve(cached));
      else batch.push(item);
    }
    if (batch.length === 0) {
      queueMicrotask(() => this.pump());
      return;
    }
    const controller = new AbortController();
    let abandoned = 0;
    for (const item of batch) {
      // From now on an abort only answers this caller; the call is aborted once every caller gave up.
      this.unwatchAbort(item);
      this.clearQueueTimer(item);
      if (item.signal) {
        item.onAbort = () => {
          this.settle(item, () => item.reject(abortError()));
          abandoned += 1;
          if (abandoned === batch.length) controller.abort(abortError());
        };
        item.signal.addEventListener("abort", item.onAbort, { once: true });
      }
      try {
        item.onStart?.();
      } catch {
        // A stage callback must never break the queue.
      }
    }
    const texts = [...new Set(batch.map((item) => item.text))];
    const indexes = new Map(texts.map((text, index) => [text, index]));
    this.queryCallsInFlight += 1;
    this.call(texts, "query", controller.signal)
      .then((vectors) => {
        // One `onResolved` per distinct text: identical searches in one call share the row the model computed.
        const reported = new Set<string>();
        batch.forEach((item) => this.settle(item, () => {
          const vector = vectors[indexes.get(item.text)!];
          if (!vector) {
            item.reject(new Error("The embedding call returned fewer vectors than texts."));
            return;
          }
          if (!reported.has(item.text)) {
            reported.add(item.text);
            try {
              item.onResolved?.(vector);
            } catch {
              // A cache callback must never break the queue.
            }
          }
          item.resolve(vector.slice());
        }));
      }, (error: unknown) => {
        const failure = error instanceof Error ? error : new Error(String(error));
        batch.forEach((item) => this.settle(item, () => item.reject(failure)));
      })
      .finally(() => {
        this.queryCallsInFlight -= 1;
        this.pump();
      });
  }

  private sendDocument(): void {
    // Round-robin: the first job in the map sends one batch, then goes to the back.
    const first = this.documents.entries().next();
    if (first.done) return;
    const [jobKey, queue] = first.value;
    const item = queue.shift()!;
    this.documents.delete(jobKey);
    if (queue.length > 0) this.documents.set(jobKey, queue);
    // Documents are being served; the starvation clock starts again when this batch is done.
    this.documentsWaitingSince = null;

    this.unwatchAbort(item);
    if (item.signal) {
      item.onAbort = () => this.settle(item, () => item.reject(abortError()));
      item.signal.addEventListener("abort", item.onAbort, { once: true });
    }
    this.documentCallsInFlight += 1;
    this.call(item.texts, "document", item.signal ?? new AbortController().signal)
      .then(
        (vectors) => this.settle(item, () => item.resolve(vectors)),
        (error: unknown) => this.settle(item, () => item.reject(error instanceof Error ? error : new Error(String(error)))),
      )
      .finally(() => {
        this.documentCallsInFlight -= 1;
        if (this.hasDocuments() && this.documentsWaitingSince === null) this.documentsWaitingSince = this.now();
        // Freeing a shared slot wakes the service's schedulers in turn (this one included).
        if (this.slots) this.slots.release();
        else this.pump();
      });
  }

  private call(texts: string[], kind: EmbedKind, signal: AbortSignal): Promise<number[][]> {
    try {
      return Promise.resolve(this.backend(texts, kind, signal));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private removeDocument(item: DocumentItem): void {
    const queue = this.documents.get(item.jobKey);
    if (!queue) return;
    const index = queue.indexOf(item);
    if (index !== -1) queue.splice(index, 1);
    if (queue.length === 0) this.documents.delete(item.jobKey);
    if (!this.hasDocuments()) this.documentsWaitingSince = null;
  }

  /** While queued: an abort removes the item and rejects it. */
  private watchAbort(item: Settleable, remove: () => void): void {
    if (!item.signal) return;
    item.onAbort = () => {
      remove();
      this.settle(item, () => item.reject(abortError()));
      this.pump();
    };
    item.signal.addEventListener("abort", item.onAbort, { once: true });
  }

  private unwatchAbort(item: Settleable): void {
    if (item.signal && item.onAbort) item.signal.removeEventListener("abort", item.onAbort);
    item.onAbort = undefined;
  }

  private clearQueueTimer(item: Settleable): void {
    if (item.queueTimer) clearTimeout(item.queueTimer);
    item.queueTimer = undefined;
  }

  private settle(item: Settleable, finish: () => void): void {
    if (item.settled) return;
    item.settled = true;
    this.clearQueueTimer(item);
    this.unwatchAbort(item);
    finish();
  }
}

export type SchedulerTarget = { provider: "builtin" | "openai-compatible"; model: string; serviceId: string | null };

type RegisteredScheduler = { scheduler: EmbeddingScheduler; target: SchedulerTarget };

/** Every scheduler this process has created, by target key (GET /v1/admin/runtime reads them). */
const schedulers = new Map<string, RegisteredScheduler>();

export function getEmbeddingScheduler(
  key: string,
  target: SchedulerTarget,
  create: () => EmbeddingScheduler,
): EmbeddingScheduler {
  let entry = schedulers.get(key);
  if (!entry) {
    entry = { scheduler: create(), target };
    schedulers.set(key, entry);
  }
  return entry.scheduler;
}

/** One CallSlots per external embedding service (by service id), shared by all its models' schedulers. */
const serviceSlots = new Map<string, CallSlots>();

/** The service's document slots, created with `limit` on first use; a different limit is applied at once. */
export function getServiceDocumentSlots(serviceId: string, limit: number): CallSlots {
  let slots = serviceSlots.get(serviceId);
  if (!slots) {
    slots = new CallSlots(limit);
    serviceSlots.set(serviceId, slots);
  } else if (slots.limit !== Math.max(1, limit)) {
    slots.setLimit(limit);
  }
  return slots;
}

/** Applies a service's new maxParallelRequests right away (service created or edited). No-op before first use. */
export function setServiceDocumentLimit(serviceId: string, limit: number): void {
  serviceSlots.get(serviceId)?.setLimit(limit);
}

/** Forgets a deleted service: its schedulers (their waiting requests are rejected) and its slots. */
export function forgetEmbeddingService(serviceId: string, error: Error = new Error("The embedding service was deleted.")): void {
  for (const [key, entry] of schedulers) {
    if (entry.target.serviceId !== serviceId || entry.target.provider !== "openai-compatible") continue;
    entry.scheduler.rejectAll(error);
    schedulers.delete(key);
  }
  serviceSlots.delete(serviceId);
}

export function embeddingSchedulers(): Array<{ key: string } & RegisteredScheduler> {
  return [...schedulers.entries()].map(([key, entry]) => ({ key, ...entry }));
}

/** Forgets schedulers whose key starts with `prefix` (all when omitted); their waiting requests are rejected. */
export function clearEmbeddingSchedulers(prefix = "", error: Error = new Error("The embedding scheduler was reset.")): void {
  for (const [key, entry] of schedulers) {
    if (!key.startsWith(prefix)) continue;
    entry.scheduler.rejectAll(error);
    schedulers.delete(key);
  }
  if (prefix === "" || prefix.startsWith("openai-compatible")) serviceSlots.clear();
}
