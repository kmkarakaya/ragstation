import { adminAccessKeyUrl, adminCollectionAccessKeysUrl, adminCollectionSnippetsUrl, adminMutationRequest, apiRequest } from "../api.js";
import { settingValues } from "./settings.js";
import { canAdminAction } from "../auth.js";
import { confirmDialog } from "../dialog.js";
import { clearNode, copyToClipboard, createButton, createEl, formatDateTime, setButtonLoading, showErrorToast, showToast } from "../dom.js";
import { elements, state } from "../state.js";
import { disposeForm, guardNavigation, registerForm } from "../unsavedUi.js";
import { renderMcpSetup, setupMcpSetup } from "./mcpSetup.js";
import { renderMcpTest, resetMcpConnection, setupMcpTest } from "./mcpTest.js";

// ---- The three tabs that read the access keys and the generated code: "Access keys" (the collection's keys, the
// only tab that makes or deletes one), "Code samples" (the code an app or a website runs, with the key it carries)
// and "MCP" (everything about the collection's MCP server). All three are a client of the same two APIs: the
// collection's access keys and the server's generated samples (GET .../collections/:id/snippets), which say which of
// their samples is for an app and which is for an AI assistant (`audience`), so the panel keeps no list of ids.
// The keys are one list in one state (state.useInApp.keys) fetched by one function (loadAccessKeys) and drawn for
// all three tabs: a key made in the Access keys tab is in the other two tabs' pickers without a reload.

const SNIPPET_LABEL_FALLBACK = "Code";

function canManageKeys() {
    return canAdminAction("manageAccessKeys");
}

function emptyUseInAppState(collectionId = null) {
    // mode "": the server's default (a written answer when a chat LLM is ready, else the passages).
    return {
        collectionId, keys: [], keysWarnings: [], snippets: null, keyId: "", kind: state.useInApp?.kind || "chat-widget", mode: "",
        mcpSnippets: null, mcpKeyId: "",
    };
}

/**
 * The key a tab works with once the collection's keys are known: the picked one while it still exists, else the
 * newest. A collection with one key picks it by itself, and one with none leaves the picker empty.
 */
function pickedKeyId(keys, current) {
    return keys.some((key) => key.id === current) ? current : (keys.at(-1)?.id || "");
}

/** The key with its middle hidden, so a screen share does not show it whole. */
function maskKey(key) {
    return key.length > 16 ? `${key.slice(0, 8)}...${key.slice(-4)}` : key;
}

/** Messages of { code, message } notices, as the API returns them. */
function messagesOf(notices) {
    return (Array.isArray(notices) ? notices : []).map((notice) => notice?.message).filter(Boolean);
}

function renderList(listElement, items) {
    clearNode(listElement);
    items.forEach((text) => listElement.appendChild(createEl("li", "", text)));
    listElement.classList.toggle("hidden", items.length === 0);
}

/** Starts the two tabs on the open collection: an empty state for another one, and the key form closed. */
function openCollection() {
    const collection = state.selectedCollection;
    if (!collection) return false;
    if (state.useInApp.collectionId !== collection.id) {
        state.useInApp = emptyUseInAppState(collection.id);
        hideKeyForm();
    }
    return true;
}

/** Only admins see or make a key; the one who may not is told so, and the tab is not left empty. */
function syncAccessKeysTab() {
    const manage = canManageKeys();
    elements.useKeysSection?.classList.toggle("hidden", !manage);
    elements.useKeysForbidden?.classList.toggle("hidden", manage);
    elements.btnUseKeyNew?.classList.toggle("hidden", !manage);
}

/** "Access keys": the collection's keys, their cards and the form that makes one. Nothing of the other two tabs. */
export async function loadAccessKeysTab() {
    if (!openCollection()) return;
    syncAccessKeysTab();
    if (canManageKeys()) await loadAccessKeys();
    else renderKeysAndMcp();
}

/** "Code samples": the code an app or a website runs, for the key its picker holds. It reads the same key list. */
export async function loadCodeTab() {
    if (!openCollection()) return;
    if (canManageKeys()) await loadAccessKeys();
    else renderKeysAndMcp();
    await loadSnippets();
}

/**
 * "MCP": the same keys, for the one picker at the top of the tab, then the two MCP samples of the picked
 * one. It loads no sample another tab shows, and vice versa: switching tabs loads what that tab shows.
 */
export async function loadAssistantsTab() {
    if (!openCollection()) return;
    const manage = canManageKeys();
    if (manage) await loadAccessKeys();
    else renderKeysAndMcp();
    await loadMcpSnippets();
}

async function loadAccessKeys() {
    const collectionId = state.useInApp.collectionId;
    try {
        const data = await apiRequest(adminCollectionAccessKeysUrl(collectionId));
        if (state.useInApp.collectionId !== collectionId) return;
        state.useInApp.keys = Array.isArray(data?.accessKeys) ? data.accessKeys : [];
        state.useInApp.keysWarnings = Array.isArray(data?.warnings) ? data.warnings : [];
        // Both tabs keep their own picked key, by the same rule; a deleted one falls back to the newest.
        state.useInApp.keyId = pickedKeyId(state.useInApp.keys, state.useInApp.keyId);
        const picked = state.useInApp.mcpKeyId;
        state.useInApp.mcpKeyId = pickedKeyId(state.useInApp.keys, picked);
        if (picked !== state.useInApp.mcpKeyId) {
            // The MCP tab works with another key now: the tools it listed were the old key's, and the
            // samples of a key that is gone must not stay in the state to be drawn by anything.
            resetMcpConnection();
            state.useInApp.mcpSnippets = null;
            renderMcpSetup(canManageKeys());
        }
    } catch (error) {
        if (state.useInApp.collectionId !== collectionId) return;
        state.useInApp.keys = [];
        showErrorToast(error, "Could not load the access keys");
    }
    renderKeysAndMcp();
}

/**
 * The MCP tab with no key to work with — a collection that has none, or a user who may not read one. The
 * picker is out of the way, the note says what is missing and where it comes from, and the MCP test's buttons stay
 * on the screen looking disabled (mcpTest.js) instead of offering a connection that cannot be made.
 */
function renderNoKeyState(manage) {
    const note = elements.useMcpNoKeyNote;
    if (!note) return;
    const withoutKey = !manage || state.useInApp.keys.length === 0;
    elements.useMcpKeySection?.classList.toggle("hidden", withoutKey);
    note.classList.toggle("hidden", !withoutKey);
    if (withoutKey) {
        elements.useMcpNoKeyText.textContent = manage
            ? "This collection has no access key, and an AI assistant cannot connect without one."
            : "An AI assistant connects with an access key. Only an admin can see or create one, so ask an admin for a key for this collection.";
        elements.linkUseMcpCreateKey?.classList.toggle("hidden", !manage);
    }
}

/** Everything drawn from the collection's keys: their cards, the MCP tab's picker, samples and test. */
function renderKeysAndMcp() {
    renderAccessKeys();
    renderMcpTest(canManageKeys());
    renderNoKeyState(canManageKeys());
}

function renderAccessKeys() {
    const { keys, keysWarnings } = state.useInApp;
    const manage = canManageKeys();
    renderList(elements.useKeysWarnings, manage ? messagesOf(keysWarnings) : []);
    clearNode(elements.useKeysList);
    keys.forEach((key) => elements.useKeysList.appendChild(renderKeyItem(key)));
    renderKeyChoice();
}

function renderKeyItem(key) {
    const item = createEl("div", "rounded-lg border border-slate-200 bg-white p-3 space-y-2");
    const top = createEl("div", "flex flex-wrap items-center justify-between gap-2");
    top.appendChild(createEl("span", "text-sm font-bold text-slate-800", key.name));
    const actions = createEl("div", "flex flex-wrap gap-2");
    const small = "px-3 py-1 rounded-lg text-xs font-bold border border-slate-200 text-slate-700 hover:bg-slate-100";
    actions.appendChild(createButton("Copy key", small, () => copyText(key.key, "Access key copied.")));
    actions.appendChild(createButton("Edit", small, () => showKeyForm(key)));
    actions.appendChild(createButton("Delete", "px-3 py-1 rounded-lg text-xs font-bold text-red-600 hover:bg-red-50", () => deleteAccessKey(key)));
    top.appendChild(actions);
    item.appendChild(top);

    item.appendChild(createEl("code", "block font-mono text-xs text-slate-600", maskKey(key.key)));
    // What the key can do, in the server's words (from its websites, its limit and the server's settings).
    const notes = createEl("ul", "list-disc space-y-1 pl-5 text-xs text-slate-600");
    (key.notes || []).forEach((note) => notes.appendChild(createEl("li", "", note)));
    item.appendChild(notes);
    const keyWarnings = createEl("ul", "list-disc space-y-1 rounded-lg border border-amber-200 bg-amber-50 p-2 pl-6 text-xs text-amber-800");
    messagesOf(key.warnings).forEach((message) => keyWarnings.appendChild(createEl("li", "", message)));
    if (keyWarnings.childElementCount > 0) item.appendChild(keyWarnings);
    item.appendChild(createEl("p", "text-xs text-slate-500", key.lastUsedAt ? `Last used ${formatDateTime(key.lastUsedAt)}` : "Not used yet"));
    return item;
}

function showKeyForm(key = null) {
    if (!elements.useKeyForm) return;
    elements.useKeyEditId.value = key?.id || "";
    elements.useKeyName.value = key?.name || "";
    elements.useKeyOrigins.value = key ? key.allowedOrigins.join("\n") : "";
    const serverLimit = settingValues().rateLimitPerMinute;
    elements.useKeyLimit.value = key ? String(key.maxRequestsPerMinute) : (Number.isFinite(serverLimit) ? String(serverLimit) : "");
    elements.btnUseKeySave.textContent = key ? "Save key" : "Create key";
    elements.useKeyForm.classList.remove("hidden");
    elements.btnUseKeyNew?.classList.add("hidden");
    // The form is guarded from what it was filled with: an untouched key is not dirty.
    registerForm({
        id: "access-key",
        name: `the access key${key ? ` "${key.name}"` : ""}`,
        scope: "inspector",
        root: elements.useKeyForm,
        read: readKeyForm,
        baseline: readKeyForm(),
        restore: (values) => {
            elements.useKeyName.value = values.name ?? "";
            elements.useKeyOrigins.value = values.origins ?? "";
            elements.useKeyLimit.value = values.limit ?? "";
        },
        save: () => saveAccessKey(),
        dot: { tab: "keys" },
        fields: () => ({ name: elements.useKeyName, origins: elements.useKeyOrigins, limit: elements.useKeyLimit }),
    });
    elements.useKeyName.focus();
}

function hideKeyForm() {
    disposeForm("access-key");
    elements.useKeyForm?.classList.add("hidden");
    if (canManageKeys()) elements.btnUseKeyNew?.classList.remove("hidden");
}

/** An open key form belongs to one collection: another one opening closes it (as the other tabs do). */
export function resetAccessKeyForm() {
    hideKeyForm();
}

/** Lines (or commas) of the websites box; the server checks and normalizes them. */
function readOrigins() {
    return elements.useKeyOrigins.value.split(/[\n,]/).map((value) => value.trim()).filter(Boolean);
}

/** What the key form holds now (the websites as the lines typed, so one line at a time is a change). */
function readKeyForm() {
    return {
        name: elements.useKeyName.value,
        origins: elements.useKeyOrigins.value,
        limit: elements.useKeyLimit.value,
    };
}

export async function saveAccessKey(event) {
    event?.preventDefault();
    const collectionId = state.useInApp.collectionId;
    if (!collectionId) return false;
    const keyId = elements.useKeyEditId.value;
    const body = { name: elements.useKeyName.value.trim(), allowedOrigins: readOrigins() };
    if (elements.useKeyLimit.value !== "") body.maxRequestsPerMinute = Number(elements.useKeyLimit.value);
    try {
        setButtonLoading(elements.btnUseKeySave, true, "Saving...");
        const data = keyId
            ? await adminMutationRequest(adminAccessKeyUrl(keyId), { method: "PATCH", body: JSON.stringify(body) })
            : await adminMutationRequest(adminCollectionAccessKeysUrl(collectionId), { method: "POST", body: JSON.stringify(body) });
        if (data?.accessKey?.id) state.useInApp.keyId = data.accessKey.id;
        hideKeyForm();
        const keyWarnings = Array.isArray(data?.accessKey?.warnings) ? data.accessKey.warnings : [];
        showToast(keyId ? "Access key saved." : "Access key created. The code now uses it.", "success", keyWarnings.length ? { issues: keyWarnings } : {});
        // The key list again, which is what every tab's picker is drawn from. A key is created and deleted in this
        // tab; the other two load what they show when they are opened (a key that is gone drops its samples above).
        await loadAccessKeysTab();
        return true;
    } catch (error) {
        showErrorToast(error, "Could not save the access key");
        return false;
    } finally {
        setButtonLoading(elements.btnUseKeySave, false);
    }
}

async function deleteAccessKey(key) {
    const confirmed = await confirmDialog({
        title: `Delete the access key "${key.name}"?`,
        message: "Apps and web pages that use it stop working at once. This cannot be undone.",
        confirmLabel: "Delete key",
        danger: true,
    });
    if (!confirmed) return;
    try {
        await adminMutationRequest(adminAccessKeyUrl(key.id), { method: "DELETE" });
        if (state.useInApp.keyId === key.id) state.useInApp.keyId = "";
        showToast("Access key deleted.", "success");
        // The key list again, as above: the pickers of the other two tabs are drawn from it.
        await loadAccessKeysTab();
    } catch (error) {
        showErrorToast(error, "Could not delete the access key");
    }
}

function renderKeyChoice() {
    const select = elements.useCodeKey;
    if (!select) return;
    clearNode(select);
    const placeholder = createEl("option", "", "None: a YOUR_ACCESS_KEY placeholder");
    placeholder.value = "";
    select.appendChild(placeholder);
    state.useInApp.keys.forEach((key) => {
        const option = createEl("option", "", key.name);
        option.value = key.id;
        select.appendChild(option);
    });
    select.value = state.useInApp.keyId;
    select.disabled = state.useInApp.keys.length === 0;
}

async function loadSnippets() {
    const { collectionId, keyId, mode } = state.useInApp;
    if (!collectionId) return;
    const current = () => state.useInApp.collectionId === collectionId && state.useInApp.keyId === keyId && state.useInApp.mode === mode;
    try {
        const data = await apiRequest(adminCollectionSnippetsUrl(collectionId, keyId || undefined, mode || undefined));
        if (!current()) return;
        state.useInApp.snippets = data;
    } catch (error) {
        if (!current()) return;
        state.useInApp.snippets = null;
        showErrorToast(error, "Could not load the code");
    }
    renderSnippets();
}

/**
 * The MCP tab's own answer: the two samples of the key its picker holds (no mode: they are not a search).
 * With no key the answer is not asked for at all: the server would fill the samples with a YOUR_ACCESS_KEY
 * placeholder, which is text the user must not copy into an assistant.
 */
async function loadMcpSnippets() {
    const { collectionId, mcpKeyId } = state.useInApp;
    if (!collectionId) return;
    if (!canManageKeys() || !mcpKeyId) {
        state.useInApp.mcpSnippets = null;
        renderMcpSetup(canManageKeys());
        return;
    }
    const current = () => state.useInApp.collectionId === collectionId && state.useInApp.mcpKeyId === mcpKeyId;
    try {
        const data = await apiRequest(adminCollectionSnippetsUrl(collectionId, mcpKeyId || undefined));
        if (!current()) return;
        state.useInApp.mcpSnippets = data;
    } catch (error) {
        if (!current()) return;
        state.useInApp.mcpSnippets = null;
        showErrorToast(error, "Could not load the MCP setup");
    }
    renderMcpSetup(canManageKeys());
}

/** The samples an app or a website runs: the AI assistant's samples belong to the MCP tab, not to this picker. */
function appSnippets(data) {
    return (data?.snippets || []).filter((snippet) => snippet.audience === "app");
}

function selectedSnippet() {
    const snippets = appSnippets(state.useInApp.snippets);
    return snippets.find((snippet) => snippet.id === state.useInApp.kind) || snippets[0] || null;
}

function renderSnippets() {
    const data = state.useInApp.snippets;
    const kindSelect = elements.useCodeKind;
    clearNode(kindSelect);
    appSnippets(data).forEach((snippet) => {
        const option = createEl("option", "", snippet.title || SNIPPET_LABEL_FALLBACK);
        option.value = snippet.id;
        kindSelect.appendChild(option);
    });
    const snippet = selectedSnippet();
    if (snippet) kindSelect.value = snippet.id;
    renderModeChoice(data);

    // The description and the warnings are the server's, for this code, mode and key.
    elements.useCodeDescription.textContent = snippet?.description || "";
    renderList(elements.useCodeWarnings, [...messagesOf(data?.warnings), ...messagesOf(snippet?.warnings)]);
    elements.useCodeBlock.textContent = snippet?.code || "";
    elements.btnUseCodeCopy.disabled = !snippet;
    elements.btnUseCodeDownload.classList.toggle("hidden", !snippet?.fileName);
    if (snippet?.fileName) elements.btnUseCodeDownload.textContent = `Download ${snippet.fileName}`;
}

/** Written answer (query) or passages only (retrieve); a written answer needs the tenant's chat LLM. */
function renderModeChoice(data) {
    const select = elements.useCodeMode;
    if (!select) return;
    clearNode(select);
    const query = createEl("option", "", data?.queryAvailable ? "Written answers" : "Written answers (needs a chat LLM)");
    query.value = "query";
    query.disabled = !data?.queryAvailable;
    const retrieve = createEl("option", "", "Passages only");
    retrieve.value = "retrieve";
    select.append(query, retrieve);
    select.value = data?.mode || "retrieve";
    select.disabled = !data;
}

async function copyText(text, message) {
    if (await copyToClipboard(text)) showToast(message, "success");
    else showToast("Could not copy: select the text and copy it by hand.", "error");
}

function downloadSnippet() {
    const snippet = selectedSnippet();
    if (!snippet?.fileName) return;
    const url = URL.createObjectURL(new Blob([snippet.code], { type: "text/plain;charset=utf-8" }));
    const link = createEl("a");
    link.href = url;
    link.download = snippet.fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function setupUseInAppTab() {
    elements.btnUseKeyNew?.addEventListener("click", () => showKeyForm());
    // Cancel closes the key form; with unsaved values it asks first, like any other way of leaving it.
    elements.btnUseKeyCancel?.addEventListener("click", () => {
        void guardNavigation(async () => hideKeyForm());
    });
    elements.useKeyForm?.addEventListener("submit", saveAccessKey);
    elements.useCodeKey?.addEventListener("change", () => {
        state.useInApp.keyId = elements.useCodeKey.value;
        loadSnippets();
    });
    elements.useCodeMode?.addEventListener("change", () => {
        state.useInApp.mode = elements.useCodeMode.value;
        loadSnippets();
    });
    elements.useCodeKind?.addEventListener("change", () => {
        state.useInApp.kind = elements.useCodeKind.value;
        renderSnippets();
    });
    // The no-key note sends the user to the tab where a key is created, through its own tab button.
    elements.linkUseMcpCreateKey?.addEventListener("click", (event) => {
        event.preventDefault();
        elements.keysTabBtn?.click();
    });
    // The MCP tab's picker: the two setup samples carry this key and the test signs in with it.
    elements.useMcpKey?.addEventListener("change", () => {
        state.useInApp.mcpKeyId = elements.useMcpKey.value;
        resetMcpConnection();
        loadMcpSnippets();
    });
    elements.btnUseCodeCopy?.addEventListener("click", () => {
        const snippet = selectedSnippet();
        if (snippet) copyText(snippet.code, `${snippet.title} code copied.`);
    });
    elements.btnUseCodeDownload?.addEventListener("click", downloadSnippet);
    setupMcpSetup();
    setupMcpTest();
}
