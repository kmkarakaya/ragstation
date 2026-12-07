import { fileURLToPath } from "node:url";
import { createApp } from "./app.js";
import { createAdminAuthService, NO_ADMIN_USERS } from "./http/adminAuth.js";
import { isAdminUserStore } from "./admin/users.js";
import type { CollectionRegistry } from "./collections/types.js";
import { createSqliteCollectionRegistry } from "./collections/sqliteRegistry.js";
import { createIndexJobRunner, type IndexJobRunner } from "./indexing/jobRunner.js";
import { createFolderScanCycle } from "./indexing/folderScan.js";
import { cleanupRetiredPhysicalCollections, sweepOrphanKeywordTables } from "./indexing/cleanup.js";
import { STALE_JOB_THRESHOLD_MS } from "./indexing/jobs.js";
import { assertNoRemovedSettings, config, type ResolvedConfig } from "./config.js";
import { loadStoredSettings } from "./settings.js";
import { ensureSampleCollection } from "./samples/sampleCollection.js";
import { closeBuiltinModels } from "./embeddings/index.js";
import { closeRerankModels, prepareRerankModel, rerankModelState } from "./reranking/builtinReranker.js";
import { applyInstalledAdditions } from "./installations/additions.js";
import { createInstallationService, type InstallationService } from "./installations/service.js";
import { createLocalModelService } from "./localModels/service.js";
import { isLocalModelStore } from "./localModels/types.js";
import {
  FALLBACK_EMBEDDING_DEFAULT,
  getSetupWizardState,
  installedVectorStores,
  resolveCollectionDefaults,
  type EmbeddingDefault,
  type InstalledVectorStore,
} from "./collections/defaults.js";
import { DEFAULT_TENANT_ID } from "./admin/users.js";
import { closeParsingWorker } from "./ingestion/parsingWorkerHost.js";
import { keywordIndexPath, SqliteKeywordIndex, type KeywordIndex } from "./keywordIndex/index.js";
import {
  createConsoleLogSink,
  createPersistentOperationalLogSink,
  type OperationalLogSink,
} from "./observability/logger.js";
import { createVectorStoreResolver, describeVectorStores } from "./vectorstores/resolver.js";
import type { VectorStoreResolver } from "./vectorstores/types.js";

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
  /** The installed vector stores (retired indexes are deleted in their own store). */
  vectorStores?: VectorStoreResolver;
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
      ...(input.vectorStores ? { vectorStores: input.vectorStores } : {}),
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
  /** The installed vector stores (retired indexes are deleted in their own store). */
  vectorStores?: VectorStoreResolver;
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
        ...(input.vectorStores ? { vectorStores: input.vectorStores } : {}),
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
    `  Test frontend: ${baseUrl}/test-frontend/`,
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

/**
 * Startup lines: the vector database and embedding of new collections (the defaults chosen in the setup wizard or
 * under Settings, else the built-in model) and where the chat LLM is chosen.
 */
export function formatChatStatus(
  embedding: EmbeddingDefault = FALLBACK_EMBEDDING_DEFAULT,
  /** null: no database is installed yet. */
  vectorStore?: { id: string; label: string; installed: InstalledVectorStore[] } | null,
): string {
  const embeddingLine = embedding.provider === "builtin"
    ? `  Embedding:     built-in / ${embedding.model} for new collections (downloaded on first use); `
      + "add embedding services in the admin panel"
    : `  Embedding:     ${embedding.model} on embedding service ${embedding.serviceId ?? "-"} for new collections `
      + "(the default chosen in the admin panel)";
  const vectorLine = vectorStore === null
    ? "  Vector DB:     none installed yet; the setup page in the admin panel installs the one you choose"
    : vectorStore
      ? `  Vector DB:     ${vectorStore.label} for new collections (installed: ${vectorStore.installed.map((store) => store.id).join(", ")})`
      : undefined;
  const chatLine = "  Chat LLM:      chosen in the admin panel (Chat services); without one, /query is off (retrieve-only)";
  return ["Models:", ...(vectorLine ? [vectorLine] : []), embeddingLine, chatLine].join("\n");
}

/**
 * Whether the server creates the first-run sample collection at startup. Not while the first admin is still to be
 * created or the setup wizard is pending (the wizard creates it with the chosen defaults, so a new install downloads
 * nothing before the admin chose the model), and never once the wizard ran (it decided). Installs from before the
 * wizard, which have an admin and no wizard state, keep the old behaviour.
 */
export async function shouldCreateSampleAtStartup(
  registry: CollectionRegistry,
  setup: { isRequired(): Promise<boolean> },
): Promise<boolean> {
  if (await setup.isRequired()) return false;
  return (await getSetupWizardState(registry)) === null;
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
  /**
   * The installed vector stores; default: the ones RAG_VECTOR_STORES lists and the ones installed since the container
   * was made (one resolver for the whole server).
   */
  vectorStores?: VectorStoreResolver & { close?(): Promise<void> };
  /** The environment the process started with (tests). */
  env?: NodeJS.ProcessEnv;
  /** Installs what an admin chooses; default: through the helper at RAG_INSTALLER_SOCKET. */
  installations?: InstallationService;
} = {}) {
  const runtimeConfig = input.runtimeConfig ?? config;
  const registry = input.registry ?? createSqliteCollectionRegistry({ dbPath: runtimeConfig.registryPath });
  const keywordIndex = input.keywordIndex
    ?? (input.registry ? undefined : new SqliteKeywordIndex(keywordIndexPath(runtimeConfig.registryPath)));
  const log = input.log ?? console;
  // What was installed while the server ran is not in this process's environment yet: the registry remembers it.
  if (!input.vectorStores) {
    await applyInstalledAdditions({ registry, runtimeConfig, env: input.env, log: (message) => log.log(message) });
  }
  // One resolver for the server: every store's client is created on first use and closed on shutdown.
  const vectorStores = input.vectorStores ?? createVectorStoreResolver(runtimeConfig);
  // The settings saved in the admin panel, over their defaults (before anything reads them).
  await loadStoredSettings(registry, runtimeConfig, (message) => log.log(message));
  const rawLogEvent = input.logEvent ?? createConsoleLogSink();
  const logEvent = createPersistentOperationalLogSink(rawLogEvent, registry);
  const jobRunner = input.jobRunner ?? createIndexJobRunner({
    registry,
    runtimeConfig,
    log: (message) => log.log(message),
    logEvent,
    keywordIndex,
    vectorStores,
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

  const adminAuth = createAdminAuthService({ users: isAdminUserStore(registry) ? registry : NO_ADMIN_USERS });
  const installations = input.installations ?? createInstallationService({
    runtimeConfig,
    vectorStores,
    registry,
    localModels,
    env: input.env,
    logEvent,
    log: (message) => log.log(message),
  });
  const app = createApp({
    registry, jobRunner, runtimeConfig, logEvent: rawLogEvent, adminAuth, localModels, keywordIndex, vectorStores, installations,
  });
  // The defaults of new collections (one organisation per server: the default tenant's), for the startup lines.
  const installedStores = installedVectorStores(vectorStores);
  const startupDefaults = await resolveCollectionDefaults(
    registry,
    { tenantId: DEFAULT_TENANT_ID, userId: "system", requestId: "startup" },
    installedStores,
  );
  // None on a new install: the setup page installs the first one.
  const defaultStore = installedStores.find((store) => store.id === startupDefaults.vectorStoreId) ?? null;
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const startedServer = app.listen(runtimeConfig.port, () => {
      log.log(`RAGStation listening on http://localhost:${runtimeConfig.port}`);
      log.log(formatStartupLinks(runtimeConfig));
      log.log(formatChatStatus(
        startupDefaults.embedding,
        defaultStore && { id: defaultStore.id, label: defaultStore.label, installed: installedStores },
      ));
      if (defaultStore) log.log(formatVectorStores(vectorStores));
      log.log("  Settings:      admin panel → Settings (only the machine settings are in .env)");
      resolve(startedServer);
    });
  });

  // No admin yet: the code for the setup page. Printed to the console only (never to the operational log, which
  // the audit log shows), and again on every start until the first admin exists.
  if (await adminAuth.setup.isRequired()) {
    log.log(formatSetupCode(runtimeConfig, adminAuth.setup.code()));
  }

  // After an update from an older docker-compose.yml: databases in use that .env does not start yet are added to it.
  void installations.reconcile();

  // Rerank models used by a collection and already downloaded are loaded now, so the first search after a restart is
  // reranked (a model that is not downloaded yet waits until a collection turns it on or a search needs it).
  for (const model of registry.listRerankModelsInUse?.() ?? []) {
    if (rerankModelState(model, runtimeConfig.embedding.cacheDir).state === "loading") {
      prepareRerankModel(model, runtimeConfig.embedding.cacheDir, { threads: runtimeConfig.embedding.builtinThreads });
    }
  }

  // Maintenance first (fails stale running jobs), then the jobs still queued from before the restart are queued
  // again (in their order), then the first-run sample collection (unless the setup wizard creates it, see
  // shouldCreateSampleAtStartup). None of it blocks serving.
  const startupMaintenancePromise = Promise.resolve()
    .then(() => startupMaintenance({ registry, runtimeConfig, log, logEvent, keywordIndex, vectorStores }))
    .catch((error) => {
      log.error("Startup maintenance crashed unexpectedly:", error);
    })
    .then(() => jobRunner.resumeQueued?.())
    .catch((error) => {
      log.error("Resuming queued index jobs failed:", error);
    })
    .then(async () => {
      if (!(await shouldCreateSampleAtStartup(registry, adminAuth.setup))) return;
      await startupSampleCollection({ registry, jobRunner, runtimeConfig, log, logEvent, vectorStores });
    })
    .catch((error) => {
      log.error("Creating the sample collection failed:", error);
    });

  // The one cleanup schedule: jobs interrupted while this server runs (for example a CLI indexing process that
  // crashed) are failed within minutes, queued jobs nobody holds are queued here, retired physical collections are
  // deleted once their retention has passed (what a failed build left: at the next tick), and old operational log
  // entries are pruned daily.
  const staleJobCheckIntervalMs = input.staleJobCheckIntervalMs ?? 60_000;
  const maintenanceCycle = createMaintenanceCycle({ registry, jobRunner, runtimeConfig, log, logEvent, keywordIndex, vectorStores });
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
    installations.close();
  };

  return { app, server, registry, keywordIndex, jobRunner, vectorStores, startupMaintenancePromise, stopBackgroundChecks };
}

/** Startup line: the installed vector stores, addresses with secrets redacted. */
export function formatVectorStores(vectorStores: VectorStoreResolver): string {
  const stores = describeVectorStores(vectorStores)
    .map((store) => `${store.label}${store.location ? ` (${store.location})` : ""}`);
  return `  Installed DBs: ${stores.join("; ")}`;
}

async function main(): Promise<void> {
  // A setting that moved to the admin panel stops the start, instead of being ignored without a word.
  assertNoRemovedSettings();
  const { server, jobRunner, registry, keywordIndex, vectorStores, stopBackgroundChecks } = await startServer();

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
      // The vector stores' clients and pools (no request or job uses them any more).
      await vectorStores.close?.().catch((error: unknown) => console.error("Closing the vector stores failed:", error));

      // 3. Close the keyword index and the registry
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
