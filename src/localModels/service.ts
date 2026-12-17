import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { assertDiskSpaceForBuiltinModel, forgetBuiltinModel, type BuiltinModelLoader } from "../embeddings/builtin.js";
import { loadBuiltinModelInWorker } from "../embeddings/builtinWorkerHost.js";
import { isCatalogEmbeddingModel } from "../embeddings/models.js";
import { HttpError } from "../http/errors.js";
import { forgetRerankModel, loadRerankModelInWorker, type RerankModelLoader } from "../reranking/builtinReranker.js";
import { type ModelLoadProgress } from "../workers/modelWorkerClient.js";
import { isCatalogRerankModel } from "../reranking/models.js";
import { applyLocalModels, embeddingSpecFromRecord, rerankSpecFromRecord } from "./catalog.js";
import { CALIBRATION_PAIRS, rankScores } from "./calibration.js";
import { checkHubModel, type HubFetch, type LocalModelCheck } from "./huggingFace.js";
import { EMBEDDING_POOLINGS, LOCAL_MODEL_KINDS, type EmbeddingPooling, type LocalModelRecord, type LocalModelStatePatch, type LocalModelStore, type LocalModelUse } from "./types.js";

/**
 * Adding, testing and removing retrieval models (Retrieval models in the panel, /v1/admin/retrieval-models).
 *
 * Add: check on Hugging Face again (the client's check is not trusted), check the disk, store the model as
 * "downloading", then in the background load it in a worker (this downloads it) and test it with a fixed mini-set of
 * ten question/passage pairs (src/localModels/calibration.ts): an embedding model must give finite unit vectors, and
 * its pooling and prefixes are tuned (the stored ones stay unless another combination finds the right passages
 * clearly better; prefixes documented by the model or typed by the admin are never changed); a reranker must give finite scores. The share of questions whose own passage came first is stored
 * (testHitAt1) with a note for the admin. Then the worker stops (the model loads again on first real use) and the
 * model is "ready", or "failed" with the reason. Pooling and prefixes are fixed once the test is done: a change
 * would make new vectors differ from indexed ones.
 */

const MAX_PREFIX_CHARS = 300;

export const localModelCheckSchema = z.strictObject({
  model: z.string().trim().min(1).max(200),
  kind: z.enum(LOCAL_MODEL_KINDS),
});

export const localModelAddSchema = z.strictObject({
  ...localModelCheckSchema.shape,
  /** Embedding only; when left out, the check's suggestions are used. */
  pooling: z.enum(EMBEDDING_POOLINGS).exclude(["model"]).optional(),
  queryPrefix: z.string().max(MAX_PREFIX_CHARS).optional(),
  documentPrefix: z.string().max(MAX_PREFIX_CHARS).optional(),
});

export type LocalModelAddInput = z.infer<typeof localModelAddSchema>;

/** Where a model being prepared stands: downloading its files, then testing it (an embedding model: once per candidate pooling). */
export type LocalModelProgress = {
  phase: "downloading" | "testing";
  downloadedMb: number;
  totalMb: number;
  step?: number;
  steps?: number;
};

export type LocalModelListEntry = {
  id: string;
  kind: LocalModelRecord["kind"];
  source: "catalog" | "added";
  dtype: LocalModelRecord["dtype"];
  sizeMb: number;
  license: string | null;
  state: LocalModelRecord["state"];
  error: string | null;
  pooling: LocalModelRecord["pooling"];
  queryPrefix: string;
  documentPrefix: string;
  dimensions: number | null;
  /** Share (0-1) of the test questions whose own passage came first; null for the catalog and before the test. */
  testHitAt1: number | null;
  note: string | null;
  createdBy: string | null;
  createdAt: string | null;
  usedBy: LocalModelUse[];
  /** Download / test progress; only for a model that is downloading (null otherwise, or when nothing is running for it). */
  progress: LocalModelProgress | null;
};

export type LocalModelServiceDeps = {
  store: LocalModelStore;
  cacheDir: string;
  threads?: number;
  fetch?: HubFetch;
  embeddingLoader?: BuiltinModelLoader;
  rerankLoader?: RerankModelLoader;
  now?: () => string;
  log?: (message: string) => void;
  /** How long a download + load may take before the model counts as failed (default PREPARE_TIMEOUT_MS). */
  prepareTimeoutMs?: number;
};

/** A stalled download ends as "failed" after this, so the admin can retry or remove the model. */
export const PREPARE_TIMEOUT_MS = 30 * 60_000;

/** The tuning needs another candidate to beat the stored settings by this much in MRR (unless they came from no knowledge). */
const TUNING_MARGIN = 0.1;
/** Below this share of questions found first the model is ready but flagged. */
const LOW_SCORE = 0.6;
const TUNABLE_POOLINGS = ["mean", "cls", "last_token"] as const;

const BYTES_PER_MB = 1024 * 1024;

/** Collects the per-file download numbers of one preparation into the LocalModelProgress shown in the list. */
type ProgressTracker = {
  report(progress: ModelLoadProgress): void;
  /** The download is done; the model is being tested (step of steps, when it is tried in several settings). */
  testing(step?: number, steps?: number): void;
  snapshot(): LocalModelProgress;
};

function createProgressTracker(sizeMb: number): ProgressTracker {
  const files = new Map<string, { loaded: number; total: number }>();
  let phase: LocalModelProgress["phase"] = "downloading";
  let step: number | undefined;
  let steps: number | undefined;
  const round = (bytes: number) => Math.round(bytes / BYTES_PER_MB * 10) / 10;
  return {
    report(progress) {
      if (phase === "downloading") files.set(progress.file, { loaded: progress.loaded, total: progress.total });
    },
    testing(nextStep, nextSteps) {
      phase = "testing";
      step = nextStep;
      steps = nextSteps;
    },
    snapshot() {
      let loaded = 0;
      let total = 0;
      for (const file of files.values()) {
        loaded += file.loaded;
        total += file.total;
      }
      const totalMb = Math.max(round(total), sizeMb);
      return {
        phase,
        downloadedMb: phase === "testing" ? totalMb : Math.min(round(loaded), totalMb),
        totalMb,
        ...(step !== undefined && steps !== undefined ? { step, steps } : {}),
      };
    },
  };
}

type EmbeddingTestResult = { dimensions: number; patch: Pick<LocalModelStatePatch, "pooling" | "queryPrefix" | "documentPrefix" | "testHitAt1" | "note"> };

export type LocalModelService = ReturnType<typeof createLocalModelService>;

export function createLocalModelService(deps: LocalModelServiceDeps) {
  const now = deps.now ?? (() => new Date().toISOString());
  const log = deps.log ?? ((message: string) => console.log(message));
  /** Background preparations still running, by model id (tests wait for them). */
  const running = new Map<string, Promise<void>>();
  /** The abort controller of each running preparation, so removing a downloading model can cancel it. */
  const cancellers = new Map<string, AbortController>();
  /** The progress of each running preparation, by model id. */
  const trackers = new Map<string, ProgressTracker>();

  async function refreshCatalog(): Promise<LocalModelRecord[]> {
    const records = await deps.store.listLocalModels();
    applyLocalModels(records);
    return records;
  }

  function isCatalogModel(id: string): boolean {
    return isCatalogEmbeddingModel(id) || isCatalogRerankModel(id);
  }

  /** Refuses a model that is in the catalog or added already, ignoring case: on Windows and macOS
   * "Owner/Model" and "owner/model" are the same cache folder, so removing one would delete the other's files. */
  async function assertNotListed(model: string): Promise<void> {
    if (isCatalogModel(model)) throw new HttpError(409, "RETRIEVAL_MODEL_EXISTS", `${model} is already part of the built-in catalog.`);
    const lower = model.toLowerCase();
    const existing = (await deps.store.listLocalModels()).find((record) => record.id.toLowerCase() === lower);
    if (existing) throw new HttpError(409, "RETRIEVAL_MODEL_EXISTS", `${existing.id} is already in the list.`);
  }

  async function requireAdded(id: string): Promise<LocalModelRecord> {
    if (isCatalogModel(id)) {
      throw new HttpError(400, "RETRIEVAL_MODEL_NOT_SUPPORTED", `${id} is part of the built-in catalog; it cannot be changed or removed.`);
    }
    const record = await deps.store.getLocalModel(id);
    if (!record) throw new HttpError(404, "RETRIEVAL_MODEL_NOT_FOUND", `No retrieval model ${id} was added.`);
    return record;
  }

  /** Loads the model (downloading it), tests it, stops it; never throws, the outcome is stored on the model. */
  function prepare(record: LocalModelRecord): Promise<void> {
    const controller = new AbortController();
    const { signal } = controller;
    const tracker = createProgressTracker(record.sizeMb);
    trackers.set(record.id, tracker);
    const pending = (async () => {
      let state: LocalModelStatePatch;
      try {
        if (record.kind === "embedding") {
          const result = await testEmbeddingModel(record, signal, tracker);
          state = { state: "ready", error: null, dimensions: result.dimensions, ...result.patch };
        } else {
          state = { state: "ready", error: null, ...await testRerankModel(record, signal, tracker) };
        }
        log(`[retrieval-models] ${record.id} is ready.`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        state = { state: "failed", error: message };
        log(`[retrieval-models] ${record.id} failed: ${message}`);
      }
      // A cancelled download is being removed: nothing is written, so the record cannot come back.
      if (signal.aborted) {
        log(`[retrieval-models] ${record.id}: download cancelled.`);
        return;
      }
      await deps.store.updateLocalModelState(record.id, state, now());
      await refreshCatalog();
    })().catch((error: unknown) => log(`[retrieval-models] ${record.id}: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        running.delete(record.id);
        if (cancellers.get(record.id) === controller) cancellers.delete(record.id);
        if (trackers.get(record.id) === tracker) trackers.delete(record.id);
      });
    running.set(record.id, pending);
    cancellers.set(record.id, controller);
    return pending;
  }

  /** A download that stalls ends as "failed" (so it can be retried or removed); a model that loads later is closed. */
  function withinDeadline<T extends { close?(): Promise<void> }>(loading: Promise<T>, signal: AbortSignal): Promise<T> {
    const timeoutMs = deps.prepareTimeoutMs ?? PREPARE_TIMEOUT_MS;
    return new Promise<T>((resolve, reject) => {
      let late = false;
      const cancel = () => {
        late = true;
        clearTimeout(timer);
        reject(new Error("The download was cancelled."));
      };
      const timer = setTimeout(() => {
        late = true;
        signal.removeEventListener("abort", cancel);
        reject(new Error(`Downloading and loading it took longer than ${Math.round(timeoutMs / 60_000)} minutes; try again.`));
      }, timeoutMs);
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
      loading.then((loaded) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        if (late) void loaded.close?.();
        else resolve(loaded);
      }, (error: unknown) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        if (!late) reject(error);
      });
    });
  }

  /**
   * Embeds the ten questions (with the query prefix) and the ten passages (with the document prefix) of every
   * prefix variant and returns each variant's score. The vectors are normalized, so a dot product is the similarity.
   */
  async function scoreEmbeddings(
    loaded: { embed(texts: string[]): Promise<number[][]> },
    variants: Array<{ queryPrefix: string; documentPrefix: string }>,
    checkLength: boolean,
  ): Promise<{ dimensions: number; scores: Array<ReturnType<typeof rankScores>> }> {
    const count = CALIBRATION_PAIRS.length;
    const dot = (left: number[], right: number[]) => left.reduce((sum, value, index) => sum + value * right[index], 0);
    let dimensions = 0;
    const scores: Array<ReturnType<typeof rankScores>> = [];
    for (const variant of variants) {
      const vectors = await loaded.embed([
        ...CALIBRATION_PAIRS.map((pair) => `${variant.queryPrefix}${pair.question}`),
        ...CALIBRATION_PAIRS.map((pair) => `${variant.documentPrefix}${pair.passage}`),
      ]);
      dimensions = vectors[0]?.length ?? 0;
      if (vectors.length !== count * 2) throw new Error("The test embedding gave no usable vectors.");
      for (const vector of vectors) {
        if (!vector || vector.length !== dimensions || dimensions === 0 || !vector.every(Number.isFinite)) {
          throw new Error("The test embedding gave no usable vectors.");
        }
        if (checkLength) {
          const norm = Math.hypot(...vector);
          if (Math.abs(norm - 1) > 0.01) throw new Error(`The test embedding is not normalized (length ${norm.toFixed(3)}).`);
        }
      }
      scores.push(rankScores(Array.from({ length: count }, (_, q) => Array.from({ length: count }, (_, p) => dot(vectors[q], vectors[count + p])))));
    }
    return { dimensions, scores };
  }

  async function testEmbeddingModel(record: LocalModelRecord, signal: AbortSignal, tracker: ProgressTracker): Promise<EmbeddingTestResult> {
    const stored = embeddingSpecFromRecord(record);
    const variants = [{ queryPrefix: stored.queryPrefix, documentPrefix: stored.documentPrefix }];
    // Prefixes documented by the model (its files) or typed by the admin are kept: ten questions must not override
    // them. Only guessed ones (model family, default) are tried without.
    const prefixesKnown = record.suggestionsFrom === "model files" || record.suggestionsFrom === "original model files" || record.suggestionsFrom === "admin";
    if (!prefixesKnown && (stored.queryPrefix !== "" || stored.documentPrefix !== "")) variants.push({ queryPrefix: "", documentPrefix: "" });
    const poolings: EmbeddingPooling[] = [stored.pooling, ...TUNABLE_POOLINGS.filter((pooling) => pooling !== stored.pooling)];

    type Candidate = { pooling: EmbeddingPooling; variant: (typeof variants)[number]; hitAt1: number; mrr: number };
    const candidates: Candidate[] = [];
    let dimensions = 0;
    for (const [index, pooling] of poolings.entries()) {
      if (signal.aborted) throw new Error("The download was cancelled.");
      if (index > 0) tracker.testing(index + 1, poolings.length);
      // The files are cached after the first load; the loads after it only change the pooling.
      let loaded: Awaited<ReturnType<BuiltinModelLoader>>;
      try {
        loaded = await withinDeadline((deps.embeddingLoader ?? loadBuiltinModelInWorker)({ ...stored, pooling }, deps.cacheDir, { threads: deps.threads, signal, onProgress: tracker.report }), signal);
      } catch (error) {
        if (index === 0) throw error;
        continue;
      }
      if (index === 0) tracker.testing(1, poolings.length);
      try {
        const result = await scoreEmbeddings(loaded, variants, index === 0);
        if (index === 0) dimensions = result.dimensions;
        else if (result.dimensions !== dimensions) continue;
        result.scores.forEach((score, v) => candidates.push({ pooling, variant: variants[v], ...score }));
      } catch (error) {
        // The stored pooling must produce vectors; another one that cannot is just not a candidate.
        if (index === 0) throw error;
      } finally {
        await loaded.close?.();
      }
    }

    const baseline = candidates[0];
    // Strictly better wins; on a tie the earlier candidate (the stored pooling, the stored prefixes) stays.
    let best = baseline;
    for (const candidate of candidates.slice(1)) if (candidate.mrr > best.mrr + 1e-9) best = candidate;
    const noKnowledge = record.suggestionsFrom === "default";
    const switchTo = best !== baseline && (noKnowledge ? best.mrr > baseline.mrr + 1e-9 : best.mrr - baseline.mrr >= TUNING_MARGIN - 1e-9);
    const chosen = switchTo ? best : baseline;

    const total = CALIBRATION_PAIRS.length;
    const found = (hitAt1: number) => Math.round(hitAt1 * total);
    const notes: string[] = [];
    const patch: EmbeddingTestResult["patch"] = { testHitAt1: chosen.hitAt1 };
    if (switchTo) {
      patch.pooling = chosen.pooling;
      patch.queryPrefix = chosen.variant.queryPrefix;
      patch.documentPrefix = chosen.variant.documentPrefix;
      const changes: string[] = [];
      if (chosen.pooling !== baseline.pooling) changes.push(`Pooling changed from ${poolingName(baseline.pooling)} to ${poolingName(chosen.pooling)}`);
      if (chosen.variant !== baseline.variant) changes.push(changes.length > 0 ? "the prefixes were removed" : "Prefixes removed");
      notes.push(`${changes.join(" and ")} after the test (found the right passage first for ${found(baseline.hitAt1)}/${total} → ${found(chosen.hitAt1)}/${total} questions).`);
    }
    if (chosen.hitAt1 < LOW_SCORE) {
      notes.push(`Low test score: it found the right passage first for ${found(chosen.hitAt1)}/${total} questions; it may not suit this kind of search.`);
    }
    patch.note = notes.length > 0 ? notes.join(" ") : null;
    return { dimensions, patch };
  }

  async function testRerankModel(record: LocalModelRecord, signal: AbortSignal, tracker: ProgressTracker): Promise<Pick<LocalModelStatePatch, "testHitAt1" | "note">> {
    const spec = rerankSpecFromRecord(record);
    const loaded = await withinDeadline((deps.rerankLoader ?? loadRerankModelInWorker)(spec, deps.cacheDir, { threads: deps.threads, signal, onProgress: tracker.report }), signal);
    tracker.testing();
    try {
      const passages = CALIBRATION_PAIRS.map((pair) => pair.passage);
      const similarity: number[][] = [];
      for (const pair of CALIBRATION_PAIRS) {
        const scores = await loaded.score(pair.question, passages);
        if (scores.length !== passages.length || !scores.every(Number.isFinite)) throw new Error("The test scoring gave no usable scores.");
        similarity.push(scores);
      }
      const { hitAt1 } = rankScores(similarity);
      const note = hitAt1 < LOW_SCORE
        ? `Low test score: it found the right passage first for ${Math.round(hitAt1 * passages.length)}/${passages.length} questions; it may not suit this kind of search.`
        : null;
      return { testHitAt1: hitAt1, note };
    } finally {
      await loaded.close?.();
    }
  }

  return {
    async check(model: string, kind: LocalModelRecord["kind"]): Promise<LocalModelCheck> {
      return assertNotListed(model).then(() => checkHubModel(model, kind, { fetch: deps.fetch }));
    },

    async add(input: LocalModelAddInput, createdBy: string | null): Promise<LocalModelRecord> {
      await assertNotListed(input.model);
      const checked = await checkHubModel(input.model, input.kind, { fetch: deps.fetch });
      try {
        await assertDiskSpaceForBuiltinModel({ id: checked.model, requiredFiles: checked.files, approxDownloadMb: checked.sizeMb }, deps.cacheDir);
      } catch (error) {
        throw new HttpError(507, "NOT_ENOUGH_DISK_SPACE", error instanceof Error ? error.message : String(error));
      }
      const embedding = input.kind === "embedding";
      // Settings the admin changed no longer come from the check.
      const overridden = embedding && (
        (input.pooling !== undefined && input.pooling !== checked.pooling)
        || (input.queryPrefix !== undefined && input.queryPrefix !== checked.queryPrefix)
        || (input.documentPrefix !== undefined && input.documentPrefix !== checked.documentPrefix)
      );
      // Two adds of the same model at once: the second insert hits the primary key.
      const record = await deps.store.insertLocalModel({
        id: checked.model,
        kind: input.kind,
        dtype: checked.dtype,
        pooling: embedding ? input.pooling ?? checked.pooling ?? "mean" : null,
        queryPrefix: embedding ? input.queryPrefix ?? checked.queryPrefix : "",
        documentPrefix: embedding ? input.documentPrefix ?? checked.documentPrefix : "",
        maxLength: checked.maxLength,
        files: checked.files,
        sizeMb: checked.sizeMb,
        license: checked.license,
        suggestionsFrom: embedding ? (overridden ? "admin" : checked.suggestionsFrom) : null,
        createdBy,
      }, now()).catch((error: unknown) => {
        if (String((error as { code?: unknown })?.code ?? "").startsWith("SQLITE_CONSTRAINT")) {
          throw new HttpError(409, "RETRIEVAL_MODEL_EXISTS", `${input.model} is already in the list.`);
        }
        throw error;
      });
      await refreshCatalog();
      void prepare(record);
      return record;
    },

    async retry(id: string): Promise<LocalModelRecord> {
      const record = await requireAdded(id);
      if (record.state !== "failed") {
        throw new HttpError(409, "RETRIEVAL_MODEL_STATE_CONFLICT", `${id} is ${record.state}; only a failed model can be tried again.`);
      }
      const updated = await deps.store.updateLocalModelState(id, { state: "downloading", error: null, testHitAt1: null, note: null }, now());
      if (!updated) throw new HttpError(404, "RETRIEVAL_MODEL_NOT_FOUND", `No retrieval model ${id} was added.`);
      await refreshCatalog();
      void prepare(updated);
      return updated;
    },

    async remove(id: string): Promise<void> {
      const record = await requireAdded(id);
      const uses = await deps.store.listLocalModelUses(id);
      if (uses.length > 0) {
        throw new HttpError(409, "RETRIEVAL_MODEL_IN_USE", `${id} is used by ${uses.length} collection${uses.length === 1 ? "" : "s"}; choose another model there first.`, { usedBy: uses });
      }
      // Removing a downloading model cancels the download first (the loader stops, the partial files go below).
      if (record.state === "downloading") {
        cancellers.get(id)?.abort();
        await running.get(id);
      }
      const folder = modelFolder(deps.cacheDir, id);
      await deps.store.deleteLocalModel(id);
      await refreshCatalog();
      if (record.kind === "embedding") await forgetBuiltinModel(id, deps.cacheDir);
      else await forgetRerankModel(id, deps.cacheDir);
      removeModelFolder(folder);
    },

    async list(catalog: Array<Pick<LocalModelListEntry, "id" | "kind" | "dtype" | "sizeMb" | "license" | "pooling" | "queryPrefix" | "documentPrefix" | "dimensions">>): Promise<LocalModelListEntry[]> {
      const records = await deps.store.listLocalModels();
      const entries: LocalModelListEntry[] = [
        ...catalog.map((model) => ({ ...model, source: "catalog" as const, state: "ready" as const, error: null, testHitAt1: null, note: null, createdBy: null, createdAt: null, usedBy: [] as LocalModelUse[], progress: null })),
        ...records.map((record) => ({
          id: record.id,
          kind: record.kind,
          source: "added" as const,
          dtype: record.dtype,
          sizeMb: record.sizeMb,
          license: record.license,
          state: record.state,
          error: record.error,
          pooling: record.pooling,
          queryPrefix: record.queryPrefix,
          documentPrefix: record.documentPrefix,
          dimensions: record.dimensions,
          testHitAt1: record.testHitAt1,
          note: record.note,
          createdBy: record.createdBy,
          createdAt: record.createdAt,
          usedBy: [] as LocalModelUse[],
          progress: record.state === "downloading" ? trackers.get(record.id)?.snapshot() ?? null : null,
        })),
      ];
      for (const entry of entries) entry.usedBy = await deps.store.listLocalModelUses(entry.id);
      return entries;
    },

    /** At start: models whose download was interrupted by a restart are prepared again. */
    async resumeInterrupted(): Promise<void> {
      const records = await refreshCatalog();
      for (const record of records) if (record.state === "downloading") void prepare(record);
    },

    /** Resolves when every background preparation has finished (tests). */
    async settled(): Promise<void> {
      while (running.size > 0) await Promise.all([...running.values()]);
    },
  };
}

function poolingName(pooling: EmbeddingPooling): string {
  return pooling.replace("_", " ");
}

/** The folder of a model in the cache, models/<owner>/<name>; refuses any path that would leave the cache folder. */
export function modelFolder(cacheDir: string, id: string): string {
  const root = path.resolve(cacheDir);
  const folder = path.resolve(root, ...id.split("/"));
  const relative = path.relative(root, folder);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || relative.split(path.sep).length !== 2) {
    throw new HttpError(400, "RETRIEVAL_MODEL_NOT_SUPPORTED", `Refusing to remove ${folder}: it is not a model folder under ${root}.`);
  }
  return folder;
}

/** Removes a model folder (from modelFolder) and its owner folder once that is empty. */
export function removeModelFolder(folder: string): void {
  fs.rmSync(folder, { recursive: true, force: true });
  // The owner folder goes too once it is empty.
  const owner = path.dirname(folder);
  try {
    if (fs.readdirSync(owner).length === 0) fs.rmdirSync(owner);
  } catch {
    // Already gone or not empty.
  }
}
