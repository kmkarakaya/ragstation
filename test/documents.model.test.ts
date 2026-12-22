import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { buildCollectionIndexState, parseCollectionIndexSnapshot } from "../src/collections/indexState.js";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import type { CollectionRegistry, RagCollection } from "../src/collections/types.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { collectionFolder } from "../src/documents/collectionFiles.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { SUPPORTED_EXTENSIONS } from "../src/ingestion/pipeline.js";
import { recommendedActionFor } from "../src/readiness.js";
import { DEFAULT_OCR_LANGUAGES } from "../src/ocr/settings.js";
import {
  buildCreateCollectionInput,
  buildCreateValidationDraft,
  buildUpdateValidationDraft,
  validateCollectionDraft,
} from "../src/http/collectionValidation.js";
import { writeCollectionFiles } from "./helpers/collections.js";

const context = { tenantId: "default", userId: "tester", requestId: "req-1" };

// No network: Chroma and the embedding are reported healthy.
const healthChecks = {
  checkChromaHealth: async () => ({ ok: true, latencyMs: 0, details: { reachable: true } }),
  checkEmbeddingTarget: async () => ({
    provider: "builtin" as const,
    model: DEFAULT_BUILTIN_EMBEDDING_MODEL,
    configured: true,
    supported: true,
    downloaded: true,
    approxDownloadMb: 0,
    ok: true,
    latencyMs: 0,
  }),
} as any;

describe("document management model", () => {
  let projectRoot: string;
  let runtimeConfig: ResolvedConfig;
  let registry: CollectionRegistry;

  beforeEach(async () => {
    projectRoot = await mkdtemp(path.join(os.tmpdir(), "ragstation-docs-model-"));
    runtimeConfig = {
      ...config,
      projectRoot,
      registryPath: path.join(projectRoot, "data", "registry.sqlite"),
      uploadsDir: path.join(projectRoot, "data", "collections"),
      embedding: { ...config.embedding },
    };
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
  });

  afterEach(async () => {
    await rm(projectRoot, { recursive: true, force: true });
  });

  async function createCollection(): Promise<RagCollection> {
    return registry.createCollection(context, buildCreateCollectionInput({ displayName: "My docs" }, runtimeConfig));
  }

  it("keeps a collection's documents in its own folder, worked out from its id and never stored", async () => {
    const collection = await createCollection();
    assert.equal(collectionFolder(runtimeConfig, collection.id), path.join(runtimeConfig.uploadsDir, collection.id));
    assert.equal("sourcePath" in collection, false);
    assert.equal("sourceKind" in collection, false);
    assert.equal(collection.documentsChanged, false);

    // An id can never lead outside the uploads root.
    for (const id of ["..", "../x", "a/b", "", "."]) {
      assert.throws(() => collectionFolder(runtimeConfig, id), /does not name a folder/, JSON.stringify(id));
    }
  });

  it("marks documents as changed until the next index job succeeds", async () => {
    const collection = await createCollection();
    await registry.markDocumentsChanged(context, collection.id);
    const changed = await registry.getVisibleCollection(context, collection.id);
    assert.equal(changed?.documentsChanged, true);
    assert.equal(changed?.indexState?.documentsChanged, true);

    const queued = await registry.beginIndexJob(context, collection.id);
    const running = await registry.markIndexJobRunning(queued.id);
    await registry.createPhysicalCollectionRecord({
      name: running.targetPhysicalCollection,
      tenantId: context.tenantId,
      collectionId: collection.id,
      version: running.targetVersion,
      storeConfiguration: running.targetStoreConfiguration,
    });
    await registry.completeIndexJob(running.id, {
      activePhysicalCollection: running.targetPhysicalCollection,
      activeVersion: running.targetVersion,
      documentCount: 1,
      chunkCount: 1,
      retentionMs: 1000,
    });

    const indexed = await registry.getVisibleCollection(context, collection.id);
    assert.equal(indexed?.documentsChanged, false);
    assert.equal(indexed?.indexState?.status, "synced");
  });

  it("reports changed documents as re-index required even when the settings are unchanged", () => {
    const collection = {
      distanceMetric: "l2" as const,
      chunkSize: 500,
      chunkOverlap: 200,
      embeddingProvider: "builtin" as const,
      embeddingModel: "m",
      activePhysicalCollection: "rag_x_v1",
    };
    const snapshot = { ...collection, embeddingServiceId: null };
    delete (snapshot as Partial<typeof snapshot>).activePhysicalCollection;

    const synced = buildCollectionIndexState({ ...collection, documentsChanged: false }, snapshot);
    assert.equal(synced.status, "synced");
    const changed = buildCollectionIndexState({ ...collection, documentsChanged: true }, snapshot);
    assert.equal(changed.status, "reindex_required");
    assert.equal(changed.reindexRequired, true);
    assert.equal(changed.documentsChanged, true);
    assert.match(changed.note, /Documents changed since the last index/);
  });

  it("reads an index snapshot from before collections stopped reading folders without asking for a re-index", () => {
    const collection = {
      distanceMetric: "l2" as const,
      chunkSize: 500,
      chunkOverlap: 200,
      embeddingProvider: "builtin" as const,
      embeddingModel: "m",
      activePhysicalCollection: "rag_x_v1",
    };
    const oldSnapshot = { sourcePath: "data", distanceMetric: "l2", chunkSize: 500, chunkOverlap: 200, embeddingProvider: "builtin", embeddingModel: "m" };
    const state = buildCollectionIndexState(collection, parseCollectionIndexSnapshot(oldSnapshot));
    assert.equal(state.status, "synced");
    assert.deepEqual(state.changedFields, []);
  });

  it("keeps the languages an existing collection reads when the default of a new one changes", () => {
    // A collection indexed before the default gained `tur`: its snapshot names its own list.
    const indexed = {
      distanceMetric: "l2" as const,
      chunkSize: 500,
      chunkOverlap: 200,
      embeddingProvider: "builtin" as const,
      embeddingModel: "m",
      activePhysicalCollection: "rag_x_v1",
      ocr: true,
      ocrLanguages: ["eng"],
    };
    const state = buildCollectionIndexState(indexed, parseCollectionIndexSnapshot({ ...indexed, ocrLanguages: ["eng"] }));
    assert.equal(state.status, "synced");
    assert.deepEqual(state.changedFields, []);
    // A stored value that names no languages (a registry from before the ocr_languages column) reads the list the
    // releases of that time meant, not the default a new collection gets today.
    const unnamed = parseCollectionIndexSnapshot({ ...indexed, ocrLanguages: undefined });
    assert.deepEqual(unnamed?.ocrLanguages, ["eng"]);
    const unnamedState = buildCollectionIndexState({ ...indexed, ocrLanguages: ["eng"] }, unnamed);
    assert.equal(unnamedState.status, "synced");
    assert.deepEqual(unnamedState.changedFields, []);
  });

  it("treats a stored OCR language list outside the current bounds as unknown settings instead of throwing", () => {
    const malformedSnapshot = {
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 200,
      embeddingProvider: "builtin",
      embeddingModel: "m",
      ocr: true,
      ocrLanguages: ["eng", "tur", "fra", "deu", "spa", "ita"],
    };
    assert.equal(parseCollectionIndexSnapshot(malformedSnapshot), null);
  });

  it("a create that names no hybridSearch takes the setting; a named value wins", () => {
    // A create that names no hybridSearch takes the setting; a named value wins; the weight is passed on as given.
    assert.equal(buildCreateCollectionInput({ displayName: "Plain" }, runtimeConfig).hybridSearch, runtimeConfig.collectionDefaults.hybridSearch);
    const hybridOn = { ...runtimeConfig, collectionDefaults: { ...runtimeConfig.collectionDefaults, hybridSearch: true } };
    assert.equal(buildCreateCollectionInput({ displayName: "Plain" }, hybridOn).hybridSearch, true);
    assert.equal(buildCreateCollectionInput({ displayName: "Plain", hybridSearch: false }, hybridOn).hybridSearch, false);
    assert.equal(buildCreateCollectionInput({ displayName: "Plain", keywordWeight: 2 }, hybridOn).keywordWeight, 2);
  });

  it("a create that names no neighbourPassages takes the setting; a named value wins", () => {
    assert.equal(buildCreateCollectionInput({ displayName: "Plain" }, runtimeConfig).neighbourPassages, runtimeConfig.collectionDefaults.neighbourPassages);
    const neighboursOn = { ...runtimeConfig, collectionDefaults: { ...runtimeConfig.collectionDefaults, neighbourPassages: true } };
    assert.equal(buildCreateCollectionInput({ displayName: "Plain" }, neighboursOn).neighbourPassages, true);
    assert.equal(buildCreateCollectionInput({ displayName: "Plain", neighbourPassages: false }, neighboursOn).neighbourPassages, false);
    assert.equal(buildCreateCollectionInput({ displayName: "Plain", neighbourWindow: 2 }, neighboursOn).neighbourWindow, 2);
  });

  it("on create, the hybrid search fields are immediate like the rerank fields", async () => {
    const draft = buildCreateValidationDraft(buildCreateCollectionInput({ displayName: "Hybrid", hybridSearch: true, keywordWeight: 2, chunkSize: 800 }, runtimeConfig));
    const result = await validateCollectionDraft(draft, runtimeConfig, undefined, undefined, healthChecks);
    assert.ok(result.impact.immediateFields.includes("hybridSearch"));
    assert.ok(result.impact.immediateFields.includes("keywordWeight"));
    assert.ok(!result.impact.reindexFields.includes("hybridSearch"));
    assert.ok(!result.impact.reindexFields.includes("keywordWeight"));
    assert.ok(result.impact.reindexFields.includes("chunkSize"));
  });

  it("defaults OCR off with the default languages, and classifies OCR changes by whether OCR is active", async () => {
    const input = buildCreateCollectionInput({ displayName: "OCR" }, runtimeConfig);
    assert.equal(input.ocr, false);
    assert.deepEqual(input.ocrLanguages, [...DEFAULT_OCR_LANGUAGES]);

    const collection = await createCollection();
    const offLanguages = await validateCollectionDraft(
      buildUpdateValidationDraft(collection, { ocrLanguages: ["tur"] }),
      runtimeConfig,
      registry,
      context,
      healthChecks,
    );
    assert.deepEqual(offLanguages.impact.reindexFields, [], "inactive languages do not shape the index yet");

    // A list that differs from the one the collection already holds (the default it was created with).
    const turningOn = await validateCollectionDraft(
      buildUpdateValidationDraft(collection, { ocr: true, ocrLanguages: ["tur", "eng", "fra"] }),
      runtimeConfig,
      registry,
      context,
      healthChecks,
    );
    assert.ok(turningOn.impact.reindexFields.includes("ocr"));
    assert.ok(turningOn.impact.reindexFields.includes("ocrLanguages"));

    await registry.updateCollection(context, collection.id, { ocr: true, ocrLanguages: ["eng"] });
    const activeLanguageChange = await validateCollectionDraft(
      buildUpdateValidationDraft({ ...collection, ocr: true, ocrLanguages: ["eng"] }, { ocrLanguages: ["tur"] }),
      runtimeConfig,
      registry,
      context,
      healthChecks,
    );
    assert.deepEqual(activeLanguageChange.impact.reindexFields, ["ocrLanguages"]);
  });

  it("defaults and classifies the JSON record mapping as an index-shaping setting", async () => {
    const input = buildCreateCollectionInput({ displayName: "JSON" }, runtimeConfig);
    assert.deepEqual(input.jsonMapping, { textField: "text", idField: "id", metadataFields: null });

    const collection = await createCollection();
    const changed = await validateCollectionDraft(
      buildUpdateValidationDraft(collection, { jsonMapping: { textField: "body", idField: "key", metadataFields: ["category"] } }),
      runtimeConfig,
      registry,
      context,
      healthChecks,
    );
    assert.deepEqual(changed.impact.reindexFields, ["jsonMapping"]);

    const normalizedSame = await validateCollectionDraft(
      buildUpdateValidationDraft(collection, { jsonMapping: { textField: "text", idField: "id", metadataFields: null } }),
      runtimeConfig,
      registry,
      context,
      healthChecks,
    );
    assert.deepEqual(normalizedSame.impact.reindexFields, []);

    const created = await validateCollectionDraft(buildCreateValidationDraft(input), runtimeConfig, undefined, undefined, healthChecks);
    assert.ok(created.impact.reindexFields.includes("jsonMapping"), "on create it is part of the index that will be built");
  });

  it("on create, the neighbouring passages fields are immediate, not reindex", async () => {
    const draft = buildCreateValidationDraft(buildCreateCollectionInput({ displayName: "Neighbours", neighbourPassages: true, neighbourWindow: 2, chunkSize: 800 }, runtimeConfig));
    const result = await validateCollectionDraft(draft, runtimeConfig, undefined, undefined, healthChecks);
    assert.ok(result.impact.immediateFields.includes("neighbourPassages"));
    assert.ok(result.impact.immediateFields.includes("neighbourWindow"));
    assert.ok(!result.impact.reindexFields.includes("neighbourPassages"));
    assert.ok(!result.impact.reindexFields.includes("neighbourWindow"));
    assert.ok(result.impact.reindexFields.includes("chunkSize"));
  });

  it("does not block creating a collection, blocks re-indexing it while it has no documents, and lets it once it has", async () => {
    const createDraft = buildCreateValidationDraft(buildCreateCollectionInput({ displayName: "Empty" }, runtimeConfig));
    const created = await validateCollectionDraft(createDraft, runtimeConfig, undefined, undefined, healthChecks);
    assert.deepEqual(created.blockers, []);

    const collection = await createCollection();
    const validateReindex = () => validateCollectionDraft(buildUpdateValidationDraft(collection, {}), runtimeConfig, registry, context, healthChecks);

    // No folder yet (nothing uploaded): no documents, with the upload advice.
    const empty = await validateReindex();
    assert.deepEqual(empty.blockers.map((issue) => issue.code), ["NO_INDEXABLE_DOCUMENTS"]);
    assert.match(empty.blockers[0].recommendedAction ?? "", /Upload documents/);

    await writeCollectionFiles(runtimeConfig, collection.id, { "guide.md": "# Guide\nSome text." });
    const ready = await validateReindex();
    assert.deepEqual(ready.blockers, []);
  });

  it("lets index settings be saved before documents are uploaded, with a warning", async () => {
    const collection = await createCollection();
    const result = await validateCollectionDraft(
      buildUpdateValidationDraft(collection, { chunkSize: 800 }),
      runtimeConfig,
      registry,
      context,
      healthChecks,
    );
    assert.deepEqual(result.blockers, []);
    assert.deepEqual(result.warnings.map((issue) => issue.code), ["NO_INDEXABLE_DOCUMENTS"]);
    assert.equal(result.impact.reindexRequired, true);
  });

  it("names every format the server reads in the advice to upload documents", () => {
    const action = recommendedActionFor("NO_INDEXABLE_DOCUMENTS", runtimeConfig) ?? "";
    assert.match(action, /Upload documents/);
    // One list, one home: the advice is built from FILE_FORMATS, so a new format is named without editing this.
    for (const extension of SUPPORTED_EXTENSIONS) {
      assert.ok(action.includes(extension), `the advice names ${extension}`);
    }
  });
});
