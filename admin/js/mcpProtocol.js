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

/**
 * The fields one tool takes, read out of the `inputSchema` `tools/list` returned for it, in the schema's own order.
 * The panel keeps no list of what a tool takes: a tool whose schema has no properties draws no field, and an
 * argument it has no control for still draws a plain one, so a new argument of a tool is never invisible.
 *
 * `control` is the panel's own choice of widget for an argument, by name and type (nothing about which tool it is
 * on): "passage" for a passage id (the last search's passages are offered next to it), "documents" for a list of
 * file names (the collection's document list fills it), "number" / "boolean" for those types, "lines" for any
 * other list (one item per line) and "json" for an object (the JSON typed in it, sent as the object it parses to).
 * Everything else is a text field.
 */
export function mcpToolFields(tool) {
    const properties = schemaProperties(tool);
    const required = new Set(Array.isArray(tool?.inputSchema?.required) ? tool.inputSchema.required : []);
    return Object.entries(properties).map(([name, property]) => ({
        name,
        required: required.has(name),
        control: fieldControl(name, property),
        description: typeof property?.description === "string" ? property.description : "",
        min: bound(property, "minimum", property?.exclusiveMinimum !== undefined ? property.exclusiveMinimum + 1 : undefined),
        max: bound(property, "maximum", undefined),
    }));
}

/** The control one argument gets. */
function fieldControl(name, property) {
    if (property?.type === "integer" || property?.type === "number") return "number";
    if (property?.type === "boolean") return "boolean";
    if (property?.type === "array") return name === "files" && property?.items?.type === "string" ? "documents" : "lines";
    if (property?.type === "object") return "json";
    if (name === "passageId") return "passage";
    return "text";
}

/** A number bound of the schema as an input's min/max, when it states one (exclusiveMinimum is one more than it). */
function bound(property, key, exclusive) {
    const value = Number(property?.[key]);
    if (Number.isFinite(value)) return value;
    return Number.isFinite(exclusive) ? exclusive : undefined;
}

function schemaProperties(tool) {
    const properties = tool?.inputSchema?.properties;
    return properties && typeof properties === "object" && !Array.isArray(properties) ? properties : {};
}

/**
 * The arguments for a tool, taken from the form: only the arguments its schema has (a value the chosen tool does
 * not take is never sent), each in the type its schema gives, and only the ones the form holds a value for.
 */
export function mcpToolArguments(tool, values = {}) {
    const properties = schemaProperties(tool);
    const args = {};
    for (const [name, property] of Object.entries(properties)) {
        const value = argumentFor(property, values?.[name]);
        if (value !== undefined) args[name] = value;
    }
    return args;
}

/** One argument's value in the type its schema gives, or undefined when the form holds none to send. */
function argumentFor(property, value) {
    switch (property?.type) {
        case "integer":
        case "number": {
            const text = String(value ?? "").trim();
            if (text === "") return undefined;
            const number = Number(text);
            return Number.isFinite(number) ? number : undefined;
        }
        case "boolean":
            // A checkbox holds an answer either way; an untouched one is "off", which is what it sends.
            return value === true;
        case "array": {
            const items = Array.isArray(value) ? value : String(value ?? "").split(/\r?\n/);
            const list = items.map((item) => String(item).trim()).filter((item) => item !== "");
            return list.length > 0 ? list : undefined;
        }
        case "object": {
            // An object typed in as JSON (a metadata filter, today): sent as the object it parses to. Empty sends
            // nothing. Text that is not a JSON object goes as it is, and the server's own validation refuses it with
            // its message — never dropped here, so a filter the user meant is never silently left out of the call.
            const text = String(value ?? "").trim();
            if (text === "") return undefined;
            try {
                const parsed = JSON.parse(text);
                if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
            } catch {
                // Not JSON at all: the raw text is what the call carries, and the answer says what is wrong.
            }
            return text;
        }
        default: {
            const text = String(value ?? "").trim();
            return text === "" ? undefined : text;
        }
    }
}

/**
 * How many documents one search may read (each name the picker offers is one document): the number the schema itself states (`maxItems`) when it states one,
 * else the server's own setting (`maxSearchFiles`, the panel's Settings > Apps & websites), else no cap.
 */
export function mcpDocumentsLimit(tool, serverLimit) {
    const stated = mcpDocumentsSchemaLimit(tool);
    if (stated !== null) return stated;
    const setting = Number(serverLimit);
    return Number.isFinite(setting) && setting > 0 ? setting : null;
}

/** The number the tool's own schema states for `files` (`maxItems`), or null when it states none. */
export function mcpDocumentsSchemaLimit(tool) {
    const stated = Number(schemaProperties(tool)?.files?.maxItems);
    return Number.isFinite(stated) && stated > 0 ? stated : null;
}

/**
 * The documents of the collection, as the list-documents call gives them for the search's documents field: the
 * names in the answer's order, each shown as text and never as markup (a name is what whoever uploaded wrote),
 * and the answer's own note when it has one (an empty collection, or names left out to keep the answer small).
 */
export function mcpDocumentList(result) {
    const content = result?.structuredContent;
    const documents = Array.isArray(content?.documents) ? content.documents : [];
    const names = [...new Set(documents
        .map((document) => (typeof document?.file === "string" ? document.file.trim() : ""))
        .filter((name) => name !== ""))];
    const note = typeof content?.note === "string" ? content.note : "";
    const listed = Number(content?.fileCount);
    return { names, note, fileCount: Number.isFinite(listed) ? listed : names.length };
}

/**
 * The names that stay picked when more than the server takes are chosen: the first `limit` of them, in the list's
 * own order. `dropped` says which were left out, so the field can say so instead of silently ignoring them.
 */
export function mcpCapDocumentChoice(chosen, limit) {
    if (!Number.isFinite(limit) || limit <= 0 || chosen.length <= limit) return { kept: [...chosen], dropped: [] };
    return { kept: chosen.slice(0, limit), dropped: chosen.slice(limit) };
}

/**
 * What the MCP test's documents picker shows: one row per document of the collection's list, each with whether it
 * is checked and whether it can be checked at all, the names that are picked (what a call sends), whether **Clear**
 * has anything to clear, and the note under the list.
 *
 * Pure, so the picker's rules are tested without a browser and the view only draws what this answers. The rows are
 * check boxes, so choosing and un-choosing one document is the same click, and the limit is visible before anyone
 * reaches it: a document that does not fit is greyed out rather than refused on the click. `limitLabel` names where
 * the number comes from, so the note can point at the setting that changes it.
 */
export function mcpDocumentsPicker(input = {}) {
    const names = (Array.isArray(input.names) ? input.names : []).filter((name) => typeof name === "string" && name !== "");
    const limit = Number.isFinite(input.limit) && input.limit > 0 ? Math.floor(input.limit) : null;
    const empty = { rows: [], picked: [], clearable: false };
    if (input.loading) return { ...empty, note: "Loading the collection's documents…" };
    if (input.error) {
        return { ...empty, note: `Could not list the documents: ${input.error}. Nothing can be picked, so a call would search the whole collection.` };
    }
    if (names.length === 0) {
        return { ...empty, note: `${input.listNote || "The collection's document list is empty."} Nothing to pick, so a call searches the whole collection.` };
    }

    const chosen = new Set((Array.isArray(input.chosen) ? input.chosen : []).map(String));
    // The list's own order, so what a call sends does not depend on the order the documents were checked in.
    const { kept, dropped } = mcpCapDocumentChoice(names.filter((name) => chosen.has(name)), limit);
    const picked = new Set(kept);
    const full = limit !== null && kept.length >= limit;
    const label = input.limitLabel ? ` (${input.limitLabel})` : "";
    const parts = [`${kept.length} of ${names.length} picked.`];
    if (input.listNote) parts.push(`(${input.listNote})`);
    if (limit !== null) parts.push(`At most ${limit} of them${label}.`);
    if (full) parts.push("Un-check one to choose another.");
    if (kept.length === 0) parts.push("None picked searches the whole collection.");
    if (dropped.length > 0) parts.push(`Over the limit, left out: ${dropped.join(", ")}.`);
    return {
        rows: names.map((name) => ({ name, checked: picked.has(name), disabled: full && !picked.has(name) })),
        picked: kept,
        clearable: kept.length > 0,
        note: parts.join(" "),
    };
}
