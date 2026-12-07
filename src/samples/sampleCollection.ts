import fs from "node:fs";
import { copyFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { installedVectorStores, resolveCollectionDefaults, type EmbeddingDefault } from "../collections/defaults.js";
import type { CollectionRegistry, RequestContext } from "../collections/types.js";
import type { VectorStoreResolver } from "../vectorstores/types.js";
import type { ResolvedConfig } from "../config.js";
import { checkUploadName, collectionFolder } from "../documents/collectionFiles.js";
import { getBuiltinEmbeddingModelSpec, isBuiltinModelCached } from "../embeddings/index.js";
import { resolveEmbeddingTarget } from "../embeddings/services.js";
import { buildCreateCollectionInput } from "../http/collectionValidation.js";
import { assertEmbeddingAvailable } from "../http/modelAvailability.js";
import type { IndexJobRunner } from "../indexing/jobRunner.js";
import { startReindexJob } from "../indexing/jobs.js";
import { emitOperationalLog, type OperationalLogSink } from "../observability/logger.js";

/**
 * First-run experience: when the registry has never had a collection, create one, copy the bundled sample
 * documents into its folder (as if they were uploaded) and start indexing it, so a new user can search right away.
 * On a new install the setup wizard runs it with the defaults the first admin chose (so nothing is downloaded before
 * the model is chosen); older installs without a wizard still get it at startup (src/server.ts).
 *
 * Runs once per registry: a deleted sample is only archived, so it is never recreated, and existing
 * installs (which already have collections) never get one.
 */

export const SAMPLE_COLLECTION_NAME = "Sample documents";

/** Where the sample documents live: data/sample in a clone, samples/ in the Docker image (data/ is a mount). */
export const SAMPLE_SOURCE_CANDIDATES = ["data/sample", "samples"] as const;

const SAMPLE_CONTEXT: RequestContext = { tenantId: "default", userId: "system", requestId: "startup-sample" };

export type SampleCollectionResult =
  | { status: "disabled" | "not-first-start" | "no-sample-documents" | "no-vector-store" }
  | { status: "created-not-indexed"; collectionId: string; reason: string }
  | { status: "created-and-indexing"; collectionId: string; jobId: string };

export function findSampleSourcePath(projectRoot: string): string | null {
  for (const candidate of SAMPLE_SOURCE_CANDIDATES) {
    const dir = path.resolve(projectRoot, candidate);
    try {
      if (fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length > 0) return dir;
    } catch {
      // not there; try the next candidate
    }
  }
  return null;
}

export async function ensureSampleCollection(input: {
  registry: CollectionRegistry;
  jobRunner: IndexJobRunner;
  runtimeConfig: ResolvedConfig;
  log?: Pick<Console, "log" | "error">;
  logEvent?: OperationalLogSink;
  /** Injectable for tests. */
  checkEmbedding?: Parameters<typeof assertEmbeddingAvailable>[0]["check"];
  /**
   * The defaults to create it with (the setup wizard's choice). Without them, the tenant's stored defaults, else the
   * built-in model and the first installed store.
   */
  defaults?: { embedding: EmbeddingDefault; vectorStoreId?: string | null; rerankModel?: string | null };
  /** The installed vector stores; without them, Chroma only. */
  vectorStores?: Pick<VectorStoreResolver, "list">;
  /** Who creates it: the admin finishing the setup wizard; the server itself at startup. */
  context?: RequestContext;
}): Promise<SampleCollectionResult> {
  const { registry, jobRunner, runtimeConfig } = input;
  const log = input.log ?? console;
  const context = input.context ?? SAMPLE_CONTEXT;

  if (!runtimeConfig.sampleCollectionEnabled) return { status: "disabled" };
  if (await registry.countAllCollections() > 0) return { status: "not-first-start" };

  const sampleDir = findSampleSourcePath(runtimeConfig.projectRoot);
  if (!sampleDir) {
    log.log("Sample collection skipped: no sample documents found (data/sample or samples/).");
    return { status: "no-sample-documents" };
  }

  // No database yet (a new install before its setup page is done): the setup page creates the sample later.
  if (input.vectorStores?.list().length === 0) return { status: "no-vector-store" };

  // The defaults for new collections: the wizard's choice, the tenant's stored one, else the built-in model (it needs
  // no setup, so the sample works on the very first start).
  const stored = input.defaults ? null : await resolveCollectionDefaults(registry, context, installedVectorStores(input.vectorStores));
  const embedding = input.defaults?.embedding ?? stored!.embedding;
  const vectorStoreId = input.defaults?.vectorStoreId ?? stored?.vectorStoreId;
  const collection = await registry.createCollection(context, buildCreateCollectionInput({
    displayName: SAMPLE_COLLECTION_NAME,
    description: "English documents about this backend and how RAG works. Created on the first start; delete it any time.",
    ...(vectorStoreId ? { vectorStoreId } : {}),
    rerankModel: input.defaults ? input.defaults.rerankModel ?? null : stored!.rerankModel,
  }, runtimeConfig, embedding));

  // The collection exists now, and an existing collection stops every later start from trying again. So a failed
  // copy (full disk, read-only ./data) leaves it empty rather than half-filled, and says so, instead of a silent
  // collection without documents.
  const folder = collectionFolder(runtimeConfig, collection.id);
  try {
    await copySampleDocuments(sampleDir, folder);
  } catch (error) {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
    const reason = `The sample documents could not be copied into ${folder}: ${error instanceof Error ? error.message : String(error)}`;
    log.log(`Sample collection created without documents. ${reason} Upload documents to "${SAMPLE_COLLECTION_NAME}" in the admin panel, or delete it.`);
    emitOperationalLog(input.logEvent, {
      ...context,
      collectionId: collection.id,
      operation: "sample_collection",
      status: "failed",
      message: reason,
    });
    return { status: "created-not-indexed", collectionId: collection.id, reason };
  }

  try {
    await assertEmbeddingAvailable({
      runtimeConfig,
      // An embedding service is looked up (with its connection), as for any other collection.
      target: await resolveEmbeddingTarget({
        registry,
        runtimeConfig,
        context,
        target: { provider: collection.embeddingProvider, model: collection.embeddingModel, serviceId: collection.embeddingServiceId },
      }),
      action: "The sample collection cannot be indexed.",
      check: input.checkEmbedding,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log.log(`Sample collection created but not indexed: ${reason} Fix the embedding setup, then re-index "${SAMPLE_COLLECTION_NAME}" in the admin panel.`);
    emitOperationalLog(input.logEvent, {
      ...context,
      collectionId: collection.id,
      operation: "sample_collection",
      status: "skipped",
      message: reason,
    });
    return { status: "created-not-indexed", collectionId: collection.id, reason };
  }

  const job = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });
  jobRunner.start(job.id);
  const builtinSpec = collection.embeddingProvider === "builtin" ? getBuiltinEmbeddingModelSpec(collection.embeddingModel) : undefined;
  const download = builtinSpec && !isBuiltinModelCached(builtinSpec.id, runtimeConfig.embedding.cacheDir)
    ? ` The first indexing with the built-in model downloads it once (~${builtinSpec.approxDownloadMb} MB).`
    : "";
  log.log(`Sample collection "${SAMPLE_COLLECTION_NAME}" created; indexing started (job ${job.id}).${download}`);
  emitOperationalLog(input.logEvent, {
    ...context,
    collectionId: collection.id,
    jobId: job.id,
    operation: "sample_collection",
    status: "started",
  });
  return { status: "created-and-indexing", collectionId: collection.id, jobId: job.id };
}

/** Copies the sample files into the collection's folder; only names an upload would accept (no subfolders). */
async function copySampleDocuments(sampleDir: string, folder: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  for (const entry of fs.readdirSync(sampleDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const checked = checkUploadName(entry.name);
    if (!checked.ok) continue;
    await copyFile(path.join(sampleDir, entry.name), path.join(folder, checked.name));
  }
}
