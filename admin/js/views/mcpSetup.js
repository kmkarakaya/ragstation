import { copyToClipboard, showToast } from "../dom.js";
import { elements, state } from "../state.js";

// ---- The MCP setup in the "AI assistants" tab: the two agent-neutral samples of the snippets API ----
// Both texts, their titles and their descriptions come from GET .../collections/:id/snippets (the samples whose
// `audience` is "mcp"): the panel writes none of them and names no assistant, so every client shows the server's
// text (the snippets are generated there for that reason). Shown only to those who manage access keys, like the
// MCP test below: a setup carries a key, and only an admin may read one.

const MCP_SAMPLES = [
    { id: "mcp-connection", section: "useMcpConnectionSection", title: "useMcpConnectionTitle", description: "useMcpConnectionDescription", block: "useMcpConnectionBlock", keyName: "useMcpConnectionKeyName" },
    { id: "mcp-setup-prompt", section: "useMcpPromptSection", title: "useMcpPromptTitle", description: "useMcpPromptDescription", block: "useMcpPromptBlock", keyName: "useMcpPromptKeyName" },
];

function sampleOf(id) {
    return (state.useInApp.mcpSnippets?.snippets || []).find((sample) => sample.id === id) || null;
}

/** The key this tab's samples carry, by the picker at the top of the tab; null when there is none. */
function pickedKey() {
    return state.useInApp.keys.find((key) => key.id === state.useInApp.mcpKeyId) || null;
}

/** Fills one section from the API's sample, or hides it while that sample has not arrived. */
function renderSample(place, manage) {
    const section = elements[place.section];
    if (!section) return;
    const sample = manage ? sampleOf(place.id) : null;
    section.classList.toggle("hidden", !sample);
    if (!sample) return;
    elements[place.title].textContent = sample.title || place.id;
    elements[place.description].textContent = sample.description || "";
    // The text as text, never as HTML: it holds an access key and a collection name.
    elements[place.block].textContent = sample.code || "";
    // Which key the text carries, so a collection with several keys knows which one this setup is for.
    const name = elements[place.keyName];
    const key = pickedKey();
    if (name) {
        name.textContent = key ? `Access key: ${key.name}` : "";
        name.classList.toggle("hidden", !key);
    }
}

export function renderMcpSetup(manage) {
    for (const place of MCP_SAMPLES) renderSample(place, manage);
}

async function copySample(id) {
    const sample = sampleOf(id);
    if (!sample) return;
    if (await copyToClipboard(sample.code)) showToast(`${sample.title} copied.`, "success");
    else showToast("Could not copy: select the text and copy it by hand.", "error");
}

export function setupMcpSetup() {
    elements.btnUseMcpConnectionCopy?.addEventListener("click", () => copySample("mcp-connection"));
    elements.btnUseMcpPromptCopy?.addEventListener("click", () => copySample("mcp-setup-prompt"));
}