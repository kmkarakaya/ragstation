import {
    adminInstallationsUrl,
    adminMutationRequest,
    adminSetupWizardUrl,
    apiRequest,
    normalizeError,
} from "../api.js";
import { canAdminAction } from "../auth.js";
import { clearNode, createEl, showToast } from "../dom.js";
import {
    bodyFromInstallation,
    buildPlan,
    defaultOllamaWhere,
    formatSize,
    isModelInstalled,
    isOllamaModel,
    modelSizeMb,
    needsOllamaQuestion,
    rerankerLanguageNote,
    setupWizardBody,
    toggleChoice,
} from "../installPlan.js";
import {
    createInstallPoller,
    installedBadge,
    overallText,
    renderInstallItems,
    renderManualBlock,
} from "../installProgress.js";
import { modelKey, preselectedChatModel, preselectedModelKey } from "../setupWizardModels.js";
import { elements, state } from "../state.js";

// The one-time setup after the first admin, a checkout-like flow: 1 vector databases, 2 embedding models, 3 answers,
// 4 reranking, 5 review, 6 install. The install step posts the choice to /v1/admin/installations, shows the progress, and then
// saves the defaults with POST /v1/admin/setup-wizard. Everything it lists comes from the server, and the server
// keeps the choice with the installation, so a reloaded page finishes the same way.

const STEPS = ["store", "model", "answers", "rerank", "review", "install"];
const OPTION = "flex cursor-pointer items-start gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm hover:border-indigo-300";
const NOTE = "text-xs text-slate-500";
const BUTTON = "rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 shadow-sm hover:bg-slate-50";
const PRIMARY = "rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-indigo-700";
// The catalog's Turkish rating of a model (the server sends the key).
const TURKISH = {
    focused: { text: "Turkish: built for Turkish.", className: "text-xs text-emerald-700" },
    supported: { text: "Turkish: supported (a multilingual model)." },
    no: { text: "Turkish: not supported (an English model).", className: "text-xs text-amber-700" },
};

export function emptySetupWizardState() {
    return {
        data: null,
        step: 0,
        reached: 0,
        stores: [],
        defaultStore: "",
        // The chosen embedding models (keys) and the default of new collections among them.
        modelKeys: [],
        modelKey: "",
        // The chosen chat models (none = search only) and the one that writes the answers.
        chatModels: [],
        chatModel: "",
        // The chosen rerankers (none = no reranking) and the one new collections use.
        rerankModels: [],
        rerankModel: "",
        ollamaWhere: "",
        createSample: false,
        // Once the installation starts the steps before it are closed; "Change choices" opens them again.
        locked: false,
        // idle | starting | running | failed | error | nohelper | finishing | finishError | done
        phase: "idle",
        installation: null,
        lastBody: null,
        choices: null,
        errorMessage: "",
        manual: null,
        result: null,
        lost: false,
        poller: null,
        onDone: null,
    };
}

function wizard() {
    return state.setupWizard;
}

function models() {
    return wizard().data?.embeddingModels || [];
}

function selectedModel() {
    return models().find((model) => modelKey(model) === wizard().modelKey) || null;
}

function selectedModels() {
    return models().filter((model) => wizard().modelKeys.includes(modelKey(model)));
}

function selectedChatModel() {
    return (wizard().data?.chatModels || []).find((model) => model.model === wizard().chatModel) || null;
}

function selectedChatModels() {
    return (wizard().data?.chatModels || []).filter((model) => wizard().chatModels.includes(model.model));
}

function rerankers() {
    return wizard().data?.rerankModels || [];
}

function selection() {
    const w = wizard();
    return {
        stores: w.stores,
        defaultStore: w.defaultStore,
        embeddings: selectedModels(),
        embedding: selectedModel(),
        chats: selectedChatModels(),
        chat: selectedChatModel(),
        rerankers: rerankers().filter((model) => w.rerankModels.includes(model.model)),
        reranker: rerankers().find((model) => model.model === w.rerankModel) || null,
        ollamaWhere: w.ollamaWhere,
        createSample: w.createSample,
    };
}

function currentPlan() {
    return buildPlan(wizard().data, selection());
}

/** The model of the list that an installation's kept answer names. */
function modelOfChoice(choice) {
    if (!choice) return null;
    return models().find((model) => (choice.provider === "builtin"
        ? model.provider === "builtin"
        : choice.serviceId ? model.serviceId === choice.serviceId : isOllamaModel(model)) && model.model === choice.model) || null;
}

/**
 * Shows the setup instead of the dashboard when the server says it is pending and this user may finish it
 * (manageSettings; the server checks it too). `onDone` runs after it was finished. True when it is shown.
 */
export async function openSetupWizardIfRequired(onDone) {
    if (!canAdminAction("manageSettings")) return false;
    let data;
    try {
        data = await apiRequest(adminSetupWizardUrl());
    } catch {
        // The dashboard works without it; the setup shows again on the next sign-in or reload.
        return false;
    }
    if (!data?.required) return false;
    const embeddingModels = Array.isArray(data.embeddingModels) ? data.embeddingModels : [];
    const vectorStores = Array.isArray(data.vectorStores) ? data.vectorStores : [];
    const chatModels = Array.isArray(data.chatModels) ? data.chatModels : [];
    const installed = vectorStores.filter((store) => store.installed).map((store) => store.id);
    // Nothing installed: the recommended database. Else the installed ones; nothing nobody chose is downloaded.
    const recommended = vectorStores.find((store) => store.recommended) || vectorStores[0];
    const stores = installed.length > 0 ? installed : recommended ? [recommended.id] : [];
    const storedDefault = data.defaults?.vectorStoreId;
    const firstModel = preselectedModelKey(embeddingModels, data.defaults);
    const firstChatModel = preselectedChatModel(chatModels);
    const rerankModels = Array.isArray(data.rerankModels) ? data.rerankModels : [];
    // As for the databases: the stored one, else an installed one, else the recommended one.
    const firstReranker = (rerankModels.find((model) => model.model === data.defaults?.rerankModel)
        || rerankModels.find((model) => model.installed) || rerankModels.find((model) => model.recommended))?.model || "";
    state.setupWizard = {
        ...emptySetupWizardState(),
        data: { ...data, embeddingModels, vectorStores, chatModels, rerankModels },
        stores,
        defaultStore: stores.includes(storedDefault) ? storedDefault : stores[0] || "",
        modelKeys: firstModel ? [firstModel] : [],
        modelKey: firstModel,
        chatModels: firstChatModel ? [firstChatModel] : [],
        chatModel: firstChatModel,
        rerankModels: firstReranker ? [firstReranker] : [],
        rerankModel: firstReranker,
        ollamaWhere: defaultOllamaWhere(data),
        createSample: Boolean(data.sample?.willCreate),
        onDone,
    };
    const current = data.current;
    if (current?.choices) resumeInstallation(current);
    setWizardVisible(true);
    renderSetupWizard();
    focusHeading();
    if (current?.choices) void afterResume(current);
    return true;
}

/** A page reloaded during (or after) an installation of this setup: back to the install step with what was chosen. */
function resumeInstallation(installation) {
    const w = wizard();
    const choices = installation.choices;
    if (choices.vectorStoreId) {
        if (!w.stores.includes(choices.vectorStoreId)) w.stores = [...w.stores, choices.vectorStoreId];
        w.defaultStore = choices.vectorStoreId;
    }
    const items = bodyFromInstallation(installation, w.data);
    const model = modelOfChoice(choices.embedding);
    if (model) w.modelKey = modelKey(model);
    w.modelKeys = [...new Set([w.modelKey, ...items.embeddingModels.map((entry) => modelKey(modelOfChoice(entry)))])].filter(Boolean);
    w.chatModel = choices.chat?.model || "";
    w.chatModels = [...new Set([w.chatModel, ...items.chatModels])].filter(Boolean);
    w.rerankModel = choices.rerankModel || "";
    w.rerankModels = [...new Set([w.rerankModel, ...items.rerankModels])].filter(Boolean);
    w.createSample = Boolean(choices.createSample);
    w.installation = installation;
    w.locked = true;
    w.step = STEPS.indexOf("install");
    w.reached = w.step;
    w.phase = installation.status === "failed" ? "failed" : "running";
}

async function afterResume(installation) {
    if (installation.status === "running") beginPolling();
    else if (installation.status === "succeeded") await finalizeSetup();
}

export function closeSetupWizard() {
    wizard().poller?.stop();
    setWizardVisible(false);
    state.setupWizard = emptySetupWizardState();
}

function setWizardVisible(visible) {
    elements.setupWizardShell?.classList.toggle("hidden", !visible);
    elements.dashboardShell?.classList.toggle("hidden", visible);
}

function showWizardError(message) {
    if (!elements.setupWizardError) return;
    elements.setupWizardError.textContent = message || "";
    elements.setupWizardError.classList.toggle("hidden", !message);
}

function focusHeading() {
    const ids = { store: "Store", model: "Model", answers: "Answers", rerank: "Rerank", review: "Review", install: "Install" };
    document.getElementById(`setupWizardHeading${ids[STEPS[wizard().step]]}`)?.focus();
}

/** A radio or checkbox with its label; the title, badge and detail lines go in as text. */
function choiceOption({ type, name, id, value, checked, title, installed = false, details, onChange, disabled = false }) {
    const row = createEl("div", OPTION);
    const input = createEl("input", "mt-1 h-4 w-4");
    input.type = type;
    if (name) input.name = name;
    input.id = id;
    input.value = value;
    input.checked = checked;
    input.disabled = disabled;
    input.addEventListener("change", () => onChange(input.checked, value));
    const label = createEl("label", "flex-1 cursor-pointer");
    label.htmlFor = id;
    const head = createEl("span", "flex flex-wrap items-center gap-2");
    head.appendChild(createEl("span", "text-sm font-semibold break-all-words text-slate-900", title));
    if (installed) head.appendChild(installedBadge());
    label.appendChild(head);
    details.filter(Boolean).forEach((line) => label.appendChild(createEl("span", `mt-0.5 block ${line.className || NOTE}`, line.text)));
    row.append(input, label);
    return row;
}

/** Which of several chosen things is the default: a small radio group, only when there is more than one. */
function renderDefaultChoice(box, { name, title, note, entries, value, onPick }) {
    if (!clearNode(box) || entries.length < 2) return;
    const group = createEl("fieldset", "mt-4 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3");
    group.appendChild(createEl("legend", "px-1 text-sm font-semibold text-slate-900", title));
    group.appendChild(createEl("p", NOTE, note));
    entries.forEach((entry) => {
        const row = createEl("div", "mt-2 flex items-center gap-2");
        const input = createEl("input", "h-4 w-4");
        input.type = "radio";
        input.name = name;
        input.id = `${name}-${entry.id}`;
        input.value = entry.value;
        input.checked = entry.value === value;
        input.addEventListener("change", () => { if (input.checked) onPick(entry.value); });
        const label = createEl("label", "break-all-words text-sm text-slate-800", entry.label);
        label.htmlFor = input.id;
        row.append(input, label);
        group.appendChild(row);
    });
    box.appendChild(group);
}

function renderStores() {
    const list = clearNode(elements.setupWizardStores);
    if (!list) return;
    const w = wizard();
    const stores = w.data?.vectorStores || [];
    if (stores.length === 0) {
        list.appendChild(createEl("p", "text-sm text-rose-700", "The server lists no vector database."));
        return;
    }
    const defaultBox = createEl("div", "");
    const renderDefault = () => renderDefaultChoice(defaultBox, {
        name: "setupWizardDefaultStore",
        title: "Default",
        note: "New collections use this one when they name none.",
        entries: stores.filter((store) => w.stores.includes(store.id)).map((store) => ({ id: store.id, value: store.id, label: store.label || store.id })),
        value: w.defaultStore,
        onPick: (value) => { w.defaultStore = value; },
    });
    stores.forEach((store) => {
        const facts = [];
        if (store.container === false) facts.push({ text: "Runs inside RAGStation, no container.", className: "text-xs text-emerald-700" });
        if (!store.installed && store.downloadMb > 0) facts.push({ text: `Download: about ${formatSize(store.downloadMb)}.` });
        if (store.installed && store.reachable === false) {
            facts.push({ text: `Installed, but not reachable right now${store.error ? `: ${String(store.error).replace(/[.\s]+$/, "")}` : ""}.`, className: "text-xs text-amber-700" });
        }
        if (store.installed && store.reachable && store.version) facts.push({ text: `Version ${store.version}.` });
        if (store.recommended) facts.push({ text: "Recommended for a first start.", className: "text-xs text-indigo-700" });
        list.appendChild(choiceOption({
            type: "checkbox",
            id: `setupWizardStore-${store.id}`,
            value: store.id,
            checked: w.stores.includes(store.id),
            title: store.label || store.id,
            installed: store.installed === true,
            details: [store.description ? { text: store.description } : null, ...facts],
            onChange: (checked) => {
                const next = toggleChoice(w.stores, w.defaultStore, store.id, checked);
                w.stores = next.chosen;
                w.defaultStore = next.defaultKey;
                renderDefault();
            },
        }));
    });
    list.appendChild(defaultBox);
    renderDefault();
}

function modelFacts(model) {
    const facts = [
        !isModelInstalled(model) && Number.isFinite(modelSizeMb(model)) ? `download about ${formatSize(modelSizeMb(model))}` : "",
        Number.isFinite(model.dimensions) ? `${model.dimensions} dimensions` : "",
        Number.isFinite(model.contextTokens) ? `texts up to ${model.contextTokens} tokens` : "",
    ].filter(Boolean);
    return facts.length > 0 ? { text: `${facts.join(", ")}.` } : null;
}

function modelTitle(model) {
    return model.label && model.label !== model.model ? `${model.label} (${model.model})` : model.model;
}

function renderModels() {
    const list = clearNode(elements.setupWizardModels);
    if (!list) return;
    const w = wizard();
    const renderDefault = () => renderDefaultChoice(elements.setupWizardDefaultModel, {
        name: "setupWizardDefaultModel",
        title: "Default",
        note: "New collections use this one when they name none. Each collection can choose another one.",
        entries: models().map((model, index) => ({ id: index, value: modelKey(model), label: modelTitle(model) })).filter((entry) => w.modelKeys.includes(entry.value)),
        value: w.modelKey,
        onPick: (value) => { w.modelKey = value; },
    });
    models().forEach((model, index) => {
        const where = model.provider === "builtin" ? "Built in: runs inside RAGStation on the CPU." : isOllamaModel(model) ? "Runs in Ollama." : `Embedding service: ${model.serviceName || model.serviceId}.`;
        list.appendChild(choiceOption({
            type: "checkbox",
            id: `setupWizardModel-${index}`,
            value: modelKey(model),
            checked: w.modelKeys.includes(modelKey(model)),
            title: modelTitle(model),
            installed: isModelInstalled(model),
            details: [
                { text: where },
                modelFacts(model),
                Array.isArray(model.languages) && model.languages.length > 0 ? { text: `Languages: ${model.languages.join(", ")}.` } : null,
                TURKISH[model.turkish] || null,
            ],
            onChange: (checked, value) => {
                const next = toggleChoice(w.modelKeys, w.modelKey, value, checked);
                w.modelKeys = next.chosen;
                w.modelKey = next.defaultKey;
                renderDefault();
                renderOllamaQuestion();
            },
        }));
    });
    (w.data?.embeddingServices || []).filter((service) => !service.reachable || service.authOk === false).forEach((service) => {
        list.appendChild(createEl("p", "text-xs text-amber-700", `${service.name} is not reachable right now${service.error ? ` (${service.error})` : ""}, so its models are not listed.`));
    });
    renderDefault();
    renderOllamaQuestion();
}

function renderAnswers() {
    const list = clearNode(elements.setupWizardChatModels);
    if (!list) return;
    const w = wizard();
    const chatModels = w.data?.chatModels || [];
    const renderDefault = () => renderDefaultChoice(elements.setupWizardDefaultChat, {
        name: "setupWizardDefaultChat",
        title: "Writes the answers",
        note: "This one is used at first. Change it at any time under Chat services.",
        entries: chatModels.map((model, index) => ({ id: index, value: model.model, label: modelTitle(model) })).filter((entry) => w.chatModels.includes(entry.value)),
        value: w.chatModel,
        onPick: (value) => { w.chatModel = value; },
    });
    // "Search only" is the state with no model ticked: ticking it unticks the models, ticking a model unticks it.
    const onChange = (checked, value) => {
        const next = value === "" ? { chosen: [], defaultKey: "" } : toggleChoice(w.chatModels, w.chatModel, value, checked);
        w.chatModels = next.chosen;
        w.chatModel = next.defaultKey;
        list.querySelectorAll("input").forEach((input) => {
            input.checked = input.value === "" ? w.chatModels.length === 0 : w.chatModels.includes(input.value);
        });
        renderDefault();
        renderOllamaQuestion();
    };
    list.appendChild(choiceOption({
        type: "checkbox",
        id: "setupWizardChatModel-none",
        value: "",
        checked: w.chatModels.length === 0,
        title: "Search only",
        details: [{ text: "No answers are written: a search finds the passages. Add a chat model later under Chat services or Settings." }],
        onChange,
    }));
    chatModels.forEach((model, index) => {
        list.appendChild(choiceOption({
            type: "checkbox",
            id: `setupWizardChatModel-${index}`,
            value: model.model,
            checked: w.chatModels.includes(model.model),
            title: modelTitle(model),
            installed: isModelInstalled(model),
            details: [
                !isModelInstalled(model) && Number.isFinite(model.downloadMb) ? { text: `Download: about ${formatSize(model.downloadMb)}.` } : null,
                model.note ? { text: model.note } : null,
            ],
            onChange,
        }));
    });
    renderDefault();
    renderOllamaQuestion();
}

function renderRerankers() {
    const list = clearNode(elements.setupWizardRerankers);
    if (!list) return;
    const w = wizard();
    const renderDefault = () => renderDefaultChoice(elements.setupWizardDefaultReranker, {
        name: "setupWizardDefaultReranker",
        title: "Default",
        note: "New collections use this one. Each collection can choose another one or none.",
        entries: rerankers().map((model, index) => ({ id: index, value: model.model, label: model.label || model.model })).filter((entry) => w.rerankModels.includes(entry.value)),
        value: w.rerankModel,
        onPick: (value) => { w.rerankModel = value; },
    });
    // "No reranking" is the state with no model ticked, like "Search only" of the answers.
    const onChange = (checked, value) => {
        const next = value === "" ? { chosen: [], defaultKey: "" } : toggleChoice(w.rerankModels, w.rerankModel, value, checked);
        w.rerankModels = next.chosen;
        w.rerankModel = next.defaultKey;
        list.querySelectorAll("input").forEach((input) => {
            input.checked = input.value === "" ? w.rerankModels.length === 0 : w.rerankModels.includes(input.value);
        });
        renderDefault();
    };
    list.appendChild(choiceOption({
        type: "checkbox",
        id: "setupWizardReranker-none",
        value: "",
        checked: w.rerankModels.length === 0,
        title: "No reranking",
        details: [{ text: "Searches are faster. A reranker can be turned on later in each collection's settings." }],
        onChange,
    }));
    rerankers().forEach((model, index) => {
        const language = rerankerLanguageNote(model);
        list.appendChild(choiceOption({
            type: "checkbox",
            id: `setupWizardReranker-${index}`,
            value: model.model,
            checked: w.rerankModels.includes(model.model),
            title: modelTitle(model),
            installed: isModelInstalled(model),
            details: [
                { text: [model.note, model.license ? `license ${model.license}` : ""].filter(Boolean).join("; ") },
                !isModelInstalled(model) && Number.isFinite(model.downloadMb) ? { text: `Download: about ${formatSize(model.downloadMb)}.` } : null,
                language ? { text: language.text, className: language.warning ? "text-xs text-amber-700" : "text-xs text-emerald-700" } : null,
                model.recommended ? { text: "Recommended for a first start.", className: "text-xs text-indigo-700" } : null,
            ],
            onChange,
        }));
    });
    renderDefault();
}

/** "Where does Ollama run?", shown under the model list that picked an Ollama model (and nothing is configured). */
function renderOllamaQuestion() {
    const w = wizard();
    const data = w.data;
    const asked = needsOllamaQuestion(data, selectedModels(), selectedChatModels());
    [elements.setupWizardOllamaModel, elements.setupWizardOllamaAnswers].forEach((box) => clearNode(box));
    if (!asked) return;
    const box = STEPS[w.step] === "answers" ? elements.setupWizardOllamaAnswers : elements.setupWizardOllamaModel;
    if (!box) return;
    const ollama = data.ollama || {};
    if (!ollama.hostAvailable && w.ollamaWhere === "host") w.ollamaWhere = "docker";
    const group = createEl("fieldset", "space-y-2 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-3");
    group.appendChild(createEl("legend", "px-1 text-sm font-semibold text-slate-900", "Where does Ollama run?"));
    group.appendChild(createEl("p", NOTE, "A model you chose runs in Ollama, and this server has none yet."));
    const onChange = (checked, value) => { if (checked) w.ollamaWhere = value; };
    group.appendChild(choiceOption({
        type: "radio",
        name: "setupWizardOllama",
        id: "setupWizardOllama-host",
        value: "host",
        checked: w.ollamaWhere === "host",
        title: "Ollama on this computer",
        disabled: !ollama.hostAvailable,
        details: [
            ollama.hostAvailable
                ? { text: "Found on this computer. Uses a GPU if there is one, nothing to download." }
                : { text: "Not found on this computer right now. Start Ollama there, then open this page again." , className: "text-xs text-amber-700" },
        ],
        onChange,
    }));
    group.appendChild(choiceOption({
        type: "radio",
        name: "setupWizardOllama",
        id: "setupWizardOllama-docker",
        value: "docker",
        checked: w.ollamaWhere === "docker",
        title: "Ollama in Docker",
        details: [{ text: `Adds a download of about ${formatSize(ollama.imageDownloadMb)}. Runs on the CPU, so it is slower.` }],
        onChange,
    }));
    if (ollama.note) group.appendChild(createEl("p", "text-xs text-amber-700", ollama.note));
    box.appendChild(group);
}

function section(parent, title) {
    const box = createEl("div", "rounded-xl border border-slate-200 bg-white px-4 py-3");
    box.appendChild(createEl("h3", "text-xs font-semibold uppercase tracking-wider text-slate-500", title));
    parent.appendChild(box);
    return box;
}

function line(parent, text, detail, className = "text-slate-900") {
    const row = createEl("div", "mt-1 flex flex-wrap items-baseline justify-between gap-x-3 text-sm");
    row.appendChild(createEl("span", `break-all-words ${className}`, text));
    if (detail) row.appendChild(createEl("span", "text-xs text-slate-500", detail));
    parent.appendChild(row);
}

function renderReview() {
    const box = clearNode(elements.setupWizardReview);
    if (!box) return;
    const w = wizard();
    const plan = currentPlan();
    const downloads = section(box, "Will be downloaded");
    if (plan.downloads.length === 0) line(downloads, "Nothing to download.", "", "text-slate-600");
    plan.downloads.forEach((entry) => line(downloads, entry.label, [entry.mb > 0 ? formatSize(entry.mb) : "", entry.note].filter(Boolean).join(", ")));
    if (plan.downloads.length > 0) line(downloads, "Total", `about ${(plan.totalMb / 1000).toFixed(1)} GB`, "font-semibold text-slate-900");
    plan.notes.forEach((note) => downloads.appendChild(createEl("p", "mt-1 text-xs text-slate-500", note)));
    downloads.appendChild(createEl("p", "mt-2 text-xs font-medium text-slate-700", "Only the things listed here are downloaded. Nothing else is."));
    if (plan.present.length > 0) {
        const present = section(box, "Installed already");
        plan.present.forEach((entry) => line(present, entry.label, "nothing to download", "text-slate-900"));
    }
    const defaults = section(box, "Defaults for new collections");
    const store = (w.data?.vectorStores || []).find((entry) => entry.id === w.defaultStore);
    const model = selectedModel();
    const chat = selectedChatModel();
    line(defaults, "Vector database", store ? store.label || store.id : "-");
    line(defaults, "Embedding model", model ? model.model : "-");
    line(defaults, "Answers", chat ? chat.model : "Search only");
    line(defaults, "Reranking", w.rerankModel || "None");

    const sample = w.data?.sample;
    if (elements.setupWizardSample) {
        elements.setupWizardSample.checked = w.createSample;
        elements.setupWizardSample.disabled = !sample?.willCreate;
    }
    if (elements.setupWizardSampleNote) {
        elements.setupWizardSampleNote.textContent = sample?.willCreate
            ? `"${sample.name}": a few documents about RAGStation, indexed with these defaults, so you can try a search right away. Delete it any time.`
            : "The sample collection is not offered here: this server has collections already, has no sample documents, or it is turned off.";
    }
    // No helper and a container is needed: say so, with the manual lines; choices that need no helper still work.
    const blocked = plan.containerNeeded && w.data?.installer?.available === false;
    const manual = elements.setupWizardManual;
    manual?.classList.toggle("hidden", !blocked);
    if (blocked) renderManualBlock(manual, w.data.installer, (button) => void checkInstaller(button));
    else clearNode(manual);
    if (elements.setupWizardFinish) {
        elements.setupWizardFinish.textContent = plan.hasWork ? "Install and finish" : "Finish";
        elements.setupWizardFinish.disabled = blocked;
    }
}

/** "Check again": the installer helper may be running by now. */
async function checkInstaller(button) {
    if (button) button.disabled = true;
    try {
        const fresh = await apiRequest(adminInstallationsUrl());
        Object.assign(wizard().data, fresh);
        showWizardError("");
        if (wizard().phase === "nohelper") {
            wizard().phase = fresh.installer?.available ? "error" : "nohelper";
            wizard().errorMessage = fresh.installer?.available ? "The installer helper is available now." : "";
        }
        renderSetupWizard();
    } catch (error) {
        const normalized = normalizeError(error);
        if (!normalized.sessionExpired) showWizardError(normalized.message);
    } finally {
        if (button) button.disabled = false;
    }
}

function actionButton(text, className, onClick) {
    const button = createEl("button", className, text);
    button.type = "button";
    button.addEventListener("click", onClick);
    return button;
}

function renderInstall() {
    const w = wizard();
    const status = elements.setupWizardInstallStatus;
    const actions = clearNode(elements.setupWizardInstallActions);
    let text = "";
    switch (w.phase) {
    case "starting": text = "Starting the installation..."; break;
    case "running":
    case "failed": text = overallText(w.installation); break;
    case "finishing": text = "Everything is installed. Saving your choices..."; break;
    case "finishError":
    case "error": text = w.errorMessage || "The installation could not be started."; break;
    case "nohelper": text = "The installer helper is not available."; break;
    case "done": text = "Setup finished."; break;
    default: break;
    }
    if (status && status.textContent !== text) status.textContent = text;
    renderInstallItems(elements.setupWizardInstallItems, w.installation);
    elements.setupWizardInstallLost?.classList.toggle("hidden", !w.lost);
    const manual = elements.setupWizardInstallManual;
    manual?.classList.toggle("hidden", w.phase !== "nohelper");
    if (w.phase === "nohelper") renderManualBlock(manual, { ...w.data.installer, ...(w.manual || {}) }, (button) => void checkInstaller(button));
    const result = elements.setupWizardInstallResult;
    result?.classList.toggle("hidden", w.phase !== "done");
    if (w.phase === "done" && result) {
        clearNode(result);
        const summary = w.result;
        result.appendChild(createEl("p", "font-semibold", "Your choices are saved."));
        const store = (w.data?.vectorStores || []).find((entry) => entry.id === summary?.vectorStoreId);
        result.appendChild(createEl("p", "mt-1", `New collections use ${store?.label || summary?.vectorStoreId || w.defaultStore} and ${summary?.embedding?.model || selectedModel()?.model || "the chosen model"}${summary?.chat ? `; answers are written by ${summary.chat.model}` : "; answers are off (search only)"}${w.rerankModel ? `; results are reranked by ${w.rerankModel}` : ""}.`));
        const sample = describeSample(summary?.sample);
        if (sample) result.appendChild(createEl("p", "mt-1", sample));
    }
    const change = () => changeChoices();
    if (w.phase === "failed" || w.phase === "error" || w.phase === "nohelper") {
        actions.appendChild(actionButton("Change choices", BUTTON, change));
        if (w.phase !== "nohelper") actions.appendChild(actionButton("Try again", PRIMARY, () => void retryInstall()));
    }
    if (w.phase === "finishError") actions.appendChild(actionButton("Try again", PRIMARY, () => void finalizeSetup()));
    if (w.phase === "done") {
        const open = actionButton("Open the panel", PRIMARY, () => finishAndOpen());
        open.dataset.openPanel = "true";
        actions.appendChild(open);
    }
}

function describeSample(sample) {
    switch (sample?.status) {
    case "created-and-indexing": return "The sample collection is being indexed.";
    case "created-not-indexed": return `The sample collection was created but not indexed: ${sample.reason}`;
    case "failed": return `The sample collection could not be created: ${sample.reason}`;
    default: return "";
    }
}

export function renderSetupWizard() {
    const w = wizard();
    if (!w.data) return;
    const step = STEPS[w.step] || STEPS[0];
    const panels = { store: "Store", model: "Model", answers: "Answers", rerank: "Rerank", review: "Review", install: "Install" };
    Object.entries(panels).forEach(([key, name]) => {
        elements[`setupWizardStep${name}`]?.classList.toggle("hidden", step !== key);
    });
    const installing = step === "install";
    elements.setupWizardNav?.classList.toggle("hidden", installing);
    elements.setupWizardBack?.classList.toggle("invisible", w.step === 0);
    elements.setupWizardNext?.classList.toggle("hidden", step === "review");
    elements.setupWizardFinish?.classList.toggle("hidden", step !== "review");
    elements.setupWizardSteps?.querySelectorAll("[data-step]").forEach((button) => {
        const index = STEPS.indexOf(button.dataset.step);
        const active = index === w.step;
        const done = index < w.step || (w.phase === "done" && index === STEPS.length - 1);
        if (active) button.setAttribute("aria-current", "step");
        else button.removeAttribute("aria-current");
        button.dataset.done = String(done);
        button.disabled = w.locked || index > w.reached;
        const mark = button.querySelector(".setup-step__mark");
        if (mark) mark.textContent = done ? "✓" : String(index + 1);
        button.setAttribute("aria-label", `Step ${index + 1}: ${button.querySelector("span:last-child")?.textContent || ""}${done ? ", done" : ""}`);
    });
    if (step === "store") renderStores();
    if (step === "model") renderModels();
    if (step === "answers") renderAnswers();
    if (step === "rerank") renderRerankers();
    if (step === "review") renderReview();
    if (step === "install") renderInstall();
}

function goToStep(next, { validate = true } = {}) {
    const w = wizard();
    if (w.locked && next < STEPS.length - 1) return;
    if (validate && next > w.step) {
        if (STEPS[w.step] === "store" && w.stores.length === 0) {
            showWizardError("Choose at least one vector database.");
            return;
        }
        if (STEPS[w.step] === "model" && !selectedModel()) {
            showWizardError("Choose at least one embedding model.");
            return;
        }
    }
    showWizardError("");
    w.step = Math.max(0, Math.min(STEPS.length - 1, next));
    w.reached = Math.max(w.reached, w.step);
    renderSetupWizard();
    focusHeading();
}

function changeChoices() {
    const w = wizard();
    w.poller?.stop();
    w.locked = false;
    w.phase = "idle";
    w.lost = false;
    w.step = STEPS.indexOf("review");
    showWizardError("");
    renderSetupWizard();
    focusHeading();
}

async function submitReview(event) {
    event?.preventDefault?.();
    const w = wizard();
    if (w.step !== STEPS.indexOf("review") || w.locked) return;
    if (!selectedModel() || !w.defaultStore) {
        showWizardError("Choose a vector database and an embedding model.");
        return;
    }
    const plan = currentPlan();
    if (plan.containerNeeded && w.data?.installer?.available === false) return;
    w.lastBody = plan.body;
    w.choices = plan.choices;
    if (!plan.hasWork) {
        await finalizeSetup(plan.choices, { direct: true });
        return;
    }
    await startInstall(plan.body);
}

async function startInstall(body) {
    const w = wizard();
    showWizardError("");
    w.locked = true;
    w.phase = "starting";
    w.installation = null;
    w.lost = false;
    w.step = STEPS.indexOf("install");
    w.reached = w.step;
    renderSetupWizard();
    focusHeading();
    try {
        const response = await adminMutationRequest(adminInstallationsUrl(), { method: "POST", body: JSON.stringify(body) });
        w.installation = response?.installation || null;
        w.phase = "running";
        renderSetupWizard();
        beginPolling();
    } catch (error) {
        const normalized = normalizeError(error);
        if (normalized.sessionExpired) return;
        if (normalized.code === "INSTALLATION_RUNNING") {
            // Another page started it: follow that one.
            w.phase = "running";
            renderSetupWizard();
            beginPolling();
        } else if (normalized.code === "INSTALLER_UNAVAILABLE") {
            w.phase = "nohelper";
            w.manual = { reason: normalized.message, ...(normalized.details?.manual ? { manual: normalized.details.manual } : {}) };
            renderSetupWizard();
        } else {
            w.phase = "error";
            w.errorMessage = normalized.message;
            renderSetupWizard();
        }
    }
}

async function retryInstall() {
    const w = wizard();
    // The same request again: what is installed already is skipped. After a reload there is no request, only the items.
    await startInstall(w.lastBody || bodyFromInstallation(w.installation, w.data));
}

function beginPolling() {
    const w = wizard();
    w.poller?.stop();
    w.poller = createInstallPoller({
        onUpdate: (installation) => {
            w.installation = installation;
            w.phase = "running";
            renderInstallIfShown();
        },
        onLost: (lost) => { w.lost = lost; renderInstallIfShown(); },
        onGone: () => {
            // The server restarted: what it had installed stays, so ask for the same again.
            w.phase = "error";
            w.errorMessage = "The server restarted during the installation. Try again: what is installed already is skipped.";
            renderInstallIfShown();
        },
        onDone: (installation) => {
            w.installation = installation;
            if (installation.status === "succeeded") void finalizeSetup();
            else {
                w.phase = "failed";
                renderInstallIfShown();
            }
        },
    });
    w.poller.start();
}

function renderInstallIfShown() {
    if (wizard().data) renderSetupWizard();
}

/** Saves the defaults (POST /v1/admin/setup-wizard) with the answers kept with the installation. */
async function finalizeSetup(choicesArg, { direct = false } = {}) {
    const w = wizard();
    const choices = choicesArg || w.installation?.choices || w.choices;
    if (!choices?.embedding || !choices.vectorStoreId) {
        w.phase = "finishError";
        w.errorMessage = "The choices of this installation are not known. Go back and choose again.";
        renderSetupWizard();
        return;
    }
    const onDone = w.onDone;
    if (!direct) {
        w.phase = "finishing";
        renderSetupWizard();
    } else if (elements.setupWizardFinish) {
        elements.setupWizardFinish.disabled = true;
    }
    try {
        const result = await adminMutationRequest(adminSetupWizardUrl(), { method: "POST", body: JSON.stringify(setupWizardBody(choices)) });
        if (direct) {
            closeSetupWizard();
            showToast(`Setup finished. ${describeSample(result?.sample)}`.trim(), "success");
            onDone?.(result);
            return;
        }
        w.result = result;
        w.phase = "done";
        renderSetupWizard();
        elements.setupWizardInstallActions?.querySelector("[data-open-panel]")?.focus();
    } catch (error) {
        const normalized = normalizeError(error);
        if (normalized.code === "SETUP_DONE") {
            closeSetupWizard();
            showToast("The setup was finished by another admin meanwhile. The defaults are under Settings.", "info");
            onDone?.(null);
            return;
        }
        if (normalized.sessionExpired) return;
        if (direct) {
            showWizardError(normalized.message);
            renderSetupWizard();
        } else {
            w.phase = "finishError";
            w.errorMessage = normalized.message;
            renderSetupWizard();
        }
    }
}

function finishAndOpen() {
    const w = wizard();
    const onDone = w.onDone;
    const result = w.result;
    closeSetupWizard();
    onDone?.(result);
}

export function bindSetupWizardEvents() {
    elements.setupWizardLater?.addEventListener("click", () => {
        // Nothing is saved: the server keeps the setup pending, so it shows again on the next sign-in or reload.
        closeSetupWizard();
        showToast("Setup postponed: it shows again the next time you open the panel.", "info");
    });
    elements.setupWizardBack?.addEventListener("click", () => goToStep(wizard().step - 1));
    elements.setupWizardNext?.addEventListener("click", () => goToStep(wizard().step + 1));
    elements.setupWizardSteps?.addEventListener("click", (event) => {
        const button = event.target.closest?.("[data-step]");
        if (!button || button.disabled) return;
        const index = STEPS.indexOf(button.dataset.step);
        if (index !== wizard().step) goToStep(index, { validate: false });
    });
    elements.setupWizardSample?.addEventListener("change", () => { wizard().createSample = elements.setupWizardSample.checked; });
    elements.setupWizardForm?.addEventListener("submit", (event) => { void submitReview(event); });
}
