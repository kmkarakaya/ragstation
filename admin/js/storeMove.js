// Moving a collection to another vector database: when a save is a move, what the move costs and the words the
// panel shows for it. Pure (no DOM), so tests import it.
// The server does the work: PATCH vectorStoreId records the wish, the next re-index builds the index in the wanted
// store (it copies the stored vectors when it can), searches read the old index until the swap, and the old index is
// deleted in its own store after the retention time.

const STORE_FIELD = "vectorStoreId";
/** The validation warning for an active index that cannot be read now although its store is installed. */
const SOURCE_UNREADABLE = "COLLECTION_ACTIVE_PHYSICAL_UNREADABLE";

/**
 * The settings that apply only at the next re-index: the panel's own list. The editor's note uses it, and a save
 * counts its fields next to the server's answer (planStoreMove).
 */
export const REINDEX_FIELDS = ["sourceFolder", "chunkSize", "chunkOverlap", "distanceMetric", "embeddingProvider", "embeddingServiceId", "embeddingModel", STORE_FIELD];

function storeList(stores) {
    return Array.isArray(stores) ? stores.filter((store) => typeof store?.id === "string") : [];
}

function isInstalled(stores, id) {
    return storeList(stores).some((store) => store.id === id);
}

/** A store's name: its label among the installed stores (GET /v1/admin/server-info vectorStores), else its id. */
export function storeLabel(stores, id) {
    if (!id) return "";
    return storeList(stores).find((store) => store.id === id)?.label || id;
}

/** The store that holds the collection's active index; null when the collection was never indexed. */
export function activeStoreId(collection) {
    if (!collection || collection.indexState?.status === "no_active_index") return null;
    return collection.activeVectorStoreId || null;
}

/**
 * How the editor shows its "Vector Database" section: "hidden", "choice" (the select) or "single" (the name of the
 * only installed store and a hint how to get another one).
 * A new collection has a choice only with two or more stores. An existing one always shows where it is; a saved
 * store that is not installed any more stays a choice, so the collection can be moved off it.
 * `storesKnown`: the installed stores were loaded (until then nothing is shown).
 */
export function storeFieldMode({ editing, storesKnown = true, stores, wantedId }) {
    const count = storeList(stores).length;
    if (!editing) return count > 1 ? "choice" : "hidden";
    if (!storesKnown) return "hidden";
    return count === 1 && isInstalled(stores, wantedId) ? "single" : "choice";
}

/** The text under the select. */
export function storeChoiceHint({ editing, stores, wantedId }) {
    if (!editing) {
        return "Where this collection's index is stored. Changing it later needs a re-index, which copies the stored vectors over (nothing is embedded again).";
    }
    if (wantedId && !isInstalled(stores, wantedId)) {
        return `${wantedId} is not installed on this server any more. Choose an installed database and save to move this collection there.`;
    }
    return "Where this collection's index is stored. To move the collection, choose another database and save; searches use the current index until the move is finished.";
}

/**
 * The hint under the only installed store: how to get another one. `link` is the part that opens the Settings view
 * (null for a role that cannot install).
 */
export function singleStoreHint(canManageSettings) {
    return canManageSettings
        ? { before: "Install another database under ", link: "Settings > Databases and models", after: " to move this collection there." }
        : { before: "An admin can install another database (Settings > Databases and models); then this collection can be moved there.", link: null, after: "" };
}

/**
 * Why the collection waits for a re-index apart from its store, in words; [] when the store is the only reason
 * (or nothing waits). From the index state the server reports: nothing is compared here.
 */
export function otherReindexReasons(indexState) {
    if (!indexState || typeof indexState !== "object") return [];
    const words = [];
    const fields = Array.isArray(indexState.changedFields) ? indexState.changedFields : [];
    if (fields.some((field) => field !== STORE_FIELD)) words.push("changed settings");
    const reasons = Array.isArray(indexState.reasons) ? indexState.reasons : [];
    if (reasons.includes("documents_changed") || indexState.documentsChanged === true) words.push("changed documents");
    if (reasons.includes("reading_improved")) words.push("an improved way of reading documents");
    // A reason this panel does not know yet: it still is another reason.
    if (reasons.some((reason) => !["settings_changed", "documents_changed", "reading_improved"].includes(reason))) words.push("other changes");
    return words;
}

/** "after 60 minutes", or where the time is set when the panel does not know it. */
function retentionWords(retentionMinutes) {
    return Number.isFinite(retentionMinutes) && retentionMinutes > 0
        ? `after ${retentionMinutes} minute${retentionMinutes === 1 ? "" : "s"}`
        : "after the retention time (Settings > Housekeeping)";
}

/**
 * The fields of a save that apply only at the next re-index: the server's answer (`serverFields`, the validation's
 * `impact.reindexFields`) and the panel's own list for the fields in the payload. Both count, because the server's
 * list leaves some out (the source folder); an update payload holds only changed fields, so nothing false is added.
 */
function saveReindexFields(payload, serverFields) {
    const own = REINDEX_FIELDS.filter((field) => payload?.[field] !== undefined);
    return [...new Set([...(Array.isArray(serverFields) ? serverFields : []), ...own])];
}

/**
 * What saving `payload` (the PATCH body) means for where the collection's index is.
 * null: not a move, save as usual (no other store in the payload, never indexed, or the wanted store is the one the
 * active index is in: a pending move that is taken back). Otherwise the dialog to ask with before the save
 * (`title`, `message`, `option`: the "Start now" checkbox, null when it cannot start now) and the toasts after it.
 *
 * `kind`:
 * - "copy": the re-index copies the stored vectors (only changed files are embedded).
 * - "rebuild": new vectors are needed anyway, because this save also changes such a setting (`reindexFields`, the
 *   server's validation `impact.reindexFields`, together with the REINDEX_FIELDS in the payload) or the collection
 *   waits for a re-index for another reason already.
 * - "source_unreadable": the store of the active index is installed, but the index cannot be read now (`warnings`,
 *   the validation's warnings, carry COLLECTION_ACTIVE_PHYSICAL_UNREADABLE): neither searched nor copied while
 *   that lasts.
 * - "source_missing": the store of the active index is not installed, so it can be neither searched nor copied.
 *
 * `canReindex`: the role may start a re-index. `jobActive`: an index job of this collection is queued or running.
 * `retentionMinutes`: the setting retiredIndexRetentionMinutes when the panel knows it.
 */
export function planStoreMove({ collection, payload, stores, reindexFields = [], warnings = [], canReindex = false, jobActive = false, retentionMinutes = null }) {
    const targetId = payload?.[STORE_FIELD];
    const sourceId = activeStoreId(collection);
    if (!targetId || !sourceId || targetId === sourceId) return null;

    const source = storeLabel(stores, sourceId);
    const target = storeLabel(stores, targetId);
    const saveNeedsVectors = saveReindexFields(payload, reindexFields).some((field) => field !== STORE_FIELD);
    const waiting = otherReindexReasons(collection.indexState);
    const sourceUnreadable = (Array.isArray(warnings) ? warnings : []).some((issue) => issue?.code === SOURCE_UNREADABLE);
    const kind = !isInstalled(stores, sourceId)
        ? "source_missing"
        : sourceUnreadable
            ? "source_unreadable"
            : saveNeedsVectors || waiting.length > 0 ? "rebuild" : "copy";
    const deleted = `Then the old index in ${source} is deleted ${retentionWords(retentionMinutes)}.`;

    const sentences = [];
    if (kind === "source_missing") {
        sentences.push(
            `While ${source} is not installed on this server, its index can be neither searched nor copied.`,
            `The index is rebuilt in ${target}: the files are read and embedded again.`,
            "The collection can be searched again when that is finished.",
        );
    } else if (kind === "source_unreadable") {
        // The old index cannot be deleted while its store does not answer: no "after N minutes" promise here.
        sentences.push(
            `The index in ${source} cannot be read now, so it can be neither searched nor copied.`,
            `If that is still so when the move starts, the index is rebuilt in ${target}: the files are read and embedded again.`,
            "The collection can be searched again when that is finished.",
            `After the move, the old index is deleted when ${source} can be read again, at the earliest ${retentionWords(retentionMinutes)}.`,
        );
    } else if (kind === "rebuild") {
        sentences.push(
            saveNeedsVectors
                ? "This save also changes settings that need new vectors."
                : `This collection already waits for a re-index (${waiting.join(", ")}).`,
            `The index is rebuilt in ${target}: the files are read and embedded again (the server copies only what it can still use).`,
            `Searches use the index in ${source} until it is ready.`,
            deleted,
        );
    } else {
        sentences.push(
            `The index is built in ${target} from what is stored in ${source}: the stored vectors are copied, nothing is embedded again, except files that changed since the last index.`,
            "If the server cannot copy them (for example an index made by an older version), it reads and embeds the files again.",
            `Searches keep using ${source} until it is finished.`,
            deleted,
        );
    }

    const canStartNow = canReindex && !jobActive;
    if (!canReindex) sentences.push("The move happens at the next re-index: your role cannot start one.");
    else if (jobActive) sentences.push("The move happens at the next re-index: an index job of this collection is active now.");

    return {
        kind,
        sourceId,
        targetId,
        source,
        target,
        canStartNow,
        title: `Move "${collection.displayName || collection.id}" to ${target}?`,
        message: sentences.join(" "),
        confirmLabel: "Save",
        option: canStartNow
            ? { label: "Start now", hint: "Unticked: the choice is saved and the collection moves at its next re-index.", checked: true }
            : null,
        startedToast: kind === "source_missing"
            ? `Rebuilding the index in ${target} started. You can keep working; a message appears when it is finished.`
            : kind === "source_unreadable"
                ? `Moving to ${target} started. You can keep working; a message appears when it is finished.`
                : `Moving to ${target} started. Searches use ${source} until it is finished; a message appears then.`,
        savedToast: `Saved. The collection moves to ${target} at its next re-index.`,
    };
}

/**
 * The toast for a save after which nothing waits for a re-index although the server's validation said one is
 * required (`impact`; it compares with the settings saved before, not with those of the index): a setting was put
 * back to the value the index was built with, most often a pending move that is taken back.
 * null in every other case: the usual words are true then.
 * `collection`: the collection as loaded again after the save. `payload`: the PATCH body.
 */
export function savedWithoutReindexToast({ impact, collection, payload, stores }) {
    if (impact?.reindexRequired !== true || collection?.indexState?.reindexRequired !== false) return null;
    const storeId = payload?.[STORE_FIELD];
    return storeId && storeId === activeStoreId(collection)
        ? `Saved. The collection stays in ${storeLabel(stores, storeId)}.`
        : "Collection saved. The index already matches these settings.";
}

/**
 * The index state card's title and text while a collection moves or waits to move; null in every other case (the
 * card keeps its usual words).
 * `activeJob`: the collection's queued or running job ({ targetVectorStoreId }, from GET /v1/admin/jobs/:id), or
 * null when no job is active. A job whose store is not known yet is not called a move.
 * `storesKnown`: the installed stores were loaded. Until then no store is called "not installed" (the usual words,
 * with ids instead of labels).
 */
export function storeMoveCard({ collection, activeJob = null, stores, storesKnown = true }) {
    const sourceId = activeStoreId(collection);
    if (!sourceId) return null;
    const source = storeLabel(stores, sourceId);
    const sourceInstalled = !storesKnown || isInstalled(stores, sourceId);

    if (activeJob) {
        const targetId = activeJob.targetVectorStoreId;
        if (!targetId || targetId === sourceId) return null;
        return {
            state: "moving",
            title: `Moving to ${storeLabel(stores, targetId)}`,
            summary: sourceInstalled
                ? `Searches use the index in ${source} until it is finished.`
                : `${source} is not installed, so the collection cannot be searched until it is finished.`,
        };
    }

    const indexState = collection.indexState;
    if (indexState?.status !== "reindex_required") return null;
    const fields = Array.isArray(indexState.changedFields) ? indexState.changedFields : [];
    if (!fields.includes(STORE_FIELD) || otherReindexReasons(indexState).length > 0) return null;
    const targetId = collection.vectorStoreId || indexState.desiredSnapshot?.[STORE_FIELD];
    if (!targetId || targetId === sourceId) return null;
    const target = storeLabel(stores, targetId);
    return {
        state: "waiting",
        title: `Move to ${target} not started`,
        summary: sourceInstalled
            ? `Searches use the index in ${source}. Re-index to copy it to ${target}.`
            : `${source} is not installed, so the collection cannot be searched. Re-index to rebuild its index in ${target}.`,
    };
}

/**
 * The message for a finished job that moved its collection: the job succeeded and built in another store than the
 * one the index was in while the job ran (`sourceStoreId`). null when it did not move it, or that is not known.
 */
export function movedToast({ job, sourceStoreId, collectionName, stores }) {
    const targetId = job?.targetVectorStoreId;
    if (job?.status !== "succeeded" || !sourceStoreId || !targetId || targetId === sourceStoreId) return null;
    return `Moved to ${storeLabel(stores, targetId)}: ${collectionName}. Searches use it now.`;
}
