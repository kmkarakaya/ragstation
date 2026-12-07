import { fileURLToPath } from "node:url";
import { assertNoRemovedSettings, config, type ResolvedConfig } from "./config.js";
import { loadStoredSettings } from "./settings.js";
import { startReindexJob, runIndexJob } from "./indexing/jobs.js";
import type { IndexJobRequestedMode } from "./collections/types.js";
import { createSqliteCollectionRegistry } from "./collections/sqliteRegistry.js";
import { applyInstalledAdditions } from "./installations/additions.js";
import { loadLocalModels } from "./localModels/catalog.js";
import { keywordIndexPath, SqliteKeywordIndex, type KeywordIndex } from "./keywordIndex/index.js";
import { createVectorStoreResolver, type InstalledVectorStores } from "./vectorstores/resolver.js";
import {
  createConsoleLogSink,
  createPersistentOperationalLogSink,
  type OperationalLogSink,
} from "./observability/logger.js";

export type IndexingRunResult = {
  sourceDocumentCount: number;
  parsedSourceDocumentCount: number;
  indexedFileCount: number;
  chunkCount: number;
};

export async function runIndexing(
  runtimeConfig: ResolvedConfig = config,
  options: {
    collectionId?: string;
    /** "auto" (default): incremental when possible; "full": rebuild everything (--full). */
    mode?: IndexJobRequestedMode;
    log?: (message: string) => void;
    logEvent?: OperationalLogSink;
    /** The keyword index (hybrid search); default: `keyword-index.sqlite` next to the registry file. */
    keywordIndex?: KeywordIndex;
    /** The installed vector stores; default: a resolver of the runtime config's (closed at the end). */
    vectorStores?: InstalledVectorStores;
    /** The environment the process started with (tests). */
    env?: NodeJS.ProcessEnv;
    deps?: {
      buildPhysicalCollection?: any;
    };
  } = {},
): Promise<void> {
  const log = options.log ?? console.log;
  const collectionId = options.collectionId;
  if (!collectionId) {
    throw new Error(
      "runIndexing now requires options.collectionId; multi-collection indexing must target an explicit logical collection.",
    );
  }

  const mode = options.mode ?? "auto";
  log(`Starting reindex job for logical collection "${collectionId}" (mode: ${mode})`);

  const registry = createSqliteCollectionRegistry({ dbPath: runtimeConfig.registryPath });
  // This process writes the keyword index itself (the server has its own handle on the same file).
  const ownKeywordIndex = options.keywordIndex ? undefined : new SqliteKeywordIndex(keywordIndexPath(runtimeConfig.registryPath));
  const keywordIndex = options.keywordIndex ?? ownKeywordIndex;
  // The installed vector stores, as the server has them: the ones of RAG_VECTOR_STORES and the ones installed since the
  // container was made (this process may have another environment than the server, so it changes nothing about them).
  if (!options.vectorStores) {
    await applyInstalledAdditions({ registry, runtimeConfig, env: options.env, keepOutdated: true, log });
  }
  // Closed when the job is done.
  const vectorStores = options.vectorStores ?? createVectorStoreResolver(runtimeConfig);
  // The settings saved in the admin panel (read once: changes made while this runs are not seen).
  await loadStoredSettings(registry, runtimeConfig, log);
  // Models an admin added (Retrieval models) must be known before a collection that uses one is indexed.
  await loadLocalModels(registry);
  const logEvent = createPersistentOperationalLogSink(options.logEvent ?? createConsoleLogSink(), registry);
  const context = {
    tenantId: "default",
    userId: "local-dev",
    requestId: "cli-reindex",
  };

  try {
    const job = await startReindexJob({ registry, collectionId, context, runtimeConfig, mode });
    log(`Started job ${job.id}`);
    
    const finishedJob = await runIndexJob({
      registry,
      jobId: job.id,
      runtimeConfig,
      log,
      logEvent,
      keywordIndex,
      vectorStores,
      deps: options.deps
    });

    if (finishedJob.status !== "succeeded") {
      throw new Error(`Indexing job failed: ${finishedJob.error ?? "unknown error"}`);
    }
  } finally {
    ownKeywordIndex?.close();
    registry.close?.();
    if (!options.vectorStores) await vectorStores.close().catch(() => {});
  }
}

async function main(): Promise<void> {
  assertNoRemovedSettings();
  const { collectionId, mode } = parseIndexCliArgs(process.argv.slice(2));
  await runIndexing(config, { collectionId, mode });
}

/** `--collection-id <id>` picks the collection; `--full` rebuilds everything (default: incremental when possible). */
export function parseIndexCliArgs(argv: string[]): { collectionId: string | undefined; mode: IndexJobRequestedMode } {
  const index = argv.indexOf("--collection-id");
  const value = index === -1 ? undefined : argv[index + 1];
  if (index !== -1 && (value === undefined || value.startsWith("--"))) {
    throw new Error("Usage: npm run index -- --collection-id <id> [--full]  (--collection-id needs a collection id)");
  }
  return {
    collectionId: value,
    mode: argv.includes("--full") ? "full" : "auto",
  };
}

const isDirectExecution = process.argv[1] === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
