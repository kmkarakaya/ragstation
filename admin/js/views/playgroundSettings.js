import { adminCollectionUrl, adminMutationRequest } from "../api.js";
import { canAdminAction } from "../auth.js";
import { appendChildren, createEl, formatValidationFieldLabel, setButtonLoading, showErrorToast, showToast } from "../dom.js";
import { state } from "../state.js";
import { loadAdminCollectionDetail, loadCollections, mergeCollectionIntoState } from "./collections.js";
import { hasValidationBlockers, validateCollectionOnServer } from "./editor.js";

/**
 * Trying search settings in the Try it tab: the fields below mirror the trial overrides of
 * POST /v1/admin/collections/:id/try — the same keys, the same meaning as an evaluation run's overrides, so what
 * is tried here is what an evaluation measures. A field left "as the collection" is not sent at all; the others
 * ride on the next retrieve run only. Saving is a separate, explicit act: the values set here become the
 * collection's own settings through the collection update every editor save uses, never through the try itself.
 *
 * The form is retrieve-only, like the K field: a query-mode try is not part of the API, so the row hides in
 * Query mode instead of suggesting the values would shape the answer.
 */

function fieldShell(key, label) {
    const wrap = createEl("div", "");
    const lab = createEl("label", "mb-1 block text-xs font-bold uppercase text-slate-500", label);
    lab.htmlFor = `pgSetting-${key}`;
    wrap.appendChild(lab);
    return wrap;
}

function triStateField(key) {
    const wrap = fieldShell(key, formatValidationFieldLabel(key));
    const select = createEl("select", "w-full rounded-lg border border-slate-200 p-2 text-sm");
    select.id = `pgSetting-${key}`;
    select.setAttribute("data-override-key", key);
    for (const [value, text] of [["as", "As the collection"], ["on", "On"], ["off", "Off"]]) {
        const option = createEl("option", "", text);
        option.value = value;
        select.appendChild(option);
    }
    wrap.appendChild(select);
    return wrap;
}

function numberField(key, { min, max, step } = {}) {
    const wrap = fieldShell(key, formatValidationFieldLabel(key));
    const input = createEl("input", "w-full rounded-lg border border-slate-200 p-2 text-sm");
    input.type = "number";
    input.id = `pgSetting-${key}`;
    input.placeholder = "As the collection";
    input.setAttribute("data-override-key", key);
    if (min !== undefined) input.min = String(min);
    if (max !== undefined) input.max = String(max);
    if (step !== undefined) input.step = String(step);
    wrap.appendChild(input);
    return wrap;
}

function rerankModelField() {
    const wrap = fieldShell("rerankModel", formatValidationFieldLabel("rerankModel"));
    const select = createEl("select", "w-full rounded-lg border border-slate-200 p-2 text-sm");
    select.id = "pgSetting-rerankModel";
    select.setAttribute("data-override-key", "rerankModel");
    const as = createEl("option", "", "As the collection");
    as.value = "as";
    select.appendChild(as);
    const off = createEl("option", "", "Off (no reranker)");
    off.value = "off";
    select.appendChild(off);
    // The same list the collection editor offers: GET /v1/admin/models, no copy in the panel. A model that is
    // not downloaded is the server's 422, not a hidden option here: the trial error says why.
    for (const model of state.modelDiscovery?.rerankModels ?? []) {
        const option = createEl("option", "", model.id);
        option.value = model.id;
        select.appendChild(option);
    }
    wrap.appendChild(select);
    return wrap;
}

/** Builds the form once; the limits come from GET /v1/admin/server-info, never hard-coded. */
export function renderPlaygroundSettingsForm() {
    const form = document.getElementById("pgSettingsForm");
    if (!form || form.childElementCount > 0) return;
    const reranking = state.serverInfo?.reranking;
    const hybrid = state.serverInfo?.hybridSearch;
    const mmr = state.serverInfo?.mmr;
    appendChildren(form, [
        triStateField("hybridSearch"),
        numberField("keywordWeight", { min: hybrid?.minKeywordWeight, max: hybrid?.maxKeywordWeight, step: "any" }),
        rerankModelField(),
        numberField("rerankCandidates", { min: reranking?.minCandidates, max: reranking?.maxCandidates, step: 1 }),
        numberField("rerankMinScore", { min: 0, max: 1, step: "any" }),
        triStateField("mmr"),
        numberField("mmrLambda", { min: mmr?.minLambda, max: mmr?.maxLambda, step: "any" }),
        numberField("retrievalK", { min: 1, step: 1 }),
        numberField("retrievalDistanceThreshold", { min: 0, step: "any" }),
    ]);
}

function readForm() {
    const readings = {};
    document.querySelectorAll("#pgSettingsForm [data-override-key]").forEach((input) => {
        readings[input.getAttribute("data-override-key")] = input.value;
    });
    return readings;
}

/**
 * The trial payload for the try endpoint, from the form's raw readings: only the keys the user actually set.
 * "As the collection" and an empty number are absent keys (the collection's own value), "off" of a tri-state is
 * a real false, and the reranker's "off" is an explicit null — the same reading an evaluation run's overrides
 * get, so a trial and a measured run cannot drift apart in meaning.
 */
export function readingsToOverrides(readings) {
    const overrides = {};
    const boolKey = (key) => {
        if (readings[key] === "on") overrides[key] = true;
        else if (readings[key] === "off") overrides[key] = false;
    };
    boolKey("hybridSearch");
    boolKey("mmr");
    for (const key of ["keywordWeight", "rerankCandidates", "rerankMinScore", "mmrLambda", "retrievalK", "retrievalDistanceThreshold"]) {
        const value = readings[key];
        if (value === "" || value === null || value === undefined) continue;
        const number = Number(value);
        if (Number.isFinite(number)) overrides[key] = number;
    }
    if (readings.rerankModel === "off") overrides.rerankModel = null;
    else if (typeof readings.rerankModel === "string" && readings.rerankModel !== "" && readings.rerankModel !== "as") {
        overrides.rerankModel = readings.rerankModel;
    }
    return overrides;
}

/** The trial payload of the form as it stands; empty when every field is left as the collection. */
export function playgroundTrialOverrides() {
    return readingsToOverrides(readForm());
}

/** Every field back to "as the collection" — after a save, when the trial values are the collection's own. */
export function resetPlaygroundSettings() {
    document.querySelectorAll("#pgSettingsForm [data-override-key]").forEach((input) => {
        if (input.tagName === "SELECT") input.value = "as";
        else input.value = "";
    });
    syncPlaygroundSettingsSummary();
}

/** The summary line in the closed row, and what the save button may do, from the current readings. */
export function syncPlaygroundSettingsSummary() {
    const count = Object.keys(playgroundTrialOverrides()).length;
    const summary = document.getElementById("pgSettingsSummary");
    if (summary) {
        summary.textContent = count === 0 ? "as the collection" : `${count} being tried`;
        summary.classList.toggle("font-bold", count > 0);
        summary.classList.toggle("text-indigo-700", count > 0);
    }
    const button = document.getElementById("btnPgSaveSettings");
    const hint = document.getElementById("pgSettingsSaveHint");
    if (button) {
        const maySave = canAdminAction("updateCollection");
        button.disabled = count === 0 || !maySave;
        button.title = !maySave
            ? "Your role cannot change collections."
            : count === 0
                ? "Set a value first — fields left as the collection are not written."
                : "Write the values set here as the collection's settings.";
        if (hint) hint.textContent = !maySave ? "Your role cannot change collections." : "";
    }
}

/** Retrieve-only, like the K field: the row hides in Query mode (its values stay, for switching back). */
export function syncPlaygroundSettingsMode() {
    const details = document.getElementById("pgSettingsDetails");
    details?.classList.toggle("hidden", state.playgroundMode !== "retrieve");
}

/**
 * The explicit save: the trial values become the collection's settings through the update path the editor uses —
 * validated on the server first, then PATCHed, then the form returns to "as the collection" because what it
 * held is now what the collection holds. Fields left as the collection are not in the payload, so a save never
 * rewrites what the user did not try.
 */
export async function savePlaygroundSettings() {
    const collection = state.selectedCollection;
    if (!collection) return;
    const overrides = playgroundTrialOverrides();
    if (Object.keys(overrides).length === 0) return;
    if (!canAdminAction("updateCollection")) {
        showToast("Your role cannot change collections.", "error");
        return;
    }
    const errorSlot = document.getElementById("pgSettingsError");
    if (errorSlot) errorSlot.textContent = "";
    const button = document.getElementById("btnPgSaveSettings");
    setButtonLoading(button, true, "Saving...");
    try {
        const validation = await validateCollectionOnServer("update", collection.id, { ...overrides });
        if (hasValidationBlockers(validation)) {
            const message = validation.blockers.map((blocker) => blocker.message || blocker).join(" ");
            if (errorSlot) errorSlot.textContent = message;
            else showToast(message, "error");
            return;
        }
        await adminMutationRequest(adminCollectionUrl(collection.id), { method: "PATCH", body: JSON.stringify({ ...overrides }) });
        // The collection object in state carries the old values until it is refreshed — the same merge the
        // editor's save does, so the settings tab and the inspector head read what was just written.
        const refreshed = await loadAdminCollectionDetail(collection.id);
        if (refreshed) state.selectedCollection = mergeCollectionIntoState(refreshed);
        await loadCollections();
        resetPlaygroundSettings();
        showToast("Settings saved to the collection.", "success");
    } catch (error) {
        showErrorToast(error, "Failed to save the settings");
    } finally {
        setButtonLoading(button, false);
    }
}

export function setupPlaygroundSettings() {
    renderPlaygroundSettingsForm();
    syncPlaygroundSettingsMode();
    syncPlaygroundSettingsSummary();
    document.getElementById("pgSettingsForm")?.addEventListener("input", () => syncPlaygroundSettingsSummary());
    document.getElementById("pgSettingsForm")?.addEventListener("change", () => syncPlaygroundSettingsSummary());
    document.getElementById("btnPgSaveSettings")?.addEventListener("click", () => void savePlaygroundSettings());
}
