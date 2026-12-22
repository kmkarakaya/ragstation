import { adminCollectionUrl, adminMutationRequest } from "../api.js";
import { canAdminAction } from "../auth.js";
import { switchView } from "../dashboard.js";
import { confirmDialog } from "../dialog.js";
import { setButtonLoading, showErrorToast, showToast } from "../dom.js";
import { state } from "../state.js";
import { loadChatSettings } from "./chatSettings.js";
import { loadAdminCollectionDetail, mergeCollectionIntoState } from "./collections.js";
import { disposeForm, guardNavigation, registerForm } from "../unsavedUi.js";
import { activateTab, requestCloseInspector } from "./inspector.js";
import { isPromptDirty, loadDefaultPrompt, promptText, setPromptBadge, syncPromptMeta } from "./promptEditor.js";

// ---- "Chatbot prompt" tab: the collection's own system prompt for Query answers (a client of PATCH /v1/admin/collections/:id).
// The text shown is the collection's effectiveSystemPrompt (its own, else the tenant default, else the built-in one);
// the API says which (systemPromptSource). Nothing here decides what a prompt may contain. ----

let shownCollectionId = null;

const el = (id) => document.getElementById(id);

/** Forget what the editor shows (a different collection is opened). */
export function resetChatbotTab() {
    shownCollectionId = null;
    disposeForm("collection-prompt");
    const text = el("cbText");
    if (text) {
        text.value = "";
        delete text.dataset.saved;
    }
    el("cbError")?.classList.add("hidden");
}

/**
 * The prompt editor joins the panel's unsaved-changes tracking. Its baseline is the prompt the tab shows as
 * saved (the same one its own "Unsaved changes" note compares against), so a tab that was only opened is clean.
 */
function trackChatbotForm(text) {
    registerForm({
        id: "collection-prompt",
        name: "the collection's prompt",
        scope: "inspector",
        root: el("cbForm"),
        read: () => ({ prompt: promptText(el("cbText")) }),
        baseline: { prompt: String(text.dataset.saved ?? "").trim() },
        restore: (values) => {
            el("cbText").value = values.prompt ?? "";
            syncChatbotControls();
        },
        save: () => saveChatbotPrompt(),
        dot: { tab: "chatbot" },
        fields: () => ({ prompt: el("cbText") }),
    });
}

function savedPrompt() {
    return state.selectedCollection?.effectiveSystemPrompt ?? "";
}

export function hasUnsavedChatbotChanges() {
    const text = el("cbText");
    return Boolean(state.selectedCollection) && shownCollectionId === state.selectedCollection.id && isPromptDirty(text, savedPrompt());
}

/** Answers are off for this tenant: no chat LLM is chosen. */
function answersAreOff() {
    return state.chatSettings.data?.source === "none";
}

const SOURCE_BADGE = {
    collection: ["Custom", "custom"],
    tenant: ["Default (Chat services)", "default"],
    builtin: ["Default (RAGStation)", "default"],
};

/** Fills the tab from the selected collection; the text is kept while the user has unsaved edits of it. */
export function renderChatbotTab() {
    const collection = state.selectedCollection;
    const text = el("cbText");
    if (!collection || !text) return;

    if (shownCollectionId !== collection.id || !isPromptDirty(text, text.dataset.saved)) {
        text.value = savedPrompt();
    }
    shownCollectionId = collection.id;
    text.dataset.saved = savedPrompt();
    trackChatbotForm(text);
    syncChatbotControls();
}

/** Badge, buttons, counter and notes from the collection and what is typed now (never touches the text). */
function syncChatbotControls() {
    const collection = state.selectedCollection;
    const text = el("cbText");
    if (!collection || !text) return;

    const [label, tone] = SOURCE_BADGE[collection.systemPromptSource] || ["", "default"];
    setPromptBadge(el("cbBadge"), label, tone);

    const canEdit = canAdminAction("updateCollection");
    const off = answersAreOff();
    const dirty = isPromptDirty(text, savedPrompt());
    el("cbNoLlm").classList.toggle("hidden", !off);
    el("cbRoleNote").classList.toggle("hidden", canEdit);
    text.disabled = !canEdit || off;
    const save = el("btnCbSave");
    save.disabled = !canEdit || off || !dirty || !text.value.trim();
    save.classList.toggle("opacity-50", save.disabled);
    const reset = el("btnCbReset");
    reset.disabled = !canEdit || off || collection.systemPromptSource !== "collection";
    reset.classList.toggle("opacity-50", reset.disabled);
    reset.title = collection.systemPromptSource === "collection" ? "" : "This collection already follows the default prompt.";

    syncPromptMeta({ textarea: text, counter: el("cbCounter"), warning: el("cbWarning"), unsaved: el("cbUnsaved"), saved: savedPrompt() });
}

/** Opens the tab: the prompt limits and signal, the chat choice and the collection's current prompt come fresh from the API. */
export async function loadChatbotTab() {
    const collection = state.selectedCollection;
    if (!collection) return;
    const id = collection.id;
    renderChatbotTab();
    const failures = [];
    const loads = [loadAdminCollectionDetail(id).then(
        (detail) => {
            if (state.selectedCollection?.id !== id) return;
            mergeCollectionIntoState({ systemPrompt: undefined, ...detail });
        },
        (error) => {
            failures.push("the collection's prompt");
            showErrorToast(error, "Could not load the collection's prompt");
        },
    )];
    if (!state.defaultPrompt.loaded) loads.push(loadDefaultPrompt());
    if (!state.chatSettings.loaded) loads.push(loadChatSettings());
    await Promise.all(loads);
    // Without the default prompt's info the length limit and the no-answer warning cannot be shown: say so.
    if (state.defaultPrompt.error) failures.push("the prompt limits (length, no-answer signal)");
    if (state.selectedCollection?.id !== id || state.activeTab !== "chatbot") return;
    const error = el("cbError");
    if (error) {
        error.textContent = failures.length ? `Could not load ${failures.join(" and ")}. Open the tab again to retry.` : "";
        error.classList.toggle("hidden", failures.length === 0);
    }
    renderChatbotTab();
}

async function patchPrompt(body, successMessage, button, busyLabel) {
    const id = state.selectedCollection?.id;
    if (!id) return false;
    setButtonLoading(button, true, busyLabel);
    try {
        const data = await adminMutationRequest(adminCollectionUrl(id), { method: "PATCH", body: JSON.stringify(body) });
        if (data?.collection) {
            // A prompt that follows the default comes back without `systemPrompt`: drop the old one.
            mergeCollectionIntoState({ systemPrompt: undefined, ...data.collection });
        }
        // The editor now shows what the server says applies.
        const text = el("cbText");
        if (text && state.selectedCollection?.id === id) text.value = savedPrompt();
        showToast(successMessage, "success");
        return true;
    } catch (error) {
        showErrorToast(error, "Saving the prompt failed");
        return false;
    } finally {
        setButtonLoading(button, false);
        renderChatbotTab();
    }
}

/** True when the prompt was saved, so a guard knows whether it may go on. */
async function saveChatbotPrompt() {
    const text = el("cbText");
    const value = promptText(text);
    if (!value) {
        showToast("The prompt cannot be empty. Use Back to default to follow the default prompt.", "error");
        return false;
    }
    return patchPrompt({ systemPrompt: value }, "Prompt saved. It applies to the next question.", el("btnCbSave"), "Saving...");
}

async function backToDefault() {
    const followsTenant = state.defaultPrompt.data?.source === "tenant";
    const confirmed = await confirmDialog({
        title: "Go back to the default prompt?",
        message: `This collection's own prompt is removed and it follows ${followsTenant ? "the default prompt from Chat services" : "the RAGStation default prompt"} again.`,
        confirmLabel: "Back to default",
    });
    if (!confirmed) return;
    await patchPrompt({ systemPrompt: null }, "This collection follows the default prompt again.", el("btnCbReset"), "Working...");
}

async function tryInPlayground() {
    // Unsaved edits of this prompt are saved first, so the Try it tab tries what is on screen.
    if (hasUnsavedChatbotChanges() && !el("btnCbSave").disabled) {
        if (!(await saveChatbotPrompt())) return;
    }
    // The tab is another place in the panel, and the collection's other forms may still hold changes.
    void guardNavigation(() => activateTab("playground"));
}

export function setupChatbotTab() {
    el("cbForm")?.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!el("btnCbSave").disabled) void saveChatbotPrompt();
    });
    el("cbText")?.addEventListener("input", () => syncChatbotControls());
    el("btnCbReset")?.addEventListener("click", () => void backToDefault());
    el("btnCbPlayground")?.addEventListener("click", () => void tryInPlayground());
    // A link to another view: whatever the panel holds unsaved is asked about before the view changes.
    el("linkChatbotChatServices")?.addEventListener("click", (event) => {
        event.preventDefault();
        void guardNavigation(async () => {
            if (!(await requestCloseInspector())) return;
            switchView("chat-services");
        });
    });
}
