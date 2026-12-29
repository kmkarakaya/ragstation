import { fileURLToPath } from "node:url";
import { createApp } from "./app.js";
import { createAdminAuthService, NO_ADMIN_USERS } from "./http/adminAuth.js";
import { isAdminUserStore } from "./admin/users.js";
import type { CollectionRegistry } from "./collections/types.js";
import { createSqliteCollectionRegistry } from "./collections/sqliteRegistry.js";
import { createIndexJobRunner, type IndexJobRunner } from "./indexing/jobRunner.js";
import { previousVectorStoreAdapterFor, vectorStoreAdapterFor } from "./vectorStores/index.js";
import { withPreviousVectorStore } from "./vectorStores/switching.js";
import type { VectorStoreAdapter } from "./vectorStores/types.js";
import { createFolderScanCycle } from "./indexing/folderScan.js";
import { cleanupRetiredPhysicalCollections, sweepOrphanKeywordTables } from "./indexing/cleanup.js";
import { STALE_JOB_THRESHOLD_MS } from "./indexing/jobs.js";
import { assertNoRemovedSettings, config, type ResolvedConfig } from "./config.js";
import { loadStoredSettings } from "./settings.js";
import { ensureSampleCollection } from "./samples/sampleCollection.js";
import { closeBuiltinModels, defaultEmbeddingTarget } from "./embeddings/index.js";
import { closeRerankModels, prepareRerankModel, rerankModelState } from "./reranking/builtinReranker.js";
import { createLocalModelService } from "./localModels/service.js";
import { isLocalModelStore } from "./localModels/types.js";
import { closeParsingWorker } from "./ingestion/parsingWorkerHost.js";
import { keywordIndexPath, SqliteKeywordIndex, type KeywordIndex } from "./keywordIndex/index.js";
import {
  createConsoleLogSink,
  createPersistentOperationalLogSink,
  type OperationalLogSink,
} from "./observability/logger.js";

type StartupLogger = Pick<Console, "log" | "error">;

/** Old operational log entries (the logRetentionDays setting) are deleted at most this often by the maintenance cycle. */
const LOG_RETENTION_CHECK_INTERVAL_MS = 24 * 60 * 60_000;

/**
 * Deletes operational log entries older than the logRetentionDays setting (no-op when unset). The audit log
 * (GET /v1/admin/audit-log) reads the same table, so its history goes too.
 */
export async function pruneOperationalLogs(input: {
  registry: CollectionRegistry;
  runtimeConfig: Pick<ResolvedConfig, "logRetentionDays">;
  log?: StartupLogger;
  now?: () => number;
}): Promise<number> {
  const days = input.runtimeConfig.logRetentionDays;
  if (!days || !input.registry.deleteOperationalLogsBefore) return 0;
  const before = new Date((input.now ?? Date.now)() - days * 24 * 60 * 60_000).toISOString();
  try {
    const count = await input.registry.deleteOperationalLogsBefore(before);
    if (count > 0) (input.log ?? console).log(`Deleted ${count} operational log entries older than ${days} days.`);
    return count;
  } catch (error) {
    (input.log ?? console).error("Deleting old operational log entries failed:", error);
    return 0;
  }
}

export async function runStartupMaintenance(input: {
  registry: CollectionRegistry;
  runtimeConfig: ResolvedConfig;
  staleThresholdMs?: number;
  cleanupLimit?: number;
  log?: StartupLogger;
  logEvent?: OperationalLogSink;
  /** The keyword index (hybrid search): retired indexes lose their table, tables without a live index are dropped. */
  keywordIndex?: KeywordIndex;
  cleanupRetiredPhysicalCollectionsFn?: typeof cleanupRetiredPhysicalCollections;
  /** The server's one vector store adapter (retired collections are dropped through it). */
  vectorStoreAdapter?: VectorStoreAdapter;
}): Promise<void> {
  // Running jobs send a heartbeat; one without it for this long was interrupted (stop or crash).
  const staleThresholdMs = input.staleThresholdMs ?? STALE_JOB_THRESHOLD_MS;
  const cleanupLimit = input.cleanupLimit ?? 10;
  const log = input.log ?? console;
  const cleanupFn = input.cleanupRetiredPhysicalCollectionsFn ?? cleanupRetiredPhysicalCollections;

  try {
    const count = await input.registry.failStaleJobs(staleThresholdMs);
    if (count > 0) {
      log.log(`Recovered ${count} stale index jobs on startup.`);
    }
  } catch (error) {
    log.error("Failed to recover stale jobs on startup:", error);
  }

  await pruneOperationalLogs({ registry: input.registry, runtimeConfig: input.runtimeConfig, log });

  try {
    const count = await cleanupFn({
      registry: input.registry,
      runtimeConfig: input.runtimeConfig,
      limit: cleanupLimit,
      log: (message) => log.log(message),
      logEvent: input.logEvent,
      keywordIndex: input.keywordIndex,
      vectorStoreAdapter: input.vectorStoreAdapter,
    });
    if (count > 0) {
      log.log(`Cleaned up ${count} retired or failed physical collections on startup.`);
    }
  } catch (error) {
    log.error("Failed to run startup cleanup:", error);
  }

  await sweepOrphanKeywordTables({
    registry: input.registry,
    keywordIndex: input.keywordIndex,
    log: (message) => log.log(message),
  });
}

/**
 * One periodic maintenance cycle: the single cleanup schedule of a running server. Each run fails index jobs without a
 * heartbeat, queues orphaned queued jobs, deletes retired physical collections whose retention has passed and what a
 * failed build left of its index, and (at most once a day, and only when the logRetentionDays setting is set) deletes
 * old operational log entries. The first log pruning is due a day after the cycle was created, because startup
 * maintenance already pruned. A run that is still going when the next one is due is skipped. Never throws.
 */
export function createMaintenanceCycle(input: {
  registry: CollectionRegistry;
  jobRunner: Pick<IndexJobRunner, "resumeQueued">;
  runtimeConfig: ResolvedConfig;
  log?: StartupLogger;
  logEvent?: OperationalLogSink;
  keywordIndex?: KeywordIndex;
  now?: () => number;
  cleanupLimit?: number;
  cleanupRetiredPhysicalCollectionsFn?: typeof cleanupRetiredPhysicalCollections;
  /** The server's one vector store adapter (retired collections are dropped through it). */
  vectorStoreAdapter?: VectorStoreAdapter;
}): () => Promise<void> {
  const { registry, jobRunner, runtimeConfig } = input;
  const log = input.log ?? console;
  const now = input.now ?? Date.now;
  const cleanupFn = input.cleanupRetiredPhysicalCollectionsFn ?? cleanupRetiredPhysicalCollections;
  let lastLogPruneAt = now();
  let running = false;

  return async () => {
    if (running) return;
    running = true;
    try {
      await registry.failStaleJobs(STALE_JOB_THRESHOLD_MS)
        .then((count) => {
          if (count > 0) log.log(`Failed ${count} interrupted index job(s) (no heartbeat).`);
        })
        .catch((error) => log.error("Checking for interrupted index jobs failed:", error));
      // Inside then(): a synchronous throw becomes a caught rejection too.
      await Promise.resolve().then(() => jobRunner.resumeQueued?.({ staleAfterMs: STALE_JOB_THRESHOLD_MS }))
        .catch((error) => log.error("Resuming orphaned queued index jobs failed:", error));
      await cleanupFn({
        registry,
        runtimeConfig,
        limit: input.cleanupLimit ?? 10,
        log: (message) => log.log(message),
        logEvent: input.logEvent,
        keywordIndex: input.keywordIndex,
        vectorStoreAdapter: input.vectorStoreAdapter,
      }).catch((error) => log.error("Cleaning up retired physical collections failed:", error));
      if (runtimeConfig.logRetentionDays && now() - lastLogPruneAt >= LOG_RETENTION_CHECK_INTERVAL_MS) {
        lastLogPruneAt = now();
        await pruneOperationalLogs({ registry, runtimeConfig, log, now });
      }
    } finally {
      running = false;
    }
  };
}

/**
 * Clickable entry points printed at startup, so `npm run dev` shows where to go next.
 * `/admin` redirects to the login page by itself (sign-in is always on).
 */
export function formatStartupLinks(runtimeConfig: Pick<ResolvedConfig, "port">): string {
  const baseUrl = `http://localhost:${runtimeConfig.port}`;
  return [
    "Open:",
    `  Admin panel:   ${baseUrl}/admin`,
    `  Readiness:     ${baseUrl}/ready`,
  ].join("\n");
}

/** The lines that tell whoever installed the server how to create the first admin. */
export function formatSetupCode(runtimeConfig: Pick<ResolvedConfig, "port">, code: string): string {
  return [
    "",
    "  No admin user yet. Open the admin panel and create the first admin with this setup code:",
    "",
    `      ${code}`,
    "",
    `  http://localhost:${runtimeConfig.port}/admin (with Docker: docker compose logs backend shows this again)`,
    "",
  ].join("\n");
}

/** Startup lines: the embedding of new collections and where the chat LLM is chosen. */
export function formatChatStatus(): string {
  const embeddingLine = `  Embedding:     built-in / ${defaultEmbeddingTarget().model} for new collections (downloaded on first use); `
    + "add embedding services in the admin panel";
  const chatLine = "  Chat LLM:      chosen in the admin panel (Chat services); without one, /query is off (retrieve-only)";
  return ["Models:", embeddingLine, chatLine].join("\n");
}

/** Marks every evaluation run still running interrupted. Never throws. */
export async function interruptEvalRuns(registry: CollectionRegistry, log: StartupLogger): Promise<void> {
  try {
    const count = await registry.interruptRunningEvalRuns();
    if (count > 0) log.log(`Marked ${count} interrupted evaluation run(s).`);
  } catch (error) {
    log.error("Failed to mark interrupted evaluation runs:", error);
  }
}

export async function startServer(input: {
  runtimeConfig?: ResolvedConfig;
  registry?: CollectionRegistry;
  /**
   * The keyword index (hybrid search). Without one, the server opens `keyword-index.sqlite` next to its own registry
   * file; an injected registry (tests) gets none, because its location is not known.
   */
  keywordIndex?: KeywordIndex;
  jobRunner?: IndexJobRunner;
  log?: StartupLogger;
  logEvent?: OperationalLogSink;
  startupMaintenance?: typeof runStartupMaintenance;
  /** First-run sample collection; injectable so tests can turn it off. */
  startupSampleCollection?: (input: Parameters<typeof ensureSampleCollection>[0]) => Promise<unknown>;
  /** How often the maintenance cycle (interrupted jobs, retired collections, old logs) runs while up (default 60 s; 0 turns it off, as in tests). */
  staleJobCheckIntervalMs?: number;
} = {}) {
  const runtimeConfig = input.runtimeConfig ?? config;
  const registry = input.registry ?? createSqliteCollectionRegistry({
    dbPath: runtimeConfig.registryPath,
    vectorStore: runtimeConfig.vectorStore,
    previousVectorStore: runtimeConfig.previousVectorStore,
  });
  const keywordIndex = input.keywordIndex
    ?? (input.registry ? undefined : new SqliteKeywordIndex(keywordIndexPath(runtimeConfig.registryPath)));
  const log = input.log ?? console;
  // The settings saved in the admin panel, over their defaults (before anything reads them).
  await loadStoredSettings(registry, runtimeConfig, (message) => log.log(message));
  const rawLogEvent = input.logEvent ?? createConsoleLogSink();
  const logEvent = createPersistentOperationalLogSink(rawLogEvent, registry);
  // One vector store adapter for the whole server (jobs, cleanup, the HTTP app): the database RAG_VECTOR_STORE names,
  // and while a switch is under way (RAG_VECTOR_STORE_PREVIOUS) the previous one for the indexes still there.
  const vectorStoreAdapter = await withPreviousVectorStore({
    current: vectorStoreAdapterFor(runtimeConfig),
    previous: previousVectorStoreAdapterFor(runtimeConfig),
    registry,
  });
  const jobRunner = input.jobRunner ?? createIndexJobRunner({
    registry,
    runtimeConfig,
    log: (message) => log.log(message),
    logEvent,
    keywordIndex,
    vectorStoreAdapter,
  });
  const startupMaintenance = input.startupMaintenance ?? runStartupMaintenance;
  const startupSampleCollection = input.startupSampleCollection ?? ensureSampleCollection;

  // Retrieval models an admin added join the catalog before anything looks a model up; downloads a restart cut short
  // start again in the background.
  const localModels = isLocalModelStore(registry)
    ? createLocalModelService({
      store: registry,
      cacheDir: runtimeConfig.embedding.cacheDir,
      threads: runtimeConfig.embedding.builtinThreads,
      log: (message) => log.log(message),
    })
    : undefined;
  await localModels?.resumeInterrupted();

  // An evaluation run left running belongs to the process that is gone. Before the server listens, so a run
  // started by a request of this process is never taken for one.
  await interruptEvalRuns(registry, log);

  const adminAuth = createAdminAuthService({ users: isAdminUserStore(registry) ? registry : NO_ADMIN_USERS });
  const app = createApp({ registry, jobRunner, runtimeConfig, logEvent: rawLogEvent, adminAuth, localModels, keywordIndex, vectorStoreAdapter });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const startedServer = app.listen(runtimeConfig.port, () => {
      log.log(`RAGStation listening on http://localhost:${runtimeConfig.port}`);
      log.log(formatStartupLinks(runtimeConfig));
      log.log(formatChatStatus());
      log.log("  Settings:      admin panel → Settings (only the machine settings are in .env)");
      resolve(startedServer);
    });
  });

  // No admin yet: the code for the setup page. Printed to the console only (never to the operational log, which
  // the audit log shows), and again on every start until the first admin exists.
  if (await adminAuth.setup.isRequired()) {
    log.log(formatSetupCode(runtimeConfig, adminAuth.setup.code()));
  }

  // Rerank models used by a collection and already downloaded are loaded now, so the first search after a restart is
  // reranked (a model that is not downloaded yet waits until a collection turns it on or a search needs it).
  for (const model of registry.listRerankModelsInUse?.() ?? []) {
    if (rerankModelState(model, runtimeConfig.embedding.cacheDir).state === "loading") {
      prepareRerankModel(model, runtimeConfig.embedding.cacheDir, { threads: runtimeConfig.embedding.builtinThreads });
    }
  }

  // Maintenance first (fails stale running jobs), then the jobs still queued from before the restart are queued
  // again (in their order), then the first-run sample collection. None of it blocks serving.
  const startupMaintenancePromise = Promise.resolve()
    .then(() => startupMaintenance({ registry, runtimeConfig, log, logEvent, keywordIndex, vectorStoreAdapter }))
    .catch((error) => {
      log.error("Startup maintenance crashed unexpectedly:", error);
    })
    .then(() => jobRunner.resumeQueued?.())
    .catch((error) => {
      log.error("Resuming queued index jobs failed:", error);
    })
    .then(() => startupSampleCollection({ registry, jobRunner, runtimeConfig, log, logEvent }))
    .catch((error) => {
      log.error("Creating the sample collection failed:", error);
    });

  // The one cleanup schedule: jobs interrupted while this server runs (for example a CLI indexing process that
  // crashed) are failed within minutes, queued jobs nobody holds are queued here, retired physical collections are
  // deleted once their retention has passed (what a failed build left: at the next tick), and old operational log
  // entries are pruned daily.
  const staleJobCheckIntervalMs = input.staleJobCheckIntervalMs ?? 60_000;
  const maintenanceCycle = createMaintenanceCycle({ registry, jobRunner, runtimeConfig, log, logEvent, keywordIndex, vectorStoreAdapter });
  // Collections that read a server folder: checked on the same tick, at most every folderScanIntervalMinutes.
  const folderScanCycle = createFolderScanCycle({ registry, jobRunner, runtimeConfig, log, logEvent });
  // Ticks wait until the startup maintenance has finished, so the two never work on the same collections at once.
  let startupMaintenanceDone = false;
  void startupMaintenancePromise.finally(() => {
    startupMaintenanceDone = true;
  });
  const staleJobTimer = staleJobCheckIntervalMs > 0
    ? setInterval(() => {
      if (!startupMaintenanceDone) return;
      void maintenanceCycle();
      void folderScanCycle();
    }, staleJobCheckIntervalMs)
    : undefined;
  staleJobTimer?.unref?.();

  const stopBackgroundChecks = () => {
    clearInterval(staleJobTimer);
  };

  return { app, server, registry, keywordIndex, vectorStoreAdapter, jobRunner, startupMaintenancePromise, stopBackgroundChecks };
}

async function main(): Promise<void> {
  // A setting that moved to the admin panel stops the start, instead of being ignored without a word.
  assertNoRemovedSettings();
  const { server, jobRunner, registry, keywordIndex, vectorStoreAdapter, stopBackgroundChecks } = await startServer();

  const shutdown = async (signal: string) => {
    console.log(`Received ${signal}. Starting graceful shutdown...`);

    // Set a timeout to force exit if graceful shutdown takes too long
    const forceExitTimeout = setTimeout(() => {
      console.error("Shutdown timed out after 10s, forcing exit.");
      process.exit(1);
    }, 10000);

    try {
      stopBackgroundChecks();
      // 1. Stop the index jobs first: running ones are marked interrupted at once, so none stays "running"
      //    even if the process is killed before shutdown completes.
      const jobsStopped = jobRunner.shutdown();
      // Evaluation runs too, before the models they search with are closed: they stop at their next question.
      await interruptEvalRuns(registry, console);

      // 2. Close HTTP server
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      console.log("HTTP server closed.");

      await jobsStopped;
      console.log("Job runner shut down.");

      // The built-in models run in worker threads: stop them once no job uses them.
      await closeRerankModels();
      await closeBuiltinModels();
      // The document parsing worker too (index jobs are done).
      await closeParsingWorker();

      // 3. Close the vector store's connections (an adapter that holds some), the keyword index and the registry
      await vectorStoreAdapter.close?.();
      keywordIndex?.close();
      if (registry) {
        registry.close?.();
        console.log("Registry closed.");
      }

      console.log("Shutdown complete.");
      process.exit(0);
    } catch (error) {
      console.error("Error during graceful shutdown:", error);
      clearTimeout(forceExitTimeout);
      process.exit(1);
    }
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

const isDirectExecution = process.argv[1] === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
