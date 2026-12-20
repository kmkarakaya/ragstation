import { adminAccessKeyUrl, adminAuditMcpUsageUrl, adminCollectionAccessKeysUrl, adminCollectionSnippetsUrl, adminMutationRequest, apiRequest, normalizeError } from "../api.js";
import { settingValues } from "./settings.js";
import { canAdminAction } from "../auth.js";
import { confirmDialog } from "../dialog.js";
import { clearNode, copyToClipboard, createBadge, createButton, createEl, formatDateTime, getStatusColor, setButtonLoading, showErrorToast, showToast } from "../dom.js";
import { elements, state } from "../state.js";
import { renderMcpSetup, setupMcpSetup } from "./mcpSetup.js";
import { renderMcpTest, resetMcpConnection, setupMcpTest } from "./mcpTest.js";

// ---- The two tabs that read the access keys and the generated code: "Use in your app" (the app and website code)
// and "AI assistants" (everything about the collection's MCP server). Both are a client of the same two APIs: the
// collection's access keys and the server's generated samples (GET .../collections/:id/snippets), which say which of
// their samples is for an app and which is for an AI assistant (`audience`), so the panel keeps no list of ids.

const SNIPPET_LABEL_FALLBACK = "Code";

function canManageKeys() {
    return canAdminAction("manageAccessKeys");
}

function emptyUseInAppState(collectionId = null) {
    // mode "": the server's default (a written answer when a chat LLM is ready, else the passages).
    return {
        collectionId, keys: [], keysWarnings: [], snippets: null, keyId: "", kind: state.useInApp?.kind || "chat-widget", mode: "",
        mcpSnippets: null, mcpKeyId: "",
        mcpUsage: [], mcpUsageRetention: null, mcpUsageError: null,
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

/** "Use in your app": the collection's keys and the code an app or a website runs. Nothing of the AI assistants tab. */
export async function loadUseInAppTab() {
    if (!openCollection()) return;
    const manage = canManageKeys();
    // Only admins see keys; the code's warnings tell everyone else what to do (from the API).
    elements.useKeysSection?.classList.toggle("hidden", !manage);
    elements.btnUseKeyNew?.classList.toggle("hidden", !manage);
    if (manage) await loadAccessKeys();
    else renderKeysAndMcp();
    await loadSnippets();
}

/**
 * "AI assistants": the same keys, for the one picker at the top of the tab, then the two MCP samples of the picked
 * one. It loads nothing the Use in your app tab shows, and vice versa: switching tabs loads what that tab shows.
 */
export async function loadAssistantsTab() {
    if (!openCollection()) return;
    const manage = canManageKeys();
    if (manage) await loadAccessKeys();
    else renderKeysAndMcp();
    // The MCP use of each key comes from the audit log (GET /audit-log/mcp-usage), for every role signed in.
    await loadMcpUsage();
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
            // The AI assistants tab works with another key now: the tools it listed were the old key's, and the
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
 * How each of the collection's keys is used over MCP (GET /v1/admin/audit-log/mcp-usage). The numbers are the
 * server's, counted from the audit rows it still keeps; a key with no MCP call is simply not in the answer.
 */
async function loadMcpUsage() {
    const collectionId = state.useInApp.collectionId;
    try {
        const data = await apiRequest(adminAuditMcpUsageUrl(collectionId));
        if (state.useInApp.collectionId !== collectionId) return;
        state.useInApp.mcpUsage = Array.isArray(data?.mcpUsage) ? data.mcpUsage : [];
        state.useInApp.mcpUsageRetention = Number.isFinite(data?.logRetentionDays) ? data.logRetentionDays : null;
        state.useInApp.mcpUsageError = null;
    } catch (error) {
        if (state.useInApp.collectionId !== collectionId) return;
        state.useInApp.mcpUsage = [];
        state.useInApp.mcpUsageRetention = null;
        state.useInApp.mcpUsageError = normalizeError(error);
        showErrorToast(error, "Could not load the MCP use");
    }
    renderKeysAndMcp();
}

/** The keys' MCP use, by key id (the answer holds one entry per key with at least one MCP call). */
function mcpUsageByKey() {
    return new Map((state.useInApp.mcpUsage || []).map((entry) => [entry?.accessKeyId, entry]));
}

/**
 * What the counts cover, in one line: the calls that leave an audit row, and how long the server keeps its rows
 * (`logRetentionDays`). The two listing tools and the protocol's own requests leave none, so a key an assistant has
 * used can still have no counted call; the line says so instead of leaving the numbers unexplained.
 */
function renderMcpUsageNote() {
    const note = elements.useMcpUsageNote;
    if (!note) return;
    const { mcpUsage, mcpUsageRetention, mcpUsageError } = state.useInApp;
    const what = "MCP use counts the calls that leave an audit row: a search, a read-around, and a request the key's rate limit turned away. Listing the collections or the documents leaves none.";
    const text = mcpUsageError || mcpUsage.length === 0 ? null
        : Number.isFinite(mcpUsageRetention)
            ? `${what} Entries older than ${mcpUsageRetention} day${mcpUsageRetention === 1 ? "" : "s"} are deleted daily.`
            : `${what} This server keeps every row.`;
    note.textContent = text || "";
    note.classList.toggle("hidden", !text);
}

/** One line of the MCP use of a key: its calls and how they went, or that it has none. Null when unknown. */
function renderMcpUseLine(usage) {
    const line = createEl("div", "flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500");
    if (!usage) {
        // Not "no MCP call yet": the calls that leave no audit row (the listing tools) are not in these numbers,
        // so the panel cannot say whether this key was used at all (the note above says what is counted).
        line.appendChild(createEl("span", "italic", "No counted MCP call"));
        return line;
    }
    line.appendChild(createEl("span", "", `${usage.calls} MCP call${usage.calls === 1 ? "" : "s"}`));
    if (usage.succeeded > 0) line.appendChild(createBadge(`${usage.succeeded} worked`, getStatusColor("succeeded")));
    if (usage.failed > 0) line.appendChild(createBadge(`${usage.failed} failed`, getStatusColor("failed")));
    // Amber, not the rose of a failure: a refusal is the key's limit, not a broken call, and the two badges sit on
    // one line and have to be told apart (the panel's amber is its "not an error, but look" tone).
    if (usage.refused > 0) line.appendChild(createBadge(`${usage.refused} refused`, getStatusColor("warn")));
    line.appendChild(createEl("span", "", `last ${formatDateTime(usage.lastUsedAt)}`));
    return line;
}

/**
 * One card of the AI assistants tab per key of the collection that has MCP use. Admins know the collection's keys,
 * so a key with no MCP call is listed too; others see the answer's entries only (the same key names the Audit log
 * view shows them, from a route of the same capability `read`).
 */
function renderMcpUsageSection() {
    const list = elements.useMcpUsageList;
    if (!list) return;
    renderMcpUsageNote();
    clearNode(list);
    // A failed read is on the screen, not only in a toast that is gone in five seconds: an empty list next to the
    // keys would read as "no key was used", which is not what happened.
    if (state.useInApp.mcpUsageError) {
        list.appendChild(createEl("p", "text-xs text-rose-700", "Could not load the MCP use of the keys; the keys are in the Use in your app tab."));
        return;
    }
    const usage = mcpUsageByKey();
    const keys = canManageKeys() ? state.useInApp.keys : [];
    const rows = keys.map((key) => ({ name: key.name, usage: usage.get(key.id) || null }));
    const known = new Set(keys.map((key) => key.id));
    state.useInApp.mcpUsage.forEach((entry) => {
        if (!entry || known.has(entry.accessKeyId)) return;
        rows.push({ name: entry.name || entry.accessKeyId, usage: entry, deleted: entry.deleted === true });
    });
    rows.forEach((row) => {
        const item = createEl("div", "rounded-lg border border-slate-200 bg-white p-3 space-y-1");
        const title = createEl("div", "flex flex-wrap items-center gap-2");
        title.appendChild(createEl("span", "text-sm font-bold text-slate-800", row.name));
        if (row.deleted) title.appendChild(createBadge("deleted", getStatusColor("muted")));
        item.appendChild(title);
        item.appendChild(renderMcpUseLine(row.usage));
        list.appendChild(item);
    });
}

/**
 * The AI assistants tab with no key to work with — a collection that has none, or a user who may not read one. The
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

/** Everything drawn from the collection's keys: their cards, the AI assistants tab's MCP use and its test. */
function renderKeysAndMcp() {
    renderAccessKeys();
    renderMcpUsageSection();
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
    elements.useKeyName.focus();
}

function hideKeyForm() {
    elements.useKeyForm?.classList.add("hidden");
    if (canManageKeys()) elements.btnUseKeyNew?.classList.remove("hidden");
}

/** Lines (or commas) of the websites box; the server checks and normalizes them. */
function readOrigins() {
    return elements.useKeyOrigins.value.split(/[\n,]/).map((value) => value.trim()).filter(Boolean);
}

export async function saveAccessKey(event) {
    event?.preventDefault();
    const collectionId = state.useInApp.collectionId;
    if (!collectionId) return;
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
        showToast(keyId ? "Access key saved." : "Access key created. The code below now uses it.", "success", keyWarnings.length ? { issues: keyWarnings } : {});
        // The keys and the code again. A key is created and deleted in this tab, and the AI
        // assistants tab loads what it shows when it is opened (its samples of a key that is gone are dropped above).
        await loadUseInAppTab();
    } catch (error) {
        showErrorToast(error, "Could not save the access key");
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
        // The keys and the code again. A key is created and deleted in this tab, and the AI
        // assistants tab loads what it shows when it is opened (its samples of a key that is gone are dropped above).
        await loadUseInAppTab();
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
 * The AI assistants tab's own answer: the two samples of the key its picker holds (no mode: they are not a search).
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

/** The samples an app or a website runs: the AI assistant's samples belong to the AI assistants tab, not to this picker. */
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
    elements.btnUseKeyCancel?.addEventListener("click", hideKeyForm);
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
        elements.useTabBtn?.click();
    });
    // The AI assistants tab's picker: the two setup samples carry this key and the test signs in with it.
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
