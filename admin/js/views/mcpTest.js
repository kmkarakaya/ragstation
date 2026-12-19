import { clearNode, createEl, setButtonLoading } from "../dom.js";
import { mcpToolArguments, parseMcpResponse } from "../mcpProtocol.js";
import { API, elements, state } from "../state.js";

// ---- "MCP test" in the "Use in your app" tab: the panel as an MCP client of POST /v1/rag/mcp ----
// The server is stateless (no MCP session), so every call is one JSON-RPC request with the chosen access key.

// Read when a call is made, not when this module loads: state.js imports the views that import this one, so
// API is still being initialised here.
const mcpUrl = () => `${API.rag}/mcp`;
const PROTOCOL_VERSION = "2025-06-18";

const mcp = { collectionId: null, keyId: "", tools: [], nextId: 1 };

function selectedKey() {
    return state.useInApp.keys.find((key) => key.id === mcp.keyId) || null;
}

function log(title, value) {
    const block = `// ${title}\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}\n\n`;
    elements.useMcpLog.textContent += block;
    elements.useMcpLog.scrollTop = elements.useMcpLog.scrollHeight;
}

function setStatus(text) {
    elements.useMcpStatus.textContent = text;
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

function renderKeys() {
    const select = elements.useMcpKey;
    clearNode(select);
    const keys = state.useInApp.keys;
    if (!keys.some((key) => key.id === mcp.keyId)) {
        // The chosen key is gone: the tools listed with it are not the next key's, so connect again first.
        mcp.keyId = keys.at(-1)?.id || "";
        resetTools();
    }
    if (keys.length === 0) {
        const option = createEl("option", "", "No access key: create one above");
        option.value = "";
        select.appendChild(option);
    }
    keys.forEach((key) => {
        const option = createEl("option", "", key.name);
        option.value = key.id;
        select.appendChild(option);
    });
    select.value = mcp.keyId;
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
}

/** Called after the keys are (re)loaded: shows the section to admins and keeps it on the open collection. */
export function renderMcpTest(manage) {
    if (!elements.useMcpSection) return;
    elements.useMcpSection.classList.toggle("hidden", !manage);
    if (mcp.collectionId !== state.useInApp.collectionId) {
        mcp.collectionId = state.useInApp.collectionId;
        elements.useMcpLog.textContent = "";
        setStatus("");
        resetTools();
    }
    renderKeys();
}

async function connect() {
    elements.useMcpLog.textContent = "";
    resetTools();
    try {
        setButtonLoading(elements.btnUseMcpConnect, true, "Connecting...");
        setStatus("");
        const init = await rpc("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "ragstation-admin-panel", version: "1" } });
        const listed = await rpc("tools/list", {});
        mcp.tools = Array.isArray(listed?.tools) ? listed.tools : [];
        renderTools();
        const server = init?.serverInfo ? `${init.serverInfo.title || init.serverInfo.name} ${init.serverInfo.version || ""}`.trim() : "the server";
        setStatus(`Connected to ${server}: ${mcp.tools.length} tool(s).`);
    } catch (error) {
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
        setStatus(result?.isError
            ? "The tool returned an error (see below)."
            : Array.isArray(passages) ? `${tool.name}: ${passages.length} passage(s).` : `${tool.name}: done.`);
    } catch (error) {
        setStatus(`Failed: ${error.message}`);
    } finally {
        setButtonLoading(elements.btnUseMcpCall, false);
    }
}

export function setupMcpTest() {
    elements.useMcpKey?.addEventListener("change", () => {
        mcp.keyId = elements.useMcpKey.value;
        resetTools();
        setStatus("");
    });
    elements.btnUseMcpConnect?.addEventListener("click", connect);
    elements.btnUseMcpCall?.addEventListener("click", callTool);
}
