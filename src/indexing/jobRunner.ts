import type { CollectionRegistry } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { emitOperationalLog, type OperationalLogSink } from "../observability/logger.js";
import { JOB_HEARTBEAT_INTERVAL_MS, JobInterruptedError, runIndexJob } from "./jobs.js";
import { isTimeoutOrAbortError } from "../observability/timeout.js";
import type { KeywordIndex } from "../keywordIndex/index.js";
import type { VectorStoreAdapter } from "../vectorStores/types.js";

export type IndexJobRunnerStatus = {
  /** Jobs this process is running now. */
  running: number;
  /** Jobs waiting for a free slot (limits.maxConcurrentIndexJobs). */
  queued: number;
  /** How many jobs run at once (limits.maxConcurrentIndexJobs). */
  maxConcurrent: number;
};

export interface IndexJobRunner {
  /** Queues a job; it starts at once when a slot is free, else when one frees up (in queue order). */
  start(jobId: string): void;
  /** Starts waiting jobs while slots are free: called after the number of jobs at once changes (optional for doubles). */
  pump?(): void;
  /** Counts for GET /v1/admin/runtime (optional so test doubles can leave it out). */
  status?(): IndexJobRunnerStatus;
  /** 1 = next to start; null when the job is not waiting in this runner's queue. */
  queuePosition?(jobId: string): number | null;
  /**
   * Queues the jobs the registry has as queued but no runner holds: after a restart (all of them), or ones whose
   * heartbeat is older than `staleAfterMs` (their process is gone). Returns how many were queued.
   */
  resumeQueued?(options?: { staleAfterMs?: number }): Promise<number>;
  abort(jobId: string): Promise<void>;
  drain(): Promise<void>;
  shutdown(): Promise<void>;
}

/**
 * The message of the JOB_WAITING_FOR_SLOT event. It is static on purpose: an event is a record of a moment and the
 * number of jobs ahead changes; the live "Waiting for N other index jobs" is computed per request (see below).
 */
export const WAITING_FOR_SLOT_EVENT_MESSAGE = "Waiting for a free index slot.";

/**
 * The live progress message of a job waiting for a slot (job.progress.message of GET /v1/admin/jobs[/{id}], computed
 * by the server from the current queue): how many jobs are ahead of it (running + earlier in the queue).
 */
export function waitingForSlotMessage(jobsAhead: number, maxConcurrent: number): string {
  const jobs = `${jobsAhead} other index job${jobsAhead === 1 ? "" : "s"}`;
  return `Waiting for ${jobs} (${maxConcurrent} run at a time).`;
}

export function createIndexJobRunner(deps: {
  registry: CollectionRegistry;
  runtimeConfig: ResolvedConfig;
  log?: (message: string) => void;
  logEvent?: OperationalLogSink;
  /** How long shutdown waits for aborted jobs to stop (default 2 s; Docker kills the process after 10 s). */
  shutdownGraceMs?: number;
  /** Jobs that run at once (default limits.maxConcurrentIndexJobs, read live: it changes in the admin panel). */
  maxConcurrent?: number;
  /** How often waiting jobs are marked alive (default JOB_HEARTBEAT_INTERVAL_MS). */
  heartbeatIntervalMs?: number;
  /** The keyword index (hybrid search) every build writes to. */
  keywordIndex?: KeywordIndex;
  /** The vector store adapter every build works on; defaults to the Chroma one built from runtimeConfig. */
  vectorStoreAdapter?: VectorStoreAdapter;
  /** Passed to runIndexJob (tests replace the physical build). */
  jobDeps?: Parameters<typeof runIndexJob>[0]["deps"];
}): IndexJobRunner {
  const { registry, runtimeConfig } = deps;
  const log = deps.log ?? console.log;
  const logEvent = deps.logEvent;
  const shutdownGraceMs = deps.shutdownGraceMs ?? 2000;
  const maxConcurrent = () => Math.max(1, deps.maxConcurrent ?? runtimeConfig.maxConcurrentIndexJobs ?? 2);
  const heartbeatIntervalMs = deps.heartbeatIntervalMs ?? JOB_HEARTBEAT_INTERVAL_MS;

  const runningPromises = new Map<string, Promise<void>>();
  const abortControllers = new Map<string, AbortController>();
  /** Jobs waiting for a slot, in start order. */
  const pending: string[] = [];
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let isShuttingDown = false;

  async function execute(jobId: string, signal: AbortSignal) {
    if (isShuttingDown) {
      log(`Job runner is shutting down, skipping job ${jobId}`);
      emitOperationalLog(logEvent, {
        jobId,
        operation: "index_job",
        status: "skipped",
        errorCode: "JOB_RUNNER_SHUTTING_DOWN",
        message: `Job runner is shutting down, skipping job ${jobId}`,
      });
      return;
    }

    try {
      await runIndexJob({ registry, jobId, runtimeConfig, signal, log, logEvent, keywordIndex: deps.keywordIndex, vectorStoreAdapter: deps.vectorStoreAdapter, deps: deps.jobDeps });
    } catch (error) {
      if (!isTimeoutOrAbortError(error)) {
        const message = error instanceof Error ? error.message : String(error);
        log(`Background job ${jobId} failed with unhandled error: ${error}`);
        emitOperationalLog(logEvent, {
          jobId,
          operation: "index_job",
          status: "failed",
          errorCode: "INDEX_JOB_UNHANDLED_ERROR",
          message,
        });
      }
    }
  }

  function launch(jobId: string) {
    const controller = new AbortController();
    abortControllers.set(jobId, controller);
    const promise = execute(jobId, controller.signal).finally(() => {
      runningPromises.delete(jobId);
      abortControllers.delete(jobId);
      pump();
    });
    runningPromises.set(jobId, promise);
  }

  function pump() {
    while (!isShuttingDown && runningPromises.size < maxConcurrent() && pending.length > 0) {
      launch(pending.shift()!);
    }
    syncHeartbeat();
  }

  /** Waiting jobs are marked alive, so nothing mistakes them for jobs of a stopped process. */
  function syncHeartbeat() {
    if (pending.length > 0 && !heartbeatTimer && !isShuttingDown) {
      heartbeatTimer = setInterval(() => {
        for (const jobId of pending) registry.recordIndexJobHeartbeat(jobId).catch(() => {});
      }, heartbeatIntervalMs);
      heartbeatTimer.unref?.();
    } else if ((pending.length === 0 || isShuttingDown) && heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  }

  function recordWaiting(jobId: string) {
    const position = pending.indexOf(jobId) + 1;
    if (position === 0) return;
    registry.recordIndexJobHeartbeat(jobId).catch(() => {});
    registry.appendJobEvent(jobId, {
      status: "queued",
      stage: "queued",
      code: "JOB_WAITING_FOR_SLOT",
      message: WAITING_FOR_SLOT_EVENT_MESSAGE,
      details: { queuePosition: position, runningJobs: runningPromises.size, maxConcurrentIndexJobs: maxConcurrent() },
      progress: { phase: 1, phaseCount: 6 },
    }).catch((error: unknown) => {
      log(`Could not record that job ${jobId} waits for a slot: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  return {
    status() {
      return { running: runningPromises.size, queued: pending.length, maxConcurrent: maxConcurrent() };
    },
    pump,
    queuePosition(jobId: string) {
      const index = pending.indexOf(jobId);
      return index === -1 ? null : index + 1;
    },
    start(jobId: string) {
      if (isShuttingDown) {
        throw new Error("Job runner is shutting down.");
      }
      if (runningPromises.has(jobId) || pending.includes(jobId)) {
        return;
      }
      pending.push(jobId);
      pump();
      if (pending.includes(jobId)) recordWaiting(jobId);
    },
    async resumeQueued(options: { staleAfterMs?: number } = {}) {
      if (isShuttingDown || !registry.listQueuedJobIds) return 0;
      const staleBefore = options.staleAfterMs !== undefined
        ? new Date(Date.now() - options.staleAfterMs).toISOString()
        : undefined;
      const jobIds = await registry.listQueuedJobIds(staleBefore ? { staleBefore } : {});
      let queued = 0;
      for (const jobId of jobIds) {
        if (runningPromises.has(jobId) || pending.includes(jobId)) continue;
        this.start(jobId);
        queued += 1;
      }
      if (queued > 0) log(`Resumed ${queued} queued index job(s).`);
      return queued;
    },
    async abort(jobId: string) {
      const index = pending.indexOf(jobId);
      if (index !== -1) {
        // Not started yet: it leaves the queue.
        pending.splice(index, 1);
        syncHeartbeat();
      }
      const controller = abortControllers.get(jobId);
      if (controller) {
        controller.abort();
      }
      await registry.cancelIndexJob(jobId);
    },
    async drain() {
      // Until nothing runs and nothing waits (a finishing job starts the next one).
      while (runningPromises.size > 0 || (pending.length > 0 && !isShuttingDown)) {
        await Promise.allSettled(Array.from(runningPromises.values()));
        if (runningPromises.size === 0 && pending.length > 0 && !isShuttingDown) pump();
      }
    },
    async shutdown() {
      isShuttingDown = true;
      // Waiting jobs stay queued in the registry and are resumed by the next start (resumeQueued).
      pending.splice(0);
      syncHeartbeat();
      // Fail the running jobs first, then stop them. The process may be killed at any moment from here on
      // (Docker after 10 s), and some steps do not stop on abort (a model download) or keep the event loop
      // busy (built-in embedding batches); marking first means no job is left "running" either way.
      const interrupted = new JobInterruptedError();
      for (const jobId of runningPromises.keys()) {
        try {
          const job = await registry.getJob(jobId);
          if (job && (job.status === "queued" || job.status === "running")) {
            await registry.failIndexJob(jobId, interrupted.message);
            log(`Job ${jobId} interrupted: the server is stopping.`);
          }
        } catch (error) {
          log(`Could not mark job ${jobId} as interrupted: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      for (const controller of abortControllers.values()) {
        controller.abort(interrupted);
      }
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.drain(),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, shutdownGraceMs); }),
      ]);
      clearTimeout(timer);
    }
  };
}
