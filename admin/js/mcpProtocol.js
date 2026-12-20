// Pure helpers of the panel's MCP test client (no DOM), so they can be unit-tested.

/** The JSON-RPC message of a response: plain JSON, or the `data:` lines of a text/event-stream answer. */
export function parseMcpResponse(text) {
    const trimmed = String(text ?? "").trim();
    if (trimmed.startsWith("{")) return JSON.parse(trimmed);
    const data = trimmed.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("");
    return data ? JSON.parse(data) : null;
}

/**
 * The passages of a search result that the read-around tool can be pointed at: the ones that carry a passageId
 * (a passage the index cannot locate has none). Their order is the search's, best first.
 */
export function readablePassages(passages) {
    return (Array.isArray(passages) ? passages : []).filter((passage) => typeof passage?.passageId === "string" && passage.passageId !== "");
}

/**
 * One option of the passage picker: where the passage is and the first words of it, so the fourth passage of the
 * search can be told from the first. The text is the document's, cut to one line: it is shown as text, never HTML.
 */
export function passageChoiceLabel(passage) {
    const where = [passage?.file, passage?.location].filter((part) => typeof part === "string" && part !== "").join(", ");
    const words = String(passage?.content ?? "").replace(/\s+/g, " ").trim();
    const cut = words.length > 60 ? `${words.slice(0, 60).trimEnd()}…` : words;
    return cut ? `${where || "a passage"} — "${cut}"` : (where || "a passage");
}

/** Whether a value is one of the ids the last search returned (the read-around takes nothing else without a refusal). */
export function isPassageOfLastSearch(passages, value) {
    const id = String(value ?? "").trim();
    return Boolean(id) && readablePassages(passages).some((passage) => passage.passageId === id);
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
