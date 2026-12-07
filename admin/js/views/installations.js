import { adminInstallationsUrl, adminMutationRequest, apiRequest, normalizeError } from "../api.js";
import { confirmDialog } from "../dialog.js";
import { clearNode, createEl, showErrorToast, showToast } from "../dom.js";
import { defaultOllamaWhere, embeddingInstallProvider, formatSize, isModelInstalled, isOllamaModel, modelSizeMb, rerankerLanguageNote } from "../installPlan.js";
import { createInstallPoller, installedBadge, overallText, renderInstallItems, renderManualBlock } from "../installProgress.js";
import { loadServerInfo } from "../serverInfo.js";
import { state } from "../state.js";
import { loadConfigDefaults, loadModelDiscovery } from "./editor.js";
import { loadSettings } from "./settings.js";

// Settings card "Databases and models" (admins with manageSettings): the six vector databases and the catalog's
// models, each installed or with an Install button, and the progress of what is installing (the same rendering and
// polling as the setup page). After a success the views that list databases and models are refreshed.

const CARD = "rounded-lg border border-slate-200 bg-white p-6 shadow-sm";
const CARD_TITLE = "text-sm font-bold uppercase text-slate-500";
let poller = null;
let progressBox = null;
let cardEl = null;

export function resetInstallations() {
    poller?.stop();
    poller = null;
    state.installations = { data: null, error: null, current: null, starting: false, lost: false };
}

/** GET /v1/admin/installations; a running installation (started in another tab, or the setup page) is followed. */
export async function loadInstallations() {
    try {
        const data = await apiRequest(adminInstallationsUrl());
        state.installations.data = data;
        state.installations.error = null;
        state.installations.current = data.current || state.installations.current;
        if (data.current?.status === "running") follow();
    } catch (error) {
        state.installations.error = error;
    }
}

function follow() {
    if (poller?.running) return;
    poller = createInstallPoller({
        onUpdate: (installation) => { state.installations.current = installation; renderProgress(); },
        onLost: (lost) => { state.installations.lost = lost; renderProgress(); },
        onGone: () => { state.installations.current = null; void refresh(); },
        onDone: (installation) => {
            state.installations.current = installation;
            renderProgress();
            if (installation.status === "succeeded") showToast("Installed.", "success");
            else showToast("Something could not be installed. See the card under Settings.", "error");
            void refresh();
        },
    });
    poller.start();
}

/** What other views know about databases and models: server info, the defaults card, the collection form. */
async function refresh() {
    await Promise.all([loadServerInfo(), loadConfigDefaults(), loadModelDiscovery()]);
    // Reloads the defaults card and this card too.
    await loadSettings();
}

function renderProgress() {
    if (!progressBox || !progressBox.isConnected) return;
    const current = state.installations.current;
    clearNode(progressBox);
    if (!current) return;
    const status = createEl("p", "text-sm font-medium text-slate-700", overallText(current));
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    progressBox.appendChild(status);
    const list = createEl("ul", "mt-2 space-y-2");
    renderInstallItems(list, current);
    progressBox.appendChild(list);
    if (state.installations.lost) progressBox.appendChild(createEl("p", "mt-2 text-xs text-amber-700", "The connection to the server was lost. Trying again; the installation keeps running."));
}

function isRunning() {
    return state.installations.starting || state.installations.current?.status === "running";
}

async function install(body, title, sizeMb, extraNote) {
    const data = state.installations.data;
    if (isRunning()) return;
    const message = [
        sizeMb > 0 ? `About ${formatSize(sizeMb)} is downloaded.` : "Nothing is downloaded.",
        extraNote,
        "Nothing else is installed.",
    ].filter(Boolean).join(" ");
    if (!await confirmDialog({ title: `Install ${title}?`, message, confirmLabel: "Install" })) return;
    state.installations.starting = true;
    renderSettingsCard();
    try {
        const response = await adminMutationRequest(adminInstallationsUrl(), { method: "POST", body: JSON.stringify(body) });
        state.installations.current = response?.installation || null;
        state.installations.starting = false;
        renderSettingsCard();
        follow();
    } catch (error) {
        state.installations.starting = false;
        const normalized = normalizeError(error);
        if (normalized.code === "INSTALLER_UNAVAILABLE" && data) {
            state.installations.data = { ...data, installer: { available: false, reason: normalized.message, ...(normalized.details?.manual ? { manual: normalized.details.manual } : {}) } };
        } else if (normalized.code === "INSTALLATION_RUNNING") {
            await loadInstallations();
        } else if (!normalized.sessionExpired) {
            showErrorToast(error, "Could not start the installation");
        }
        renderSettingsCard();
    }
}

function installButton(label, sizeLabel, onClick, disabled) {
    const button = createEl("button", "rounded-lg border border-indigo-200 bg-white px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-50", sizeLabel ? `Install (${sizeLabel})` : "Install");
    button.type = "button";
    button.setAttribute("aria-label", `Install ${label}`);
    button.disabled = disabled;
    button.addEventListener("click", onClick);
    return button;
}

function entry(list, { title, details, installed, button }) {
    const row = createEl("li", "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2");
    const text = createEl("div", "min-w-0 flex-1");
    const head = createEl("div", "flex flex-wrap items-center gap-2");
    head.appendChild(createEl("span", "text-sm font-semibold text-slate-900 break-all-words", title));
    if (installed) head.appendChild(installedBadge());
    text.appendChild(head);
    details.filter(Boolean).forEach((detail) => text.appendChild(createEl("p", "text-xs text-slate-500", detail)));
    row.appendChild(text);
    if (button) row.appendChild(button);
    list.appendChild(row);
}

function group(card, title) {
    card.appendChild(createEl("h4", "mt-4 mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500", title));
    const list = createEl("ul", "space-y-2");
    card.appendChild(list);
    return list;
}

/** The Ollama a model needs when the server has none: this computer when it is reachable, else Docker. */
async function ollamaFor(data, modelTitle) {
    if (data.ollama?.configured) return { ok: true, extra: "" };
    const where = defaultOllamaWhere(data);
    if (where === "host") return { ok: true, ollama: "host", extra: "Ollama on this computer is used (it runs on the GPU when there is one)." };
    return { ok: true, ollama: "docker", extra: `${modelTitle} runs in Ollama, and this server has none: Ollama in Docker is added (about ${formatSize(data.ollama?.imageDownloadMb)} more, runs on the CPU).`, mb: data.ollama?.imageDownloadMb || 0 };
}

export function renderSettingsCard() {
    const card = cardEl;
    if (!card || !card.isConnected) return;
    clearNode(card);
    card.appendChild(createEl("h3", `mb-1 ${CARD_TITLE}`, "Databases and models"));
    card.appendChild(createEl("p", "mb-2 text-xs text-slate-500", "Install another vector database or model when you need it. Only what you click is downloaded."));
    const data = state.installations.data;
    if (!data) {
        card.appendChild(createEl("p", "text-sm text-slate-500", state.installations.error ? "Could not load the databases and models." : "Loading..."));
        return;
    }
    const busy = isRunning();
    const helperMissing = data.installer?.available === false;
    if (helperMissing) {
        const box = createEl("div", "mb-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3");
        renderManualBlock(box, data.installer, async (button) => {
            button.disabled = true;
            await loadInstallations();
            renderSettingsCard();
        });
        card.appendChild(box);
    }

    const stores = group(card, "Vector databases");
    (data.vectorStores || []).forEach((store) => {
        const mb = Number.isFinite(store.downloadMb) ? store.downloadMb : 0;
        entry(stores, {
            title: store.label || store.id,
            installed: store.installed === true,
            details: [store.description, store.container === false ? "Runs inside RAGStation, no container." : ""],
            button: store.installed ? null : installButton(store.label || store.id, mb > 0 ? formatSize(mb) : "", () => void install({ vectorStores: [store.id], embeddingModels: [], chatModels: [] }, store.label || store.id, mb, ""), busy || (store.container && helperMissing)),
        });
    });

    const embedding = group(card, "Embedding models");
    (data.embeddingModels || []).filter((model) => model.provider === "builtin" || isOllamaModel(model)).forEach((model) => {
        const title = model.label && model.label !== model.model ? `${model.label} (${model.model})` : model.model;
        const mb = modelSizeMb(model) ?? 0;
        const installed = isModelInstalled(model);
        entry(embedding, {
            title,
            installed,
            details: [model.provider === "builtin" ? "Built in: runs inside RAGStation." : "Runs in Ollama.", Number.isFinite(model.dimensions) ? `${model.dimensions} dimensions` : ""],
            button: installed ? null : installButton(title, formatSize(mb), async () => {
                const body = { vectorStores: [], embeddingModels: [{ provider: embeddingInstallProvider(model), model: model.model }], chatModels: [] };
                let extra = ""; let total = mb;
                if (isOllamaModel(model)) {
                    const where = await ollamaFor(data, title);
                    if (where.ollama) body.ollama = where.ollama;
                    extra = where.extra; total += where.mb || 0;
                }
                await install(body, title, total, extra);
            }, busy || (isOllamaModel(model) && helperMissing && !data.ollama?.configured && !data.ollama?.hostAvailable)),
        });
    });

    const chat = group(card, "Chat models (answers)");
    (data.chatModels || []).forEach((model) => {
        const title = model.label && model.label !== model.model ? `${model.label} (${model.model})` : model.model;
        const mb = modelSizeMb(model) ?? 0;
        const installed = isModelInstalled(model);
        entry(chat, {
            title,
            installed,
            details: [model.note, "Runs in Ollama."],
            button: installed ? null : installButton(title, formatSize(mb), async () => {
                const body = { vectorStores: [], embeddingModels: [], chatModels: [model.model] };
                const where = await ollamaFor(data, title);
                if (where.ollama) body.ollama = where.ollama;
                await install(body, title, mb + (where.mb || 0), where.extra);
            }, busy || (helperMissing && !data.ollama?.configured && !data.ollama?.hostAvailable)),
        });
    });

    const rerankers = group(card, "Rerankers");
    (data.rerankModels || []).forEach((model) => {
        const title = model.label && model.label !== model.model ? `${model.label} (${model.model})` : model.model;
        const mb = modelSizeMb(model) ?? 0;
        const installed = isModelInstalled(model);
        entry(rerankers, {
            title,
            installed,
            details: [model.note, rerankerLanguageNote(model)?.text, "Runs inside RAGStation. Choose it in a collection's settings."],
            button: installed ? null : installButton(title, formatSize(mb), () => void install({ vectorStores: [], embeddingModels: [], chatModels: [], rerankModels: [model.model] }, title, mb, ""), busy),
        });
    });

    progressBox = createEl("div", "mt-4");
    card.appendChild(progressBox);
    renderProgress();
}

/** The card element for the Settings view (admins with manageSettings only; the caller checks). */
export function createInstallationsCard() {
    const card = createEl("section", CARD);
    cardEl = card;
    return card;
}
