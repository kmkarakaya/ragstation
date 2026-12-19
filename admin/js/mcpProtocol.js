// Pure helpers of the panel's MCP test client (no DOM), so they can be unit-tested.

/** The JSON-RPC message of a response: plain JSON, or the `data:` lines of a text/event-stream answer. */
export function parseMcpResponse(text) {
    const trimmed = String(text ?? "").trim();
    if (trimmed.startsWith("{")) return JSON.parse(trimmed);
    const data = trimmed.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("");
    return data ? JSON.parse(data) : null;
}

/** The arguments for a tool, taken from the form: only the fields the tool's input schema has, k and passageId only when set. */
export function mcpToolArguments(tool, { question = "", k = "", passageId = "" } = {}) {
    const properties = tool?.inputSchema?.properties || {};
    const args = {};
    if ("question" in properties) args.question = question.trim();
    if ("k" in properties && k !== "") args.k = Number(k);
    if ("passageId" in properties && passageId !== "") args.passageId = passageId.trim();
    return args;
}
