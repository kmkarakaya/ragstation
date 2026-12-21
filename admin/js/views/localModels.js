import { adminMutationRequest, apiRequest } from "../api.js";
import { canAdminAction } from "../auth.js";
import { confirmDialog } from "../dialog.js";
import { clearNode, createButton, createEl, setButtonLoading, showErrorToast, showToast } from "../dom.js";
import { API, state } from "../state.js";
import { disposeForm, guardNavigation, registerForm } from "../unsavedUi.js";

// Retrieval models (admins): the models that run inside the backend. A client of /v1/admin/retrieval-models: the catalog,
// the download status, who uses a model and what a check finds all come from the API.

export function emptyLocalModelsState() {
    return { loaded: false, loading: false, items: [], error: null, check: null, checking: false, adding: false };
}

/** A model id has one slash (owner/name); each part is encoded on its own so the slash stays a path separator. */
export function localModelUrl(id, action) {
    const base = `${API.admin}/retrieval-models`;
    if (id === undefined) return base;
    const path = String(id).split("/").map(encodeURIComponent).join("/");
    return `${base}/${path}${action ? `/${action}` : ""}`;
}

export function hasDownloadingLocalModel() {
    return state.localModels.items.some((model) => model.state === "downloading");
}

const lmEl = (id) => document.getElementById(id);

// The same pill as the model status in the collection editor (emerald when ready, amber while pending), red when failed.
const BADGE_BASE = "rounded-full px-2 py-1 text-[11px] font-bold uppercase tracking-wider";
const STATUS_BADGES = {
    ready: { text: "Available", className: `${BADGE_BASE} bg-emerald-100 text-emerald-700` },
    downloading: { text: "Downloading", className: `${BADGE_BASE} bg-amber-100 text-amber-700` },
    failed: { text: "Unavailable", className: `${BADGE_BASE} bg-red-100 text-red-700` },
};

export async function loadLocalModels({ quiet = false } = {}) {
    if (!canAdminAction("manageRetrievalModels")) return;
    const models = state.localModels;
    if (!quiet) {
        models.loading = true;
        renderLocalModels();
    }
    try {
        const data = await apiRequest(localModelUrl());
        const items = Array.isArray(data?.models) ? data.models : [];
        const changed = JSON.stringify(items) !== JSON.stringify(models.items);
        models.items = items;
        models.error = null;
        models.loaded = true;
        if (quiet && !changed) return;
    } catch (error) {
        models.error = error;
        if (!quiet) showErrorToast(error, "Failed to load the retrieval models");
    } finally {
        if (!quiet) models.loading = false;
        renderLocalModels();
    }
}

function usedByText(model) {
    const used = Array.isArray(model.usedBy) ? model.usedBy : [];
    const names = [...new Set(used.map((entry) => entry.displayName || entry.collectionId))];
    return names.length > 0 ? names.join(", ") : "—";
}

/** A thin bar and a line of text for a model being prepared, from the progress the list reports (`progress`). */
export function downloadProgressText(progress) {
    if (!progress) return "Starting…";
    if (progress.phase === "testing") {
        return progress.step && progress.steps ? `Testing settings ${progress.step}/${progress.steps}…` : "Testing…";
    }
    if (!(progress.downloadedMb > 0) || !(progress.totalMb > 0)) return "Starting…";
    const percent = Math.min(100, Math.round((progress.downloadedMb / progress.totalMb) * 100));
    return `Downloading ${Math.round(progress.downloadedMb)} / ${Math.round(progress.totalMb)} MB (${percent}%)`;
}

function createDownloadProgress(progress) {
    const box = createEl("div", "mt-2 max-w-xs");
    const percent = progress?.phase === "testing"
        ? 100
        : progress?.totalMb > 0 && progress.downloadedMb > 0 ? Math.min(100, (progress.downloadedMb / progress.totalMb) * 100) : null;
    const bar = createEl("div", "h-2 w-full overflow-hidden rounded-full bg-sky-100");
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-label", "Download progress");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    const fill = createEl("div", `h-full rounded-full bg-sky-500 transition-all ${percent === null || progress?.phase === "testing" ? "w-1/4 animate-pulse" : ""}`);
    if (percent !== null && progress?.phase !== "testing") {
        bar.setAttribute("aria-valuenow", String(Math.round(percent)));
        fill.style.width = `${Math.max(percent, 3)}%`;
    }
    bar.appendChild(fill);
    box.appendChild(bar);
    box.appendChild(createEl("p", "mt-1 text-xs text-slate-600", downloadProgressText(progress)));
    return box;
}

export function renderLocalModels() {
    const embeddingBody = lmEl("lmEmbeddingBody");
    const rerankBody = lmEl("lmRerankBody");
    if (!embeddingBody || !rerankBody) return;
    const models = state.localModels;
    const canManage = canAdminAction("manageRetrievalModels");

    // The intro names the models RAGStation installs by default, from the list (the panel keeps no copy of the catalog).
    for (const [id, kind] of [["lmDefaultEmbedding", "embedding"], ["lmDefaultReranker", "rerank"]]) {
        const shipped = models.items.find((model) => model.source === "catalog" && model.kind === kind);
        if (shipped) lmEl(id).textContent = shipped.id;
    }

    clearNode(embeddingBody);
    clearNode(rerankBody);
    if (models.loading && models.items.length === 0) {
        [embeddingBody, rerankBody].forEach((body) => body.appendChild(messageRow("Loading retrieval models...")));
        return;
    }

    // Two blocks, one per kind; the catalog model comes first in each, then the added ones (server order otherwise).
    const blocks = [
        { kind: "embedding", body: embeddingBody, empty: "No embedding models." },
        { kind: "rerank", body: rerankBody, empty: "No rerankers." },
    ];
    for (const { kind, body, empty } of blocks) {
        const items = models.items.filter((model) => (model.kind === "rerank" ? "rerank" : "embedding") === kind);
        const ordered = [...items.filter((model) => model.source === "catalog"), ...items.filter((model) => model.source !== "catalog")];
        if (ordered.length === 0) body.appendChild(messageRow(empty));
        ordered.forEach((model) => body.appendChild(createModelRow(model, canManage)));
    }
}

function messageRow(text) {
    const row = createEl("tr");
    const cell = createEl("td", "px-4 py-6 text-center text-slate-500 italic", text);
    cell.colSpan = 7;
    row.appendChild(cell);
    return row;
}

function createModelRow(model, canManage) {
    const row = createEl("tr", "hover:bg-slate-50");
    const nameCell = createEl("td", "px-4 py-3");
    nameCell.appendChild(createEl("p", "font-medium text-slate-800 break-all", model.id));
    nameCell.appendChild(createEl("p", "text-xs text-slate-500", model.source === "catalog" ? "Built-in catalog" : `Added by ${model.createdBy || "-"}`));
    row.appendChild(nameCell);
    row.appendChild(createEl("td", "px-4 py-3 text-slate-600", model.dtype || "-"));
    row.appendChild(createEl("td", "px-4 py-3 text-slate-600 whitespace-nowrap", Number.isFinite(model.sizeMb) ? `~${model.sizeMb} MB` : "-"));
    row.appendChild(createEl("td", "px-4 py-3 text-slate-600", model.license || "-"));

    const statusCell = createEl("td", "px-4 py-3");
    const testing = model.state === "downloading" && model.progress?.phase === "testing";
    const badge = testing
        ? { text: "Testing", className: STATUS_BADGES.downloading.className }
        : STATUS_BADGES[model.state] || { text: model.state || "unknown", className: `${BADGE_BASE} bg-slate-200 text-slate-600` };
    const statusBadge = createEl("span", badge.className, badge.text);
    if (model.state === "failed" && model.error) statusBadge.title = model.error;
    statusCell.appendChild(statusBadge);
    if (model.state === "downloading") statusCell.appendChild(createDownloadProgress(model.progress));
    if (model.state === "failed" && model.error) statusCell.appendChild(createEl("p", "mt-1 text-xs text-red-700 break-words max-w-xs", model.error));
    if (model.state === "ready" && Number.isFinite(model.testHitAt1)) {
        statusCell.appendChild(createEl("p", "mt-1 text-xs text-slate-600", `Test: ${Math.round(model.testHitAt1 * 10)}/10 found first`));
    }
    if (model.note) {
        const lowScore = model.note.startsWith("Low test score");
        statusCell.appendChild(createEl("p", `mt-1 text-xs break-words max-w-xs ${lowScore ? "text-amber-700" : "text-slate-500"}`, model.note));
    }
    row.appendChild(statusCell);

    row.appendChild(createEl("td", "px-4 py-3 text-slate-600", usedByText(model)));

    const actions = createEl("td", "px-4 py-3 text-right whitespace-nowrap space-x-3");
    if (model.source === "added" && canManage) {
        if (model.state === "failed") {
            const retryButton = createButton("Retry", "text-indigo-600 hover:text-indigo-800 text-xs font-bold", () => retryLocalModel(model, retryButton));
            actions.appendChild(retryButton);
        }
        const downloading = model.state === "downloading";
        actions.appendChild(createButton(downloading ? "Cancel" : "Remove", "text-red-500 hover:text-red-700 text-xs font-bold", () => removeLocalModel(model)));
    }
    row.appendChild(actions);
    return row;
}

async function retryLocalModel(model, button) {
    setButtonLoading(button, true, "Retrying...");
    try {
        await adminMutationRequest(localModelUrl(model.id, "retry"), { method: "POST" });
        showToast(`Downloading ${model.id}…`, "info");
        await loadLocalModels();
    } catch (error) {
        showErrorToast(error, "Retrying the download failed");
    } finally {
        setButtonLoading(button, false);
    }
}

async function removeLocalModel(model) {
    // On a downloading row the same DELETE cancels the download.
    const cancelling = model.state === "downloading";
    const confirmed = await confirmDialog({
        title: cancelling ? `Cancel the download of ${model.id} and remove it?` : `Remove the model "${model.id}"?`,
        message: cancelling ? "The download stops and the files downloaded so far are deleted. You can add it again later." : "Its files are deleted from the models folder. You can add it again later.",
        confirmLabel: cancelling ? "Cancel download" : "Remove",
        danger: true,
    });
    if (!confirmed) return;
    try {
        await adminMutationRequest(localModelUrl(model.id), { method: "DELETE" });
        showToast(cancelling ? "Download cancelled." : `Removed ${model.id}.`, "success");
        await loadLocalModels();
    } catch (error) {
        const users = Array.isArray(error?.details?.usedBy) ? error.details.usedBy : [];
        if (error?.code === "RETRIEVAL_MODEL_IN_USE" && users.length > 0) {
            const names = [...new Set(users.map((entry) => entry.displayName || entry.collectionId))];
            showToast(`${model.id} is used by: ${names.join(", ")}. Switch them to another model first.`, "error", { durationMs: 9000 });
            return;
        }
        showErrorToast(error, "Removing the model failed");
    }
}

// ---- The Add model form ----

/** The tracking of the Add model form while it is open (null when it is closed). */
let localModelTracker = null;

/** What the form holds now; the baseline of the unsaved-changes tracking. */
function readLocalModelForm() {
    return {
        model: lmEl("lmModelId").value,
        kind: lmEl("lmKind").value,
        pooling: lmEl("lmPooling").value,
        queryPrefix: lmEl("lmQueryPrefix").value,
        documentPrefix: lmEl("lmDocumentPrefix").value,
    };
}

/** The check fills the three suggestion fields; they are the server's, not the user's, so they stop counting. */
function forgetSuggestedValues() {
    if (!localModelTracker) return;
    const values = localModelTracker.read();
    localModelTracker.setBaseline({ ...localModelTracker.baseline(), pooling: values.pooling, queryPrefix: values.queryPrefix, documentPrefix: values.documentPrefix });
}

export function openLocalModelForm() {
    if (!canAdminAction("manageRetrievalModels")) {
        showToast("Your role cannot manage retrieval models.", "error");
        return;
    }
    const form = lmEl("lmForm");
    if (!form) return;
    form.classList.remove("hidden");
    lmEl("lmModelId").value = "";
    lmEl("lmKind").value = "embedding";
    localModelTracker = null;
    setLocalModelCheck(null);
    // A half-filled Add model form is guarded like the others; its baseline is the empty form.
    localModelTracker = registerForm({
        id: "new-retrieval-model",
        name: "the new retrieval model",
        scope: "view",
        root: form,
        read: readLocalModelForm,
        baseline: readLocalModelForm(),
        restore: (values) => {
            lmEl("lmModelId").value = values.model ?? "";
            lmEl("lmKind").value = values.kind ?? "embedding";
            lmEl("lmPooling").value = values.pooling ?? "mean";
            lmEl("lmQueryPrefix").value = values.queryPrefix ?? "";
            lmEl("lmDocumentPrefix").value = values.documentPrefix ?? "";
        },
        save: () => addLocalModel(),
        dot: { view: "retrieval-models" },
        fields: () => ({ model: lmEl("lmModelId"), kind: lmEl("lmKind"), pooling: lmEl("lmPooling"), queryPrefix: lmEl("lmQueryPrefix"), documentPrefix: lmEl("lmDocumentPrefix") }),
    });
    lmEl("lmModelId").focus();
}

export function closeLocalModelForm() {
    const form = lmEl("lmForm");
    if (!form) return;
    disposeForm("new-retrieval-model");
    localModelTracker = null;
    form.classList.add("hidden");
    lmEl("lmModelId").value = "";
    setLocalModelCheck(null);
}

function warningList(warnings) {
    const list = createEl("ul", "list-disc pl-5 text-amber-800 space-y-0.5");
    warnings.forEach((warning) => list.appendChild(createEl("li", "", warning)));
    return list;
}

/** Shows the check's result (or clears it). Add stays disabled until a check of this very id and type has passed. */
export function setLocalModelCheck(check) {
    state.localModels.check = check;
    const box = lmEl("lmCheckResult");
    const fields = lmEl("lmEmbeddingFields");
    if (!box || !fields) return;
    clearNode(box);
    box.classList.toggle("hidden", !check);
    const isEmbedding = check?.kind === "embedding";
    fields.classList.toggle("hidden", !isEmbedding);
    lmEl("btnLmAdd").disabled = !check;
    if (!check) return;

    box.className = "rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-800 space-y-2";
    const files = Array.isArray(check.files) ? check.files.length : 0;
    box.appendChild(createEl("p", "font-semibold", `${check.model} can be added.`));
    box.appendChild(createEl("p", "", [
        `Weights: ${check.dtype || "-"}`,
        `Files: ${files}`,
        `Size: ~${check.sizeMb ?? "?"} MB`,
        `License: ${check.license || "not stated"}`,
        `Hugging Face task: ${check.pipelineTag || "not stated"}`,
    ].join(" · ")));
    const warnings = Array.isArray(check.warnings) ? check.warnings : [];
    if (warnings.length > 0) box.appendChild(warningList(warnings));

    if (isEmbedding) {
        lmEl("lmPooling").value = suggestedPooling(check);
        lmEl("lmQueryPrefix").value = check.queryPrefix ?? "";
        lmEl("lmDocumentPrefix").value = check.documentPrefix ?? "";
        const from = check.suggestionsFrom ? `Suggested from ${check.suggestionsFrom}. ` : "";
        lmEl("lmSuggestNote").textContent = `${from}RAGStation tests these after the download and switches to better settings if the test finds them. They cannot be changed afterwards; to change them, remove the model and add it again.`;
        forgetSuggestedValues();
    }
}

/** The pooling the form offers for a check: the suggestion when it can be chosen there, else mean. */
function suggestedPooling(check) {
    return ["cls", "last_token"].includes(check.pooling) ? check.pooling : "mean";
}

async function checkLocalModel() {
    const model = lmEl("lmModelId").value.trim();
    const kind = lmEl("lmKind").value;
    if (!model) {
        showToast("Enter the model id first.", "error");
        return;
    }
    const models = state.localModels;
    if (models.checking) return;
    models.checking = true;
    const button = lmEl("btnLmCheck");
    setButtonLoading(button, true, "Checking...");
    try {
        const data = await apiRequest(`${localModelUrl()}/check`, { method: "POST", body: JSON.stringify({ model, kind }) });
        // The form may have changed while the server looked at Hugging Face; a result for other input is dropped.
        if (lmEl("lmModelId").value.trim() !== model || lmEl("lmKind").value !== kind) return;
        setLocalModelCheck(data?.check ?? null);
    } catch (error) {
        setLocalModelCheck(null);
        showErrorToast(error, "Checking the model failed");
    } finally {
        models.checking = false;
        setButtonLoading(button, false);
    }
}

/** True when the model was added, so a guard knows whether to go on. */
async function addLocalModel() {
    const check = state.localModels.check;
    if (!check || state.localModels.adding) return false;
    const body = { model: check.model, kind: check.kind };
    if (check.kind === "embedding") {
        // Only what the admin changed is sent (compared exactly, newlines included): the rest is the server's own
        // suggestion, which keeps where it came from.
        const pooling = lmEl("lmPooling").value;
        const queryPrefix = lmEl("lmQueryPrefix").value;
        const documentPrefix = lmEl("lmDocumentPrefix").value;
        if (pooling !== suggestedPooling(check)) body.pooling = pooling;
        if (queryPrefix !== (check.queryPrefix ?? "")) body.queryPrefix = queryPrefix;
        if (documentPrefix !== (check.documentPrefix ?? "")) body.documentPrefix = documentPrefix;
    }
    state.localModels.adding = true;
    const button = lmEl("btnLmAdd");
    setButtonLoading(button, true, "Adding...");
    try {
        await adminMutationRequest(localModelUrl(), { method: "POST", body: JSON.stringify(body) });
        showToast(`Downloading ${check.model}…`, "info");
        closeLocalModelForm();
        await loadLocalModels();
        return true;
    } catch (error) {
        showErrorToast(error, "Adding the model failed");
        return false;
    } finally {
        state.localModels.adding = false;
        setButtonLoading(button, false);
        // setButtonLoading re-enables the button; it stays off unless a checked model is still waiting.
        button.disabled = !state.localModels.check;
    }
}

export function bindLocalModelsEvents() {
    lmEl("btnLmCheck")?.addEventListener("click", () => void checkLocalModel());
    // Cancel closes the form; with unsaved values it asks first, like the service and key forms' Cancel.
    lmEl("btnLmCancel")?.addEventListener("click", () => {
        void guardNavigation(async () => closeLocalModelForm());
    });
    lmEl("lmForm")?.addEventListener("submit", (event) => {
        event.preventDefault();
        void addLocalModel();
    });
    // A check belongs to one id and type: changing either one asks for a new check.
    for (const id of ["lmModelId", "lmKind"]) {
        lmEl(id)?.addEventListener("input", () => {
            if (state.localModels.check) setLocalModelCheck(null);
        });
        lmEl(id)?.addEventListener("change", () => {
            if (state.localModels.check) setLocalModelCheck(null);
        });
    }
}
