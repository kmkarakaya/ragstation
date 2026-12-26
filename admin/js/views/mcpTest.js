import { clearNode, createEl, setButtonLoading } from "../dom.js";
import { isPassageOfLastSearch, mcpDocumentsLimit, mcpDocumentsPicker, mcpDocumentsSchemaLimit, mcpDocumentList, mcpToolArguments, mcpToolFields, parseMcpResponse, passageChoiceLabel, readablePassages } from "../mcpProtocol.js";
import { settingValues } from "./settings.js";
import { API, elements, state } from "../state.js";

// ---- "MCP test" in the "MCP" tab: the panel as an MCP client of POST /v1/rag/mcp ----
// The server is stateless (no MCP session), so every call is one JSON-RPC request with the chosen access key.
// The fields of a tool are not drawn from a list the panel keeps: they come from that tool's own inputSchema as
// tools/list returned it (mcpToolFields), so a tool that takes nothing draws nothing and an argument the panel has
// no control for still draws a plain one.

// Read when a call is made, not when this module loads: state.js imports the views that import this one, so
// API is still being initialised here.
const mcpUrl = () => `${API.rag}/mcp`;
const PROTOCOL_VERSION = "2025-06-18";
// The tool whose answer names the collection's documents. It is named here because the documents field has to ask
// one tool for them; which fields a *called* tool takes is never named here, only read from its schema.
const DOCUMENTS_TOOL = "ragstation_list_documents";
const FIELD_CLASS = "w-full p-2 border border-slate-200 rounded-lg text-sm";

// `connected` is what the two steps hang on: the call block is on the screen only while it is true. The key it
// connects with is not kept here: the MCP tab's one picker (useMcpKey) holds it in `state.useInApp.mcpKeyId`,
// like the code picker holds the Code samples tab's.
// `values` holds what each field holds, by argument name, for every tool seen in this connection: a field the
// chosen tool does not take is simply not drawn, and its value is not sent, so choosing another tool and coming
// back finds what was typed still there.
const mcp = { collectionId: null, tools: [], passages: [], values: {}, documents: null, loadingDocuments: false, nextId: 1, connected: false };
// The two controls whose notes change while the user works (the passage picker and the documents picker), and the
// documents field's own nodes; null while the tool on screen has no such field.
let passageView = null;
let documentsView = null;

function selectedKey() {
    return state.useInApp.keys.find((key) => key.id === state.useInApp.mcpKeyId) || null;
}

function log(title, value) {
    const block = `// ${title}\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}\n\n`;
    elements.useMcpLog.textContent += block;
    elements.useMcpLog.scrollTop = elements.useMcpLog.scrollHeight;
}

function setStatus(text) {
    elements.useMcpStatus.textContent = text;
}

/** The status of the call step, under its own button: a result belongs to the button that produced it. */
function setCallStatus(text) {
    elements.useMcpCallStatus.textContent = text;
}

async function rpc(method, params) {
    const key = selectedKey();
    if (!key) throw new Error("Choose an access key first.");
    const body = { jsonrpc: "2.0", id: mcp.nextId++, method, params };
    log(`→ ${method}`, body);
    const response = await fetch(mcpUrl(), {
        method: "POST",
        headers: {
            Authorization: `Bearer ${key.key}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": PROTOCOL_VERSION,
        },
        body: JSON.stringify(body),
        credentials: "omit",
    });
    const text = await response.text();
    let message;
    try {
        message = parseMcpResponse(text);
    } catch {
        message = null;
    }
    log(`← ${method} (HTTP ${response.status})`, message ?? text);
    if (!response.ok) throw new Error(message?.message || message?.error?.message || `HTTP ${response.status}`);
    if (message?.error) throw new Error(message.error.message || "MCP error");
    return message?.result;
}

/**
 * The tab's one key picker, at the top of the tab. Which key it holds is the loader's (`pickedKeyId` in
 * useInApp.js), so this only draws it and keeps the connection to what it can still do: with no key, no connection.
 */
function renderKeyChoice() {
    const select = elements.useMcpKey;
    clearNode(select);
    const keys = state.useInApp.keys;
    if (keys.length === 0) {
        const option = createEl("option", "", "No access key");
        option.value = "";
        select.appendChild(option);
    }
    keys.forEach((key) => {
        const option = createEl("option", "", key.name);
        option.value = key.id;
        select.appendChild(option);
    });
    select.value = state.useInApp.mcpKeyId;
    select.disabled = keys.length === 0;
    elements.btnUseMcpConnect.disabled = keys.length === 0;
}

function renderTools() {
    const select = elements.useMcpTool;
    clearNode(select);
    mcp.tools.forEach((tool) => {
        const option = createEl("option", "", tool.title ? `${tool.title} (${tool.name})` : tool.name);
        option.value = tool.name;
        select.appendChild(option);
    });
    select.value = mcp.tools[0]?.name || "";
    select.disabled = mcp.tools.length === 0;
    elements.btnUseMcpCall.disabled = mcp.tools.length === 0;
    renderToolFields();
}

/** The tool the picker holds, or null before a connection and after it is lost. */
function currentTool() {
    return mcp.tools.find((tool) => tool.name === elements.useMcpTool?.value) || null;
}

function resetTools() {
    mcp.tools = [];
    mcp.values = {};
    mcp.documents = null;
    mcp.loadingDocuments = false;
    // A document list still on its way belongs to the connection being dropped: loadDocuments checks this.
    mcp.documentsGeneration = (mcp.documentsGeneration || 0) + 1;
    renderTools();
    mcp.passages = [];
    renderPassageChoice();
}

/**
 * The second step, on the screen only once the first worked. Everything a call needs is inside that block, so
 * hiding it takes the whole step out of the way instead of leaving a disabled button behind, and every way the
 * connection can be lost (`disconnect`) goes through here.
 */
function renderCallStep() {
    elements.useMcpCallSection?.classList.toggle("hidden", !mcp.connected);
    if (!mcp.connected) setCallStatus("");
}

/** The connection is gone: the tools listed with it are not the next ones, and the call step goes with them. */
function disconnect() {
    mcp.connected = false;
    resetTools();
    renderCallStep();
}

// ---- the fields of the chosen tool ----

/** One note line under a field: the panel's own words, or the tool's own text for that argument. */
function noteLine(box, text = "") {
    const node = createEl("p", "mt-1 text-xs text-slate-500", text);
    box.appendChild(node);
    return node;
}

/** The id a field's control gets: the argument's name, so the page's own labels can point at it. */
function fieldId(field) {
    return `useMcpField-${field.name}`;
}

/**
 * The fields of the tool the picker holds, from its inputSchema. Nothing is drawn from a list of tools the panel
 * keeps: no properties, no fields; a control the panel has none for is a plain field, so the argument is at least
 * visible and can be filled.
 */
function renderToolFields() {
    const host = elements.useMcpFields;
    if (!host) return;
    clearNode(host);
    passageView = null;
    documentsView = null;
    const tool = currentTool();
    if (!tool) return;
    const fields = mcpToolFields(tool);
    if (fields.length === 0) {
        noteLine(host, `${tool.name} takes no arguments: call it as it is.`);
        return;
    }
    fields.forEach((field) => host.appendChild(renderField(tool, field)));
}

/** One argument: its label, its control and its note(s). */
function renderField(tool, field) {
    const box = createEl("div");
    const label = createEl("label", "block text-xs font-medium text-slate-500 mb-1", `${field.name} (${field.required ? "required" : "optional"})`);
    label.htmlFor = fieldId(field);
    box.appendChild(label);
    if (field.control === "passage") renderPassageControl(box, field);
    else if (field.control === "documents") renderDocumentsControl(box, field, label);
    else {
        renderPlainControl(box, field);
        if (field.description) noteLine(box, field.description);
    }
    return box;
}

/** A field the panel has no special control for: a number, a checkbox, a list of lines, a JSON object or plain text. */
function renderPlainControl(box, field) {
    const value = mcp.values[field.name];
    if (field.control === "boolean") {
        const input = createEl("input", "h-4 w-4");
        input.type = "checkbox";
        input.id = fieldId(field);
        input.checked = value === true;
        input.addEventListener("change", () => { mcp.values[field.name] = input.checked; });
        box.appendChild(input);
        return;
    }
    // A list of lines and a JSON object are both typed in as text; everything else is a single-line field.
    const multiline = field.control === "lines" || field.control === "json";
    const input = createEl(multiline ? "textarea" : "input", FIELD_CLASS);
    input.id = fieldId(field);
    if (field.control === "number") {
        input.type = "number";
        input.step = "1";
        if (field.min !== undefined) input.min = String(field.min);
        if (field.max !== undefined) input.max = String(field.max);
    } else if (!multiline) {
        input.type = "text";
    }
    input.value = value === undefined || value === null ? "" : String(value);
    input.addEventListener("input", () => { mcp.values[field.name] = input.value; });
    box.appendChild(input);
}

/**
 * A passage id: the field itself (an id pasted from anywhere still reaches the call) and, under it, the passages
 * of the last search to pick from, each with its file and its location. Choosing one writes its passageId into
 * the field; the note under it says whether what is there is one of them (the server answers PASSAGE_NOT_FOUND
 * for anything else).
 */
function renderPassageControl(box, field) {
    const input = createEl("input", `${FIELD_CLASS} font-mono`);
    input.type = "text";
    input.id = fieldId(field);
    input.autocomplete = "off";
    input.value = mcp.values[field.name] === undefined || mcp.values[field.name] === null ? "" : String(mcp.values[field.name]);
    input.addEventListener("input", () => {
        mcp.values[field.name] = input.value;
        renderPassageNote();
    });
    box.appendChild(input);

    const choice = createEl("select", `${FIELD_CLASS} bg-white`);
    choice.id = `${fieldId(field)}-choice`;
    choice.addEventListener("change", () => {
        input.value = choice.value;
        mcp.values[field.name] = choice.value;
        renderPassageNote();
    });
    const choiceLabel = createEl("label", "mt-2 block text-xs font-medium text-slate-500 mb-1", "A passage of the last search (fills the field above)");
    choiceLabel.htmlFor = choice.id;
    box.appendChild(choiceLabel);
    box.appendChild(choice);

    if (field.description) noteLine(box, field.description);
    const note = noteLine(box);
    passageView = { field, input, choice, note };
    renderPassageChoice();
}

/** Fills the passage picker of the field on screen, from the passages of the last search. */
function renderPassageChoice() {
    if (!passageView) return;
    const { choice } = passageView;
    clearNode(choice);
    const placeholder = createEl("option", "", mcp.passages.length === 0
        ? "No search yet: run the search tool first"
        : "Choose a passage…");
    placeholder.value = "";
    choice.appendChild(placeholder);
    mcp.passages.forEach((passage, index) => {
        const option = createEl("option", "", `${index + 1}. ${passageChoiceLabel(passage)}`);
        option.value = passage.passageId;
        choice.appendChild(option);
    });
    choice.value = "";
    choice.disabled = mcp.passages.length === 0;
    renderPassageNote();
}

/** One line under the passage id field: what it is for, and whether this value is one the last search returned. */
function renderPassageNote() {
    if (!passageView) return;
    const { field, note } = passageView;
    const value = mcp.values[field.name] || "";
    let text;
    if (String(value).trim() === "") {
        text = mcp.passages.length === 0
            ? "Only the read-around tool takes it: run the search tool first, then pick one of its passages."
            : `Not set. ${mcp.passages.length} passage${mcp.passages.length === 1 ? "" : "s"} of the last search can be picked below.`;
    } else if (isPassageOfLastSearch(mcp.passages, value)) {
        text = "One of the passages of the last search.";
    } else if (mcp.passages.length === 0) {
        text = "Not checked: run the search tool to see whether this is a passage of this collection.";
    } else {
        text = "Not one of the passages of the last search: the server answers PASSAGE_NOT_FOUND unless it is an id this collection's search issued.";
    }
    note.textContent = text;
}

/** The passages of the last search, offered to the read-around: its passageId is what that tool takes, and nothing else. */
function rememberPassages(result) {
    mcp.passages = readablePassages(result?.structuredContent?.passages);
    renderPassageChoice();
}

// ---- the documents field of a search ----

/** The picker's own classes. The rows are the panel's check-box rows: the audit log's pickers are drawn the same way. */
const DOCUMENTS_ROW_CLASS = "flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1 text-sm text-slate-800 transition-colors hover:bg-slate-50";
const DOCUMENTS_CHECK_CLASS = "mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 disabled:cursor-not-allowed disabled:opacity-50";
const DOCUMENTS_LIST_CLASS = "mt-1 max-h-64 space-y-1 overflow-auto rounded-xl border border-slate-200 bg-white p-2";
const DOCUMENTS_CLEAR_CLASS = "shrink-0 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold uppercase tracking-wider text-slate-600 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50";

/** The empty document list, one array for every render, so a render never draws the rows again for nothing. */
const NO_DOCUMENTS = [];

/**
 * The documents a search is limited to: the collection's document names as a list of check boxes, the way the panel
 * lets a user choose several things elsewhere (the audit log's pickers). Choosing and un-choosing one document is
 * the same click on its row (or the space bar on it, so the keyboard does the same), and **Clear** puts the whole
 * choice back in one click; nothing here is a gesture to guess. A name is drawn as text and never as markup,
 * because it is whatever whoever uploaded the document wrote.
 *
 * The names are what the list-documents tool answers for this collection (not an admin route: the field shows the
 * assistant exactly what it would send), and at most the server's limit of them can be picked. None picked means
 * the whole collection is searched, which is what the tool does when the argument is left out.
 */
function renderDocumentsControl(box, field, label) {
    // The label above names the group of check boxes; a `for` points at one control, and there is no one here.
    label.id = `useMcpLabel-${field.name}`;
    label.htmlFor = "";
    const head = createEl("div", "flex items-start justify-between gap-2");
    head.appendChild(createEl("p", "text-xs text-slate-500", "Check the documents to search in."));
    const clear = createEl("button", DOCUMENTS_CLEAR_CLASS, "Clear");
    clear.type = "button";
    clear.id = `${fieldId(field)}-clear`;
    clear.addEventListener("click", () => {
        if (!documentsView) return;
        mcp.values[documentsView.field.name] = [];
        renderDocuments();
    });
    head.appendChild(clear);
    box.appendChild(head);
    const list = createEl("div", DOCUMENTS_LIST_CLASS);
    list.id = fieldId(field);
    list.setAttribute("role", "group");
    list.setAttribute("aria-labelledby", label.id);
    box.appendChild(list);
    if (field.description) noteLine(box, field.description);
    const note = noteLine(box);
    documentsView = { field, list, note, clear, rows: [], names: NO_DOCUMENTS };
    // Once per connection: the names are the same for every call of this key.
    if (!mcp.documents && !mcp.loadingDocuments) {
        mcp.loadingDocuments = true;
        void loadDocuments();
    }
    renderDocuments();
}

/** How many of them the server takes: the schema's own number when it states one, else the server's setting. */
function documentsLimit(tool = currentTool()) {
    return mcpDocumentsLimit(tool, settingValues().maxSearchFiles);
}

/** Where that number comes from, for the note: the tool's own schema, or the panel's *Files per search* setting. */
function documentsLimitLabel(tool = currentTool()) {
    return mcpDocumentsSchemaLimit(tool) ? "this tool's schema" : "Files per search";
}

/**
 * Draws the picker from what it holds: the rows, the check state of each, the count against the limit and the
 * Clear button. The rows are drawn once per document list and only their state changes after that, so a click or
 * the space bar never rebuilds the list under the user's hands (which would take the keyboard's focus with it).
 */
function renderDocuments() {
    const view = documentsView;
    if (!view) return;
    const listed = mcp.documents;
    const names = listed?.names ?? NO_DOCUMENTS;
    if (view.names !== names) {
        drawDocumentRows(view, names);
        view.names = names;
    }
    const state = mcpDocumentsPicker({
        names,
        chosen: Array.isArray(mcp.values[view.field.name]) ? mcp.values[view.field.name] : [],
        limit: documentsLimit(),
        limitLabel: documentsLimitLabel(),
        listNote: listed?.note || "",
        loading: mcp.loadingDocuments,
        error: listed?.error || "",
    });
    // What the picker shows is what a call sends: the names over the limit are out of the choice, not in it.
    mcp.values[view.field.name] = state.picked;
    state.rows.forEach((row, index) => {
        const drawn = view.rows[index];
        if (!drawn) return;
        drawn.checkbox.checked = row.checked;
        drawn.checkbox.disabled = row.disabled;
        // A document over the limit says so where it is: its whole row is greyed, not only its box.
        drawn.row.classList.toggle("cursor-pointer", !row.disabled);
        drawn.row.classList.toggle("cursor-not-allowed", row.disabled);
        drawn.row.classList.toggle("opacity-60", row.disabled);
    });
    view.clear.disabled = !state.clearable;
    view.list.classList.toggle("hidden", state.rows.length === 0);
    view.note.textContent = state.note;
}

/** One check box row per document name, each wired to the choice; a name is text and never markup. */
function drawDocumentRows(view, names) {
    clearNode(view.list);
    view.rows = names.map((name) => {
        const row = createEl("label", DOCUMENTS_ROW_CLASS);
        const checkbox = createEl("input", DOCUMENTS_CHECK_CLASS);
        checkbox.type = "checkbox";
        checkbox.value = name;
        row.appendChild(checkbox);
        row.appendChild(createEl("span", "min-w-0 flex-1 break-all", name));
        checkbox.addEventListener("change", () => {
            // The field may be gone by now (another tool chosen, the connection lost); then there is nothing to change.
            if (!documentsView || documentsView !== view) return;
            const current = Array.isArray(mcp.values[view.field.name]) ? mcp.values[view.field.name] : [];
            mcp.values[view.field.name] = checkbox.checked
                ? [...current, name]
                : current.filter((item) => item !== name);
            renderDocuments();
        });
        view.list.appendChild(row);
        return { row, checkbox };
    });
}

/** The collection's documents, once per connection: what the list-documents tool answers for the key's collection. */
async function loadDocuments() {
    const generation = mcp.documentsGeneration;
    mcp.loadingDocuments = true;
    renderDocuments();
    let documents;
    try {
        const result = await rpc("tools/call", { name: DOCUMENTS_TOOL, arguments: {} });
        // A tool error (the server's own sentence for it) is not an empty collection: the field says what happened.
        documents = result?.isError
            ? { names: [], note: "", fileCount: 0, error: toolErrorText(result) || "the tool returned an error" }
            : { ...mcpDocumentList(result), error: "" };
    } catch (error) {
        documents = { names: [], note: "", fileCount: 0, error: error.message };
    }
    // The connection changed while the list was on its way (another key, lost, connected again): the answer is the
    // old collection's, so it is dropped and the new connection loads its own.
    if (generation !== mcp.documentsGeneration) return;
    mcp.documents = documents;
    mcp.loadingDocuments = false;
    // The field may be gone by now (another tool chosen, the connection lost): renderDocuments does nothing then.
    renderDocuments();
}

/**
 * Called when the tool picker changes: the fields on screen belong to the tool that was chosen before, so they
 * are drawn again from the new one's schema. What was typed stays in `mcp.values` for when it is chosen again.
 */
function onToolChanged() {
    renderToolFields();
}

async function connect() {
    elements.useMcpLog.textContent = "";
    disconnect();
    try {
        setButtonLoading(elements.btnUseMcpConnect, true, "Connecting...");
        setStatus("");
        const init = await rpc("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "ragstation-admin-panel", version: "1" } });
        const listed = await rpc("tools/list", {});
        mcp.tools = Array.isArray(listed?.tools) ? listed.tools : [];
        renderTools();
        const server = init?.serverInfo ? `${init.serverInfo.title || init.serverInfo.name} ${init.serverInfo.version || ""}`.trim() : "the server";
        mcp.connected = true;
        renderCallStep();
        setStatus(`Connected to ${server}: ${mcp.tools.length} tool(s).`);
    } catch (error) {
        // A connection that did not work leaves the second step out of the way: nothing to call it with.
        disconnect();
        setStatus(`Failed: ${error.message}`);
    } finally {
        setButtonLoading(elements.btnUseMcpConnect, false);
    }
}

async function callTool() {
    const tool = currentTool();
    if (!tool) return;
    try {
        setButtonLoading(elements.btnUseMcpCall, true, "Calling...");
        const result = await rpc("tools/call", { name: tool.name, arguments: mcpToolArguments(tool, mcp.values) });
        const passages = result?.structuredContent?.passages;
        // A search's passages are what the read-around can be pointed at, so they are kept from its answer alone.
        if (!result?.isError) rememberPassages(result);
        setCallStatus(result?.isError
            ? `The tool returned an error: ${toolErrorText(result) || "see the answer below"}`
            : Array.isArray(passages) ? `${tool.name}: ${passages.length} passage(s).` : `${tool.name}: done.`);
    } catch (error) {
        setCallStatus(`Failed: ${error.message}`);
    } finally {
        setButtonLoading(elements.btnUseMcpCall, false);
    }
}

/** The tool's own answer for a failed call (PASSAGE_NOT_FOUND and its sentence), shown as it comes. */
function toolErrorText(result) {
    const content = Array.isArray(result?.content) ? result.content : [];
    const text = content.find((item) => item?.type === "text")?.text;
    return typeof text === "string" ? text : "";
}

/**
 * Called after the keys are (re)loaded: shows the picker and the test to admins and keeps both on the open collection.
 */
export function renderMcpTest(manage) {
    if (!elements.useMcpSection) return;
    elements.useMcpSection.classList.toggle("hidden", !manage);
    elements.useMcpKeySection?.classList.toggle("hidden", !manage);
    if (mcp.collectionId !== state.useInApp.collectionId) {
        mcp.collectionId = state.useInApp.collectionId;
        elements.useMcpLog.textContent = "";
        setStatus("");
        disconnect();
    }
    renderKeyChoice();
    renderCallStep();
}

/**
 * Called when the tab's key picker changes (the handler is in useInApp.js, which owns the samples this connection
 * is for): the tools were listed with the old key, so the connection and the call step go with it.
 */
export function resetMcpConnection() {
    disconnect();
    setStatus("");
}

export function setupMcpTest() {
    elements.btnUseMcpConnect?.addEventListener("click", connect);
    elements.btnUseMcpCall?.addEventListener("click", callTool);
    elements.useMcpTool?.addEventListener("change", onToolChanged);
}
