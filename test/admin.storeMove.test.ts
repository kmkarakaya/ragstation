import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

type Store = { id: string; label?: string };
type Collection = Record<string, unknown>;
type MovePlan = {
  kind: "copy" | "rebuild" | "source_unreadable" | "source_missing";
  sourceId: string;
  targetId: string;
  canStartNow: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  option: { label: string; hint: string; checked: boolean } | null;
  startedToast: string;
  savedToast: string;
};
type PlanInput = {
  collection: Collection;
  payload: Record<string, unknown>;
  stores: Store[];
  reindexFields?: string[];
  warnings?: Array<{ code: string; message?: string }>;
  canReindex?: boolean;
  jobActive?: boolean;
  retentionMinutes?: number | null;
};
type Card = { state: "moving" | "waiting"; title: string; summary: string };

// The panel module is plain browser JavaScript without types; loaded by URL so the test type-check does not need them.
const panelModule = pathToFileURL(path.resolve(process.cwd(), "admin", "js", "storeMove.js")).href;
const { REINDEX_FIELDS, activeStoreId, movedToast, otherReindexReasons, planStoreMove, savedWithoutReindexToast, singleStoreHint, storeChoiceHint, storeFieldMode, storeLabel, storeMoveCard } = (await import(panelModule)) as {
  REINDEX_FIELDS: string[];
  activeStoreId: (collection: Collection | null | undefined) => string | null;
  movedToast: (input: { job: Record<string, unknown> | null; sourceStoreId?: string | null; collectionName: string; stores?: Store[] }) => string | null;
  otherReindexReasons: (indexState: unknown) => string[];
  planStoreMove: (input: PlanInput) => MovePlan | null;
  savedWithoutReindexToast: (input: { impact: unknown; collection: Collection | null | undefined; payload: Record<string, unknown>; stores?: Store[] }) => string | null;
  singleStoreHint: (canManageSettings: boolean) => { before: string; link: string | null; after: string };
  storeChoiceHint: (input: { editing: boolean; stores: Store[]; wantedId: string }) => string;
  storeFieldMode: (input: { editing: boolean; storesKnown?: boolean; stores: Store[]; wantedId: string }) => "hidden" | "choice" | "single";
  storeLabel: (stores: Store[] | undefined, id: string | null | undefined) => string;
  storeMoveCard: (input: { collection: Collection; activeJob?: { targetVectorStoreId?: string | null } | null; stores: Store[]; storesKnown?: boolean }) => Card | null;
};

const CHROMA: Store = { id: "chroma", label: "Chroma" };
const QDRANT: Store = { id: "qdrant", label: "Qdrant" };
const BOTH = [CHROMA, QDRANT];

// Collections as GET /v1/admin/collections/:id gives them (the fields this module reads).
const synced = { status: "synced", reindexRequired: false, changedFields: [], reasons: [], documentsChanged: false };
const indexedInChroma = (extra: Collection = {}): Collection => ({
  id: "c1",
  displayName: "Handbook",
  status: "ready",
  vectorStoreId: "chroma",
  activeVectorStoreId: "chroma",
  activePhysicalCollection: "c1__v1",
  indexState: synced,
  ...extra,
});
const neverIndexed: Collection = {
  id: "c2",
  displayName: "Empty",
  status: "draft",
  vectorStoreId: "chroma",
  indexState: { status: "no_active_index", reindexRequired: true, changedFields: ["vectorStoreId", "chunkSize"], reasons: ["no_active_index"] },
};
const waitsForMove = (extra: Collection = {}): Collection => indexedInChroma({
  vectorStoreId: "qdrant",
  indexState: {
    status: "reindex_required",
    reindexRequired: true,
    changedFields: ["vectorStoreId"],
    reasons: ["settings_changed"],
    documentsChanged: false,
    activeSnapshot: { vectorStoreId: "chroma" },
    desiredSnapshot: { vectorStoreId: "qdrant" },
  },
  ...extra,
});

const plan = (input: Partial<PlanInput> = {}): MovePlan | null => planStoreMove({
  collection: indexedInChroma(),
  payload: { vectorStoreId: "qdrant" },
  stores: BOTH,
  reindexFields: ["vectorStoreId"],
  canReindex: true,
  jobActive: false,
  retentionMinutes: 60,
  ...input,
});

describe("vector database names", () => {
  it("uses the label of an installed store, else the id", () => {
    assert.equal(storeLabel(BOTH, "qdrant"), "Qdrant");
    assert.equal(storeLabel(BOTH, "milvus"), "milvus");
    assert.equal(storeLabel(undefined, "milvus"), "milvus");
    assert.equal(storeLabel(BOTH, ""), "");
  });

  it("knows the store of the active index only when there is one", () => {
    assert.equal(activeStoreId(indexedInChroma()), "chroma");
    assert.equal(activeStoreId(neverIndexed), null);
    assert.equal(activeStoreId({ ...neverIndexed, activeVectorStoreId: null }), null);
    assert.equal(activeStoreId(null), null);
  });
});

describe("the Vector Database section of the collection form", () => {
  it("creating: only shown when there is a choice", () => {
    assert.equal(storeFieldMode({ editing: false, stores: [CHROMA], wantedId: "chroma" }), "hidden");
    assert.equal(storeFieldMode({ editing: false, stores: [], wantedId: "" }), "hidden");
    assert.equal(storeFieldMode({ editing: false, stores: BOTH, wantedId: "chroma" }), "choice");
  });

  it("editing: always shown, as the store's name when it is the only installed one", () => {
    assert.equal(storeFieldMode({ editing: true, stores: BOTH, wantedId: "chroma" }), "choice");
    assert.equal(storeFieldMode({ editing: true, stores: [CHROMA], wantedId: "chroma" }), "single");
  });

  it("editing: a saved store that is not installed any more stays a choice, also with one installed store", () => {
    assert.equal(storeFieldMode({ editing: true, stores: [CHROMA], wantedId: "qdrant" }), "choice");
    assert.equal(storeFieldMode({ editing: true, stores: [], wantedId: "qdrant" }), "choice");
  });

  it("editing: nothing is shown before the installed stores are known", () => {
    assert.equal(storeFieldMode({ editing: true, storesKnown: false, stores: [], wantedId: "chroma" }), "hidden");
  });

  it("says how to get another database, with a link to Settings only for a role that can install", () => {
    const admin = singleStoreHint(true);
    assert.equal(`${admin.before}${admin.link}${admin.after}`, "Install another database under Settings > Databases and models to move this collection there.");
    assert.equal(admin.link, "Settings > Databases and models");
    const other = singleStoreHint(false);
    assert.equal(other.link, null);
    assert.equal(`${other.before}${other.after}`, "An admin can install another database (Settings > Databases and models); then this collection can be moved there.");
  });

  it("explains the select: for a new collection, for a move, and for a store that is gone", () => {
    assert.match(storeChoiceHint({ editing: false, stores: BOTH, wantedId: "chroma" }), /Changing it later needs a re-index/);
    assert.match(storeChoiceHint({ editing: true, stores: BOTH, wantedId: "chroma" }), /choose another database and save/);
    assert.equal(
      storeChoiceHint({ editing: true, stores: [CHROMA], wantedId: "qdrant" }),
      "qdrant is not installed on this server any more. Choose an installed database and save to move this collection there.",
    );
  });
});

describe("saving another vector database", () => {
  it("is not a move without another store, without an index, or back to the store of the active index", () => {
    assert.equal(plan({ payload: { displayName: "New name" } }), null);
    assert.equal(plan({ collection: neverIndexed, payload: { vectorStoreId: "qdrant" } }), null);
    // A pending move that is taken back: wanted Qdrant, index still in Chroma, the save chooses Chroma again.
    assert.equal(plan({ collection: waitsForMove(), payload: { vectorStoreId: "chroma" } }), null);
  });

  it("asks before a plain move: the vectors are copied, searches stay on the old store, the old index is deleted later", () => {
    const move = plan();
    assert.ok(move);
    assert.equal(move.kind, "copy");
    assert.equal(move.title, 'Move "Handbook" to Qdrant?');
    assert.equal(move.confirmLabel, "Save");
    assert.equal(
      move.message,
      "The index is built in Qdrant from what is stored in Chroma: the stored vectors are copied, nothing is embedded again, except files that changed since the last index. "
        + "If the server cannot copy them (for example an index made by an older version), it reads and embeds the files again. "
        + "Searches keep using Chroma until it is finished. "
        + "Then the old index in Chroma is deleted after 60 minutes.",
    );
    assert.deepEqual(move.option, { label: "Start now", hint: "Unticked: the choice is saved and the collection moves at its next re-index.", checked: true });
    assert.equal(move.canStartNow, true);
    assert.equal(move.startedToast, "Moving to Qdrant started. Searches use Chroma until it is finished; a message appears then.");
    assert.equal(move.savedToast, "Saved. The collection moves to Qdrant at its next re-index.");
  });

  it("names where the retention time is set when the panel does not know it", () => {
    for (const retentionMinutes of [null, undefined, Number.NaN]) {
      assert.match(plan({ retentionMinutes })!.message, /Then the old index in Chroma is deleted after the retention time \(Settings > Housekeeping\)\.$/);
    }
    assert.match(plan({ retentionMinutes: 5 })!.message, /deleted after 5 minutes\.$/);
    assert.match(plan({ retentionMinutes: 1 })!.message, /deleted after 1 minute\.$/);
  });

  it("does not promise copying when the same save changes a setting that needs new vectors", () => {
    for (const field of ["chunkSize", "chunkOverlap", "distanceMetric", "embeddingProvider", "embeddingServiceId", "embeddingModel", "sourceFolder"]) {
      const move = plan({ payload: { vectorStoreId: "qdrant", [field]: "x" }, reindexFields: [field, "vectorStoreId"] });
      assert.ok(move);
      assert.equal(move.kind, "rebuild", field);
      assert.doesNotMatch(move.message, /nothing is embedded again|vectors are copied/);
      assert.equal(
        move.message,
        "This save also changes settings that need new vectors. "
          + "The index is rebuilt in Qdrant: the files are read and embedded again (the server copies only what it can still use). "
          + "Searches use the index in Chroma until it is ready. "
          + "Then the old index in Chroma is deleted after 60 minutes.",
      );
      assert.equal(move.option?.checked, true);
    }
    // Settings that apply at once (the server lists no re-index field for them) leave it a plain copy.
    assert.equal(plan({ payload: { vectorStoreId: "qdrant", retrievalK: 8 }, reindexFields: ["vectorStoreId"] })!.kind, "copy");
  });

  it("counts the panel's own list too: the server's answer leaves the source folder out", () => {
    // What the server answers for a save of another folder and another store: only the store.
    const move = plan({ payload: { sourceFolder: "team/other", vectorStoreId: "qdrant" }, reindexFields: ["vectorStoreId"] });
    assert.ok(move);
    assert.equal(move.kind, "rebuild");
    assert.ok(move.message.startsWith("This save also changes settings that need new vectors. The index is rebuilt in Qdrant:"), move.message);
    assert.doesNotMatch(move.message, /nothing is embedded again|vectors are copied/);

    // Every setting of the panel's list that is in the payload counts, whatever the server lists (or when it lists nothing).
    assert.deepEqual(REINDEX_FIELDS, ["sourceFolder", "chunkSize", "chunkOverlap", "distanceMetric", "embeddingProvider", "embeddingServiceId", "embeddingModel", "vectorStoreId"]);
    for (const field of REINDEX_FIELDS.filter((name) => name !== "vectorStoreId")) {
      for (const reindexFields of [["vectorStoreId"], [], undefined]) {
        assert.equal(plan({ payload: { vectorStoreId: "qdrant", [field]: "x" }, reindexFields })!.kind, "rebuild", field);
      }
    }
    // The server's answer counts alone as well: a setting the panel's list does not know.
    assert.equal(plan({ payload: { vectorStoreId: "qdrant", somethingNew: 1 }, reindexFields: ["somethingNew", "vectorStoreId"] })!.kind, "rebuild");
    // A payload holds only changed fields: without one of them it stays a plain copy.
    assert.equal(plan({ payload: { vectorStoreId: "qdrant", displayName: "New name" }, reindexFields: ["vectorStoreId"] })!.kind, "copy");
    assert.equal(plan({ payload: { vectorStoreId: "qdrant" }, reindexFields: undefined })!.kind, "copy");
  });

  it("does not promise copying when the collection waits for a re-index for another reason", () => {
    const state = (extra: Record<string, unknown>) => ({ status: "reindex_required", reindexRequired: true, changedFields: [], reasons: [], ...extra });
    const cases: Array<[Record<string, unknown>, string]> = [
      [state({ changedFields: ["chunkSize"], reasons: ["settings_changed"] }), "changed settings"],
      [state({ reasons: ["documents_changed"], documentsChanged: true }), "changed documents"],
      [state({ reasons: ["reading_improved"] }), "an improved way of reading documents"],
      [state({ changedFields: ["embeddingModel"], reasons: ["settings_changed", "documents_changed"] }), "changed settings, changed documents"],
      [state({ reasons: ["something_new"] }), "other changes"],
    ];
    for (const [indexState, words] of cases) {
      const move = plan({ collection: indexedInChroma({ indexState }) });
      assert.ok(move);
      assert.equal(move.kind, "rebuild", words);
      assert.ok(move.message.startsWith(`This collection already waits for a re-index (${words}). The index is rebuilt in Qdrant: the files are read and embedded again`), move.message);
      assert.match(move.message, /Searches use the index in Chroma until it is ready\./);
      assert.doesNotMatch(move.message, /nothing is embedded again/);
    }
  });

  it("stays a plain move while the store is the only thing that waits (a second move before the first ran)", () => {
    const milvus: Store = { id: "milvus", label: "Milvus" };
    const move = plan({ collection: waitsForMove(), payload: { vectorStoreId: "milvus" }, stores: [...BOTH, milvus] });
    assert.ok(move);
    assert.equal(move.kind, "copy");
    assert.equal(move.sourceId, "chroma");
    assert.match(move.message, /^The index is built in Milvus from what is stored in Chroma:/);
    assert.deepEqual(otherReindexReasons(waitsForMove().indexState), []);
    assert.deepEqual(otherReindexReasons(null), []);
  });

  it("has no checkbox and says the move waits when the role cannot re-index or a job is active", () => {
    const viewerLike = plan({ canReindex: false });
    assert.ok(viewerLike);
    assert.equal(viewerLike.option, null);
    assert.equal(viewerLike.canStartNow, false);
    assert.match(viewerLike.message, /The move happens at the next re-index: your role cannot start one\.$/);

    const busy = plan({ jobActive: true });
    assert.ok(busy);
    assert.equal(busy.option, null);
    assert.match(busy.message, /The move happens at the next re-index: an index job of this collection is active now\.$/);
    // The rest of the message is the same as with the checkbox.
    assert.ok(busy.message.startsWith(plan()!.message));
  });

  it("promises neither copying nor searching when the store of the active index is not installed any more", () => {
    // The collection was indexed in Qdrant; only Chroma is installed now.
    const collection = indexedInChroma({ vectorStoreId: "qdrant", activeVectorStoreId: "qdrant" });
    const move = plan({ collection, payload: { vectorStoreId: "chroma" }, stores: [CHROMA] });
    assert.ok(move);
    assert.equal(move.kind, "source_missing");
    assert.equal(move.title, 'Move "Handbook" to Chroma?');
    assert.equal(
      move.message,
      "While qdrant is not installed on this server, its index can be neither searched nor copied. "
        + "The index is rebuilt in Chroma: the files are read and embedded again. "
        + "The collection can be searched again when that is finished.",
    );
    assert.equal(move.startedToast, "Rebuilding the index in Chroma started. You can keep working; a message appears when it is finished.");
    assert.equal(move.option?.label, "Start now");
  });

  it("promises neither copying nor searching while the index of an installed store cannot be read", () => {
    const warnings = [{ code: "COLLECTION_ACTIVE_PHYSICAL_UNREADABLE", message: "Active physical collection c1__v1 is not readable." }];
    const move = plan({ warnings });
    assert.ok(move);
    assert.equal(move.kind, "source_unreadable");
    assert.equal(move.title, 'Move "Handbook" to Qdrant?');
    assert.equal(
      move.message,
      "The index in Chroma cannot be read now, so it can be neither searched nor copied. "
        + "If that is still so when the move starts, the index is rebuilt in Qdrant: the files are read and embedded again. "
        + "The collection can be searched again when that is finished. "
        + "After the move, the old index is deleted when Chroma can be read again, at the earliest after 60 minutes.",
    );
    assert.doesNotMatch(move.message, /vectors are copied|nothing is embedded again|Searches (keep using|use)|Then the old index/);
    // The toast does not say that searches use the old store either.
    assert.equal(move.startedToast, "Moving to Qdrant started. You can keep working; a message appears when it is finished.");
    assert.equal(move.savedToast, "Saved. The collection moves to Qdrant at its next re-index.");
    assert.deepEqual(move.option, { label: "Start now", hint: "Unticked: the choice is saved and the collection moves at its next re-index.", checked: true });
    assert.match(plan({ warnings, retentionMinutes: null })!.message, /at the earliest after the retention time \(Settings > Housekeeping\)\.$/);

    // It goes before the other reasons for a rebuild: their sentences say that searches use the old index.
    assert.equal(plan({ warnings, payload: { vectorStoreId: "qdrant", chunkSize: 500 }, reindexFields: ["chunkSize", "vectorStoreId"] })!.kind, "source_unreadable");
    const waits = { status: "reindex_required", reindexRequired: true, changedFields: [], reasons: ["documents_changed"], documentsChanged: true };
    assert.equal(plan({ warnings, collection: indexedInChroma({ indexState: waits }) })!.kind, "source_unreadable");
    // The sentences about a role or an active job follow as usual.
    assert.match(plan({ warnings, canReindex: false })!.message, /at the earliest after 60 minutes\. The move happens at the next re-index: your role cannot start one\.$/);
    assert.equal(plan({ warnings, canReindex: false })!.option, null);

    // A store that is not installed has its own words, and other warnings change nothing.
    const gone = indexedInChroma({ vectorStoreId: "qdrant", activeVectorStoreId: "qdrant" });
    assert.equal(plan({ warnings, collection: gone, payload: { vectorStoreId: "chroma" }, stores: [CHROMA] })!.kind, "source_missing");
    assert.equal(plan({ warnings: [{ code: "EMBEDDING_PROVIDER_UNREACHABLE" }] })!.kind, "copy");
    assert.equal(plan({ warnings: [] })!.kind, "copy");
    assert.equal(plan({ warnings: undefined })!.kind, "copy");
  });

  it("names the collection by its id when it has no name", () => {
    assert.equal(plan({ collection: indexedInChroma({ displayName: "" }) })!.title, 'Move "c1" to Qdrant?');
  });
});

describe("a save after which nothing waits for a re-index", () => {
  // The validation of the save compares with the settings saved before: it says a re-index is required.
  const impact = { reindexRequired: true, reindexFields: ["vectorStoreId"], immediateFields: [] };

  it("says the collection stays where it is when a pending move is taken back", () => {
    // Saved: wanted Qdrant, index in Chroma. The save chose Chroma again; loaded again, the collection is in sync.
    const collection = indexedInChroma();
    assert.equal(
      savedWithoutReindexToast({ impact, collection, payload: { vectorStoreId: "chroma" }, stores: BOTH }),
      "Saved. The collection stays in Chroma.",
    );
    assert.equal(
      savedWithoutReindexToast({ impact, collection, payload: { vectorStoreId: "chroma", displayName: "New name" }, stores: [] }),
      "Saved. The collection stays in chroma.",
    );
  });

  it("says the index already matches when another setting was put back", () => {
    assert.equal(
      savedWithoutReindexToast({ impact: { ...impact, reindexFields: ["chunkSize"] }, collection: indexedInChroma(), payload: { chunkSize: 1000 }, stores: BOTH }),
      "Collection saved. The index already matches these settings.",
    );
  });

  it("leaves the usual words when a re-index is needed, when none was announced, or when the state is not known", () => {
    // A move that was saved: the collection waits for it.
    assert.equal(savedWithoutReindexToast({ impact, collection: waitsForMove(), payload: { vectorStoreId: "qdrant" }, stores: BOTH }), null);
    // Back to the store of the index, but something else still waits.
    const stillWaits = indexedInChroma({ indexState: { status: "reindex_required", reindexRequired: true, changedFields: ["chunkSize"], reasons: ["settings_changed"] } });
    assert.equal(savedWithoutReindexToast({ impact, collection: stillWaits, payload: { vectorStoreId: "chroma" }, stores: BOTH }), null);
    // The validation did not say that a re-index is required.
    for (const quiet of [{ reindexRequired: false, reindexFields: [], immediateFields: ["displayName"] }, null, undefined]) {
      assert.equal(savedWithoutReindexToast({ impact: quiet, collection: indexedInChroma(), payload: { displayName: "New name" }, stores: BOTH }), null);
    }
    // Never indexed, or no index state from the server.
    assert.equal(savedWithoutReindexToast({ impact, collection: neverIndexed, payload: { vectorStoreId: "chroma" }, stores: BOTH }), null);
    assert.equal(savedWithoutReindexToast({ impact, collection: indexedInChroma({ indexState: undefined }), payload: { vectorStoreId: "chroma" }, stores: BOTH }), null);
    assert.equal(savedWithoutReindexToast({ impact, collection: null, payload: { vectorStoreId: "chroma" }, stores: BOTH }), null);
  });
});

describe("the index state card of a moving collection", () => {
  it("says Moving while the job that builds in another store is queued or running", () => {
    assert.deepEqual(storeMoveCard({ collection: waitsForMove({ status: "indexing" }), activeJob: { targetVectorStoreId: "qdrant" }, stores: BOTH }), {
      state: "moving",
      title: "Moving to Qdrant",
      summary: "Searches use the index in Chroma until it is finished.",
    });
  });

  it("keeps the usual words for a job in the same store, an unknown store or a first index", () => {
    assert.equal(storeMoveCard({ collection: indexedInChroma(), activeJob: { targetVectorStoreId: "chroma" }, stores: BOTH }), null);
    assert.equal(storeMoveCard({ collection: waitsForMove(), activeJob: { targetVectorStoreId: null }, stores: BOTH }), null);
    assert.equal(storeMoveCard({ collection: neverIndexed, activeJob: { targetVectorStoreId: "qdrant" }, stores: BOTH }), null);
  });

  it("says the move has not started while only the store waits for a re-index", () => {
    assert.deepEqual(storeMoveCard({ collection: waitsForMove(), stores: BOTH }), {
      state: "waiting",
      title: "Move to Qdrant not started",
      summary: "Searches use the index in Chroma. Re-index to copy it to Qdrant.",
    });
  });

  it("keeps the usual words when something else waits too, or nothing waits", () => {
    const base = waitsForMove().indexState as Record<string, unknown>;
    assert.equal(storeMoveCard({ collection: waitsForMove({ indexState: { ...base, changedFields: ["chunkSize", "vectorStoreId"] } }), stores: BOTH }), null);
    assert.equal(storeMoveCard({ collection: waitsForMove({ indexState: { ...base, reasons: ["settings_changed", "documents_changed"] } }), stores: BOTH }), null);
    assert.equal(storeMoveCard({ collection: indexedInChroma(), stores: BOTH }), null);
    assert.equal(storeMoveCard({ collection: neverIndexed, stores: BOTH }), null);
  });

  it("does not say searches use a store that is not installed", () => {
    const collection = waitsForMove({ vectorStoreId: "chroma", activeVectorStoreId: "qdrant" });
    assert.equal(
      storeMoveCard({ collection, stores: [CHROMA] })?.summary,
      "qdrant is not installed, so the collection cannot be searched. Re-index to rebuild its index in Chroma.",
    );
    assert.equal(
      storeMoveCard({ collection, activeJob: { targetVectorStoreId: "chroma" }, stores: [CHROMA] })?.summary,
      "qdrant is not installed, so the collection cannot be searched until it is finished.",
    );
  });
});

describe("the index state card while the installed stores are not loaded", () => {
  it("does not call a store not installed: the usual words, with ids for names", () => {
    assert.deepEqual(storeMoveCard({ collection: waitsForMove(), stores: [], storesKnown: false }), {
      state: "waiting",
      title: "Move to qdrant not started",
      summary: "Searches use the index in chroma. Re-index to copy it to qdrant.",
    });
    assert.deepEqual(storeMoveCard({ collection: waitsForMove({ status: "indexing" }), activeJob: { targetVectorStoreId: "qdrant" }, stores: [], storesKnown: false }), {
      state: "moving",
      title: "Moving to qdrant",
      summary: "Searches use the index in chroma until it is finished.",
    });
  });

  it("says so once they are loaded and the store is not among them (the default)", () => {
    for (const storesKnown of [true, undefined]) {
      assert.equal(
        storeMoveCard({ collection: waitsForMove(), stores: [], storesKnown })?.summary,
        "chroma is not installed, so the collection cannot be searched. Re-index to rebuild its index in qdrant.",
      );
    }
  });
});

describe("the message of a finished job", () => {
  const job = (extra: Record<string, unknown> = {}) => ({ id: "j1", status: "succeeded", targetVectorStoreId: "qdrant", ...extra });

  it("says the collection moved when the job built in another store than the index was in", () => {
    assert.equal(
      movedToast({ job: job(), sourceStoreId: "chroma", collectionName: "Handbook", stores: BOTH }),
      "Moved to Qdrant: Handbook. Searches use it now.",
    );
  });

  it("leaves the usual message for the same store, a first index, an unknown store, or a job that did not succeed", () => {
    assert.equal(movedToast({ job: job(), sourceStoreId: "qdrant", collectionName: "Handbook", stores: BOTH }), null);
    assert.equal(movedToast({ job: job(), sourceStoreId: null, collectionName: "Handbook", stores: BOTH }), null);
    assert.equal(movedToast({ job: job(), sourceStoreId: undefined, collectionName: "Handbook", stores: BOTH }), null);
    assert.equal(movedToast({ job: job({ targetVectorStoreId: undefined }), sourceStoreId: "chroma", collectionName: "Handbook", stores: BOTH }), null);
    assert.equal(movedToast({ job: job({ status: "failed" }), sourceStoreId: "chroma", collectionName: "Handbook", stores: BOTH }), null);
    assert.equal(movedToast({ job: job({ status: "cancelled" }), sourceStoreId: "chroma", collectionName: "Handbook", stores: BOTH }), null);
  });
});
