import { adminChatSystemPromptUrl, adminMutationRequest, apiRequest } from "../api.js";
import { canAdminAction } from "../auth.js";
import { comboboxFor } from "../combobox.js";
import { confirmDialog } from "../dialog.js";
import { clearNode, createEl, formatDateTime, setButtonLoading, showErrorToast, showToast } from "../dom.js";
import { API, state } from "../state.js";
import { disposeForm, registerForm, saveTrackedForm } from "../unsavedUi.js";
import { loadModelDiscovery, renderChatLlmStatus } from "./editor.js";
import { isPromptDirty, loadDefaultPrompt, promptText, setPromptBadge, syncPromptMeta } from "./promptEditor.js";
import { SERVICE_VIEWS, loadServices } from "./services.js";

// ---- Answer generation: the tenant's chat choice (a client of /v1/admin/chat-settings) ----

export function emptyChatSettingsState() {
    return { loaded: false, loading: false, data: null, error: null, saving: false };
}

export function chatSettingsUrl() {
    return `${API.admin}/chat-settings`;
}

export async function loadChatSettings() {
    const settings = state.chatSettings;
    settings.loading = true;
    try {
        settings.data = await apiRequest(chatSettingsUrl());
        settings.error = null;
        settings.loaded = true;
    } catch (error) {
        settings.error = error;
    } finally {
        settings.loading = false;
        renderChatSettings();
        renderChatLlmStatus();
    }
}

/** "gemma3:4b via Ollama" for the chat LLM that answers Query, or why there is none. */
export function describeChatSettings(data) {
    if (!data) return "Chat LLM status unavailable.";
    if (data.source === "none") return "Not configured: Query is disabled (retrieve-only).";
    const service = data.serviceName || data.serviceId || "unknown service";
    return `${data.model} via ${service}`;
}

export function chatServiceName(id) {
    if (!id) return "";
    return state.chatServices.items.find((service) => service.id === id)?.name
        || state.modelDiscovery.chatServices?.find((service) => service.id === id)?.name
        || (state.chatSettings.data?.serviceId === id ? state.chatSettings.data.serviceName : "")
        || id;
}

export function renderChatSettings() {
    const summary = document.getElementById("csSettingsSummary");
    if (!summary) return;
    const settings = state.chatSettings;
    const data = settings.data;
    const canManage = canAdminAction("manageChatServices");
    // What the two fields hold before this redraw: whatever the code puts in below is not a change of the user's.
    const held = {
        serviceId: document.getElementById("csSettingsService").value,
        model: document.getElementById("csSettingsModel").value,
    };

    const sourceLabel = document.getElementById("csSettingsSource");
    sourceLabel.textContent = !data ? "" : {
        tenant: "Your choice",
        none: "Off: retrieve-only",
    }[data.source] || "";

    if (settings.error && !data) {
        summary.textContent = "Could not load the chat choice.";
    } else if (!data) {
        summary.textContent = "Loading the chat choice...";
    } else {
        summary.textContent = data.source === "none"
            ? "No chat LLM: Query is disabled (retrieve-only). Choose a chat service and a model below to enable it."
            : `Query answers with ${describeChatSettings(data)}.`;
    }

    const statusBox = document.getElementById("csSettingsStatus");
    const status = data?.status;
    const showStatus = Boolean(data && data.source !== "none" && status?.message);
    statusBox.classList.toggle("hidden", !showStatus);
    if (showStatus) {
        statusBox.className = `rounded-lg border p-2 text-xs ${status.ok ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-amber-200 bg-amber-50 text-amber-800"}`;
        statusBox.textContent = status.message;
    }

    // Service choices: every chat service added in the panel.
    const select = document.getElementById("csSettingsService");
    const previous = select.value;
    clearNode(select);
    const choices = state.chatServices.items.filter((service) => service.configured !== false);
    if (choices.length === 0) {
        const option = createEl("option", "", "No chat service yet: add one below");
        option.value = "";
        select.appendChild(option);
    }
    choices.forEach((service) => {
        const option = createEl("option", "", service.name);
        option.value = service.id;
        select.appendChild(option);
    });
    const preferred = previous && choices.some((service) => service.id === previous)
        ? previous
        : data?.serviceId && choices.some((service) => service.id === data.serviceId) ? data.serviceId : choices[0]?.id || "";
    select.value = preferred;

    const modelInput = document.getElementById("csSettingsModel");
    if (!modelInput.dataset.touched) modelInput.value = data?.model || "";
    syncChatSettingsModels();
    trackChatSettingsForm(held);

    [select, modelInput, document.getElementById("btnCsSettingsSave")].forEach((control) => {
        control.disabled = !canManage || choices.length === 0;
    });
    const resetButton = document.getElementById("btnCsSettingsReset");
    resetButton.disabled = !canManage || data?.source !== "tenant";
    resetButton.classList.toggle("opacity-50", resetButton.disabled);
    const saveButton = document.getElementById("btnCsSettingsSave");
    saveButton.classList.toggle("opacity-50", saveButton.disabled);
    if (!canManage) saveButton.title = "Your role cannot choose the chat LLM.";
    else saveButton.removeAttribute("title");
}

/** The tracking of the chat choice form (null until the view is drawn once). */
let chatSettingsTracker = null;

function readChatSettingsForm() {
    return {
        serviceId: document.getElementById("csSettingsService").value,
        model: document.getElementById("csSettingsModel").value.trim(),
    };
}

/**
 * The chat choice joins the panel's unsaved-changes tracking. It is registered once and every redraw takes as
 * baseline what the code itself put into the fields (`held` is what they held before), so only what the person
 * typed or picked is a change of theirs.
 */
function trackChatSettingsForm(held) {
    if (!chatSettingsTracker) {
        chatSettingsTracker = registerForm({
            id: "chat-settings",
            name: "the chat choice",
            scope: "session",
            root: document.getElementById("csSettingsForm"),
            read: readChatSettingsForm,
            baseline: readChatSettingsForm(),
            restore: (values) => {
                const select = document.getElementById("csSettingsService");
                select.value = values.serviceId ?? "";
                const model = document.getElementById("csSettingsModel");
                model.value = values.model ?? "";
                delete model.dataset.touched;
                syncChatSettingsModels();
            },
            save: () => saveChatSettings(),
            dot: { view: "chat-services" },
            fields: () => ({ serviceId: document.getElementById("csSettingsService"), model: document.getElementById("csSettingsModel") }),
        });
    }
    const filled = readChatSettingsForm();
    const baseline = { ...chatSettingsTracker.baseline() };
    if (filled.serviceId !== held.serviceId) baseline.serviceId = filled.serviceId;
    if (filled.model !== held.model) baseline.model = filled.model;
    chatSettingsTracker.setBaseline(baseline);
}

/** The chat service chosen in the chat settings form, as GET /v1/admin/models chatServices lists it. */
function selectedChatServiceEntry() {
    const select = document.getElementById("csSettingsService");
    return (state.modelDiscovery.chatServices || []).find((service) => service.id === select?.value) || null;
}

/** Suggestions of the chat model field: the models of the selected chat service. */
export function chatSettingsModelOptions() {
    return selectedChatServiceEntry()?.models || [];
}

/** Model suggestions of the selected chat service (GET /v1/admin/models chatServices). */
export function syncChatSettingsModels() {
    const select = document.getElementById("csSettingsService");
    const hint = document.getElementById("csSettingsModelHint");
    if (!select || !hint) return;
    const entry = selectedChatServiceEntry();
    const models = chatSettingsModelOptions();
    comboboxFor(document.getElementById("csSettingsModel"))?.refresh();
    hint.textContent = !entry
        ? "Type the model name."
        : !entry.reachable
            ? `The service is not reachable now${entry.error ? ` (${entry.error})` : ""}; you can still save, Query reports the problem.`
            : models.length > 0
                ? `${models.length} model(s) offered by this service. Pick a chat model, not an embedding model.`
                : "This service does not list its models; type the model name.";
}

/** True when the chat choice was saved, so a guard knows whether it may go on. */
export async function saveChatSettings() {
    const serviceId = document.getElementById("csSettingsService").value;
    const model = document.getElementById("csSettingsModel").value.trim();
    if (!serviceId || !model) {
        showToast("Choose a chat service and type a model.", "error");
        return false;
    }
    const saveButton = document.getElementById("btnCsSettingsSave");
    state.chatSettings.saving = true;
    setButtonLoading(saveButton, true, "Saving...");
    try {
        const data = await adminMutationRequest(chatSettingsUrl(), { method: "PUT", body: JSON.stringify({ serviceId, model }) });
        state.chatSettings.data = data?.settings ?? state.chatSettings.data;
        document.getElementById("csSettingsModel").dataset.touched = "";
        showToast(`Query now answers with ${describeChatSettings(state.chatSettings.data)}.`, "success");
        (Array.isArray(data?.warnings) ? data.warnings : [])
            .filter((warning) => !state.chatServices.warnings.includes(warning))
            .forEach((warning) => showToast(warning, "info", { durationMs: 10000 }));
        await loadServices(SERVICE_VIEWS.chat);
        return true;
    } catch (error) {
        const available = Array.isArray(error?.details?.availableModels) ? error.details.availableModels : [];
        if (error?.code === "CHAT_MODEL_MISSING" && available.length > 0) {
            showToast(`${error.message} Offered: ${available.slice(0, 10).join(", ")}${available.length > 10 ? ", ..." : ""}`, "error", { durationMs: 10000 });
        } else {
            // Every failed save says why; only a missing model with a list to offer has its own message.
            showErrorToast(error, "Saving the chat choice failed");
        }
        return false;
    } finally {
        state.chatSettings.saving = false;
        setButtonLoading(saveButton, false);
        renderChatSettings();
        renderChatLlmStatus();
    }
}

export async function resetChatSettings() {
    const confirmed = await confirmDialog({
        title: "Turn written answers off?",
        message: "Query then returns 503 CHAT_NOT_CONFIGURED and apps show the matching passages. Retrieve keeps working.",
        confirmLabel: "Turn answers off",
    });
    if (!confirmed) return;
    try {
        const data = await adminMutationRequest(chatSettingsUrl(), { method: "DELETE" });
        state.chatSettings.data = data?.settings ?? null;
        document.getElementById("csSettingsModel").dataset.touched = "";
        document.getElementById("csSettingsModel").value = state.chatSettings.data?.model || "";
        showToast(`Chat choice removed. ${describeChatSettings(state.chatSettings.data)}`, "success");
        await loadServices(SERVICE_VIEWS.chat);
    } catch (error) {
        showErrorToast(error, "Removing the chat choice failed");
    } finally {
        renderChatSettings();
        renderChatLlmStatus();
    }
}

// ---- Default system prompt: what collections without their own prompt use (a client of /v1/admin/chat-settings/system-prompt) ----

const dpEl = (id) => document.getElementById(id);

/** The tracking of the default prompt editor (null until the card is drawn once). */
let defaultPromptTracker = null;

/**
 * The default prompt joins the panel's unsaved-changes tracking. The card keeps what the server holds in
 * `dataset.saved`, so that — and nothing else — is the baseline: text the person typed stays dirty across a
 * redraw, and a card that was only filled is clean.
 */
function trackDefaultPromptForm(text) {
    if (!defaultPromptTracker) {
        defaultPromptTracker = registerForm({
            id: "default-prompt",
            name: "the default prompt",
            scope: "session",
            root: dpEl("dpForm"),
            read: () => ({ prompt: promptText(dpEl("dpText")) }),
            baseline: { prompt: String(text.dataset.saved ?? "").trim() },
            restore: (values) => {
                dpEl("dpText").value = values.prompt ?? "";
                syncDefaultPromptControls();
            },
            save: () => saveDefaultPrompt(),
            dot: { view: "chat-services" },
            fields: () => ({ prompt: dpEl("dpText") }),
        });
    }
    defaultPromptTracker.setBaseline({ prompt: String(text.dataset.saved ?? "").trim() });
}

/** Fills the card from the loaded prompt; the text is kept while the user has unsaved edits of it. */
export function renderDefaultPrompt() {
    const text = dpEl("dpText");
    if (!text) return;
    const { data, error } = state.defaultPrompt;
    if (data && (!text.dataset.ready || !isPromptDirty(text, text.dataset.saved))) text.value = data.systemPrompt;
    if (data) {
        text.dataset.ready = "1";
        text.dataset.saved = data.systemPrompt;
    }
    trackDefaultPromptForm(text);
    syncDefaultPromptControls();
    const errorBox = dpEl("dpError");
    errorBox.textContent = error && !data ? "Could not load the default prompt." : "";
    errorBox.classList.toggle("hidden", !(error && !data));
}

/** Badge, buttons, counter and notes from the loaded prompt and what is typed now (never touches the text). */
function syncDefaultPromptControls() {
    const text = dpEl("dpText");
    if (!text) return;
    const info = state.defaultPrompt.data;
    const canManage = canAdminAction("manageChatServices");
    const dirty = Boolean(info) && isPromptDirty(text, info.systemPrompt);
    setPromptBadge(dpEl("dpBadge"), !info ? "" : info.source === "tenant" ? "Custom" : "RAGStation default", info?.source === "tenant" ? "custom" : "default");
    dpEl("dpMeta").textContent = info?.source === "tenant" && info.updatedAt
        ? `Saved${info.updatedBy ? ` by ${info.updatedBy}` : ""} ${formatDateTime(info.updatedAt)}`
        : "";
    text.disabled = !canManage || !info;
    const save = dpEl("btnDpSave");
    save.disabled = !canManage || !info || !dirty || !text.value.trim();
    save.classList.toggle("opacity-50", save.disabled);
    save.title = canManage ? "" : "Your role cannot change the default prompt.";
    const reset = dpEl("btnDpReset");
    reset.disabled = !canManage || info?.source !== "tenant";
    reset.classList.toggle("opacity-50", reset.disabled);
    syncPromptMeta({ textarea: text, counter: dpEl("dpCounter"), warning: dpEl("dpWarning"), unsaved: dpEl("dpUnsaved"), saved: info?.systemPrompt ?? "" });
}

/** After sign-out: the card shows nothing of the previous session. */
export function resetDefaultPromptCard() {
    const text = dpEl("dpText");
    if (!text) return;
    defaultPromptTracker = null;
    disposeForm("default-prompt");
    text.value = "";
    delete text.dataset.ready;
    delete text.dataset.saved;
}

/** True when the prompt was saved, so a guard knows whether it may go on. */
async function saveDefaultPrompt() {
    const value = promptText(dpEl("dpText"));
    if (!value) {
        showToast("The prompt cannot be empty. Use Restore RAGStation default to follow the built-in prompt.", "error");
        return false;
    }
    const button = dpEl("btnDpSave");
    setButtonLoading(button, true, "Saving...");
    try {
        state.defaultPrompt.data = await adminMutationRequest(adminChatSystemPromptUrl(), { method: "PUT", body: JSON.stringify({ systemPrompt: value }) });
        dpEl("dpText").value = state.defaultPrompt.data.systemPrompt;
        showToast("Default prompt saved. Collections without their own prompt use it from the next question.", "success");
        return true;
    } catch (error) {
        showErrorToast(error, "Saving the default prompt failed");
        return false;
    } finally {
        setButtonLoading(button, false);
        renderDefaultPrompt();
    }
}

async function restoreDefaultPrompt() {
    const confirmed = await confirmDialog({
        title: "Restore the RAGStation default prompt?",
        message: "Your default prompt is removed. Collections without their own prompt use the RAGStation prompt again.",
        confirmLabel: "Restore default",
    });
    if (!confirmed) return;
    const button = dpEl("btnDpReset");
    setButtonLoading(button, true, "Restoring...");
    try {
        state.defaultPrompt.data = await adminMutationRequest(adminChatSystemPromptUrl(), { method: "DELETE" });
        dpEl("dpText").value = state.defaultPrompt.data.systemPrompt;
        showToast("The RAGStation default prompt is in use again.", "success");
    } catch (error) {
        showErrorToast(error, "Restoring the default prompt failed");
    } finally {
        setButtonLoading(button, false);
        renderDefaultPrompt();
    }
}

export function bindChatSettingsEvents() {
    // Both Save buttons of a card go through its tracking, so the saved values become the baseline whichever was
    // pressed (admin/js/unsavedUi.js saveTrackedForm).
    dpEl("dpForm")?.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!dpEl("btnDpSave").disabled) void saveTrackedForm("default-prompt");
    });
    dpEl("dpText")?.addEventListener("input", () => syncDefaultPromptControls());
    dpEl("btnDpReset")?.addEventListener("click", () => void restoreDefaultPrompt());
    document.getElementById("csSettingsForm")?.addEventListener("submit", (event) => {
        event.preventDefault();
        void saveTrackedForm("chat-settings");
    });
    document.getElementById("btnCsSettingsReset")?.addEventListener("click", () => resetChatSettings());
    document.getElementById("csSettingsService")?.addEventListener("change", () => syncChatSettingsModels());
    document.getElementById("csSettingsModel")?.addEventListener("input", (event) => {
        event.target.dataset.touched = "1";
    });
}

/** Opens the Chat services view: the services, the tenant's choice and the models to choose from. */
export async function loadChatServicesView() {
    // The default prompt is shown as soon as it arrives: it does not wait for the model lists, which ask every
    // service for its models and can take as long as the slowest service.
    const prompt = loadDefaultPrompt().then(() => renderDefaultPrompt());
    await Promise.all([loadServices(SERVICE_VIEWS.chat), loadChatSettings(), loadModelDiscovery()]);
    renderChatSettings();
    await prompt;
}
