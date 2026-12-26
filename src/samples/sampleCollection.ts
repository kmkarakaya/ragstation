import fs from "node:fs";
import { copyFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type { CollectionRegistry, RequestContext } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { checkUploadName, collectionFolder } from "../documents/collectionFiles.js";
import { buildCreateCollectionInput } from "../http/collectionValidation.js";
import { assertEmbeddingAvailable } from "../http/modelAvailability.js";
import type { IndexJobRunner } from "../indexing/jobRunner.js";
import { startReindexJob } from "../indexing/jobs.js";
import { DEFAULT_BUILTIN_RERANK_MODEL, DEFAULT_RERANK_CANDIDATES } from "../reranking/models.js";
import { emitOperationalLog, type OperationalLogSink } from "../observability/logger.js";

/**
 * First-run experience: when the registry has never had a collection, create one, copy the bundled sample
 * documents into its folder (as if they were uploaded) and start indexing it, so a new user can search right away.
 *
 * Runs once per registry: a deleted sample is only archived, so it is never recreated, and existing
 * installs (which already have collections) never get one.
 */

export const SAMPLE_COLLECTION_NAME = "Sample documents";

/**
 * The languages the sample collection reads scans in: every bundled sample is written in English, so one language
 * data file (~5 MB, downloaded once into the OCR cache) is enough.
 */
export const SAMPLE_OCR_LANGUAGES: readonly string[] = ["eng"];

/** Where the sample documents live: data/sample in a clone, samples/ in the Docker image (data/ is a mount). */
export const SAMPLE_SOURCE_CANDIDATES = ["data/sample", "samples"] as const;

const SAMPLE_CONTEXT: RequestContext = { tenantId: "default", userId: "system", requestId: "startup-sample" };

export type SampleCollectionResult =
  | { status: "disabled" | "not-first-start" | "no-sample-documents" }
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
}): Promise<SampleCollectionResult> {
  const { registry, jobRunner, runtimeConfig } = input;
  const log = input.log ?? console;

  if (!runtimeConfig.sampleCollectionEnabled) return { status: "disabled" };
  if (await registry.countAllCollections() > 0) return { status: "not-first-start" };

  const sampleDir = findSampleSourcePath(runtimeConfig.projectRoot);
  if (!sampleDir) {
    log.log("Sample collection skipped: no sample documents found (data/sample or samples/).");
    return { status: "no-sample-documents" };
  }

  const collection = await registry.createCollection(SAMPLE_CONTEXT, buildCreateCollectionInput({
    displayName: SAMPLE_COLLECTION_NAME,
    description: "English documents about this backend and how RAG works. Created on the first start; delete it any time.",
    // The built-in model: it needs no setup, so the sample works on the very first start.
    embeddingProvider: "builtin",
    // Every optional feature on, named here and not left to the server's defaults, so that a new user can try each
    // one on the sample collection however the server's settings for new collections are set. None of them needs a
    // manual step: the embedding model and the OCR language data are downloaded during the index job, and a search
    // that comes before the rerank model is downloaded keeps the vector order until it is ready.
    hybridSearch: true,
    neighbourPassages: true,
    mmr: true,
    ocr: true,
    ocrLanguages: [...SAMPLE_OCR_LANGUAGES],
    rerankModel: DEFAULT_BUILTIN_RERANK_MODEL,
    rerankCandidates: DEFAULT_RERANK_CANDIDATES,
  }, runtimeConfig));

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
      ...SAMPLE_CONTEXT,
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
      target: { provider: collection.embeddingProvider, model: collection.embeddingModel, serviceId: collection.embeddingServiceId },
      action: "The sample collection cannot be indexed.",
      check: input.checkEmbedding,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log.log(`Sample collection created but not indexed: ${reason} Fix the embedding setup, then re-index "${SAMPLE_COLLECTION_NAME}" in the admin panel.`);
    emitOperationalLog(input.logEvent, {
      ...SAMPLE_CONTEXT,
      collectionId: collection.id,
      operation: "sample_collection",
      status: "skipped",
      message: reason,
    });
    return { status: "created-not-indexed", collectionId: collection.id, reason };
  }

  const job = await startReindexJob({ registry, collectionId: collection.id, context: SAMPLE_CONTEXT, runtimeConfig });
  jobRunner.start(job.id);
  log.log(`Sample collection "${SAMPLE_COLLECTION_NAME}" created; indexing started (job ${job.id}). The first indexing with the built-in model downloads it once (~350 MB), and OCR of the scanned samples downloads its language data once (${SAMPLE_OCR_LANGUAGES.join(", ")}).`);
  emitOperationalLog(input.logEvent, {
    ...SAMPLE_CONTEXT,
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
