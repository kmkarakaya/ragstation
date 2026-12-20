import { clearNode, createEl, setButtonLoading } from "../dom.js";
import { isPassageOfLastSearch, mcpToolArguments, parseMcpResponse, passageChoiceLabel, readablePassages } from "../mcpProtocol.js";
import { API, elements, state } from "../state.js";

// ---- "MCP test" in the "AI assistants" tab: the panel as an MCP client of POST /v1/rag/mcp ----
// The server is stateless (no MCP session), so every call is one JSON-RPC request with the chosen access key.

// Read when a call is made, not when this module loads: state.js imports the views that import this one, so
// API is still being initialised here.
const mcpUrl = () => `${API.rag}/mcp`;
const PROTOCOL_VERSION = "2025-06-18";

// `connected` is what the two steps hang on: the call block is on the screen only while it is true. The key it
// connects with is not kept here: the AI assistants tab's one picker (useMcpKey) holds it in `state.useInApp.mcpKeyId`,
// like the code picker holds the Use in your app tab's.
const mcp = { collectionId: null, tools: [], passages: [], nextId: 1, connected: false };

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
    select.disabled = mcp.tools.length === 0;
    elements.btnUseMcpCall.disabled = mcp.tools.length === 0;
}

function resetTools() {
    mcp.tools = [];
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

/** The passages of the last search, offered to the read-around: its passageId is what that tool takes, and nothing else. */
function rememberPassages(result) {
    mcp.passages = readablePassages(result?.structuredContent?.passages);
    renderPassageChoice();
}

/**
 * The picker of the last search's passages, each with its file and its location. Choosing one writes its
 * passageId into the field; the field itself still takes an id pasted from anywhere, and says so when the value is
 * not one of the search's (the read-around answers PASSAGE_NOT_FOUND for anything else).
 */
function renderPassageChoice() {
    const select = elements.useMcpPassageChoice;
    if (!select) return;
    clearNode(select);
    const placeholder = createEl("option", "", mcp.passages.length === 0
        ? "No search yet: run the search tool first"
        : "Choose a passage…");
    placeholder.value = "";
    select.appendChild(placeholder);
    mcp.passages.forEach((passage, index) => {
        const option = createEl("option", "", `${index + 1}. ${passageChoiceLabel(passage)}`);
        option.value = passage.passageId;
        select.appendChild(option);
    });
    select.value = "";
    select.disabled = mcp.passages.length === 0;
    renderPassageNote();
}

/** One line under the passage id field: what it is for, and whether this value is one the last search returned. */
function renderPassageNote() {
    const note = elements.useMcpPassageNote;
    if (!note) return;
    const value = elements.useMcpPassageId?.value || "";
    let text;
    if (value.trim() === "") {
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

/** Called after the keys are (re)loaded: shows the picker and the test to admins and keeps both on the open collection. */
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
    const tool = mcp.tools.find((item) => item.name === elements.useMcpTool.value);
    if (!tool) return;
    try {
        setButtonLoading(elements.btnUseMcpCall, true, "Calling...");
        const result = await rpc("tools/call", { name: tool.name, arguments: mcpToolArguments(tool, { question: elements.useMcpQuestion.value, k: elements.useMcpK.value, passageId: elements.useMcpPassageId.value }) });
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
    // The picker writes the passage id into the field; the field is read back on every change, so a pasted id is
    // checked against the last search too.
    elements.useMcpPassageChoice?.addEventListener("change", () => {
        elements.useMcpPassageId.value = elements.useMcpPassageChoice.value;
        renderPassageNote();
    });
    elements.useMcpPassageId?.addEventListener("input", renderPassageNote);
}
