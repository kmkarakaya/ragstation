import assert from "node:assert/strict";
import { describe, it } from "node:test";

/**
 * The fields of the MCP test of the MCP tab, driven the way a user drives it: the real view
 * (admin/js/views/mcpTest.js) with a stub DOM and a stub `fetch` that answers the JSON-RPC the panel sends, as
 * admin.mcpTestSteps.test.ts does. The tool list it is answered with is what the server's `tools/list` returns
 * today (the whole answer is in this task's tmp/c1-tools-list.json), so what is checked is what a user sees for
 * each of the four tools and what a call then carries.
 */

const globals = globalThis as unknown as Record<string, unknown>;

type StubNode = {
  id: string;
  tagName: string;
  children: StubNode[];
  firstChild: StubNode | null;
  textContent: string;
  value: string;
  disabled: boolean;
  checked: boolean;
  selected: boolean;
  multiple: boolean;
  classList: { contains(name: string): boolean };
  options: StubNode[];
};

function stubElement(tagName = "div", id = ""): StubNode {
  const classes = new Set<string>();
  const listeners = new Map<string, Array<() => void>>();
  const node = {
    id,
    tagName: tagName.toUpperCase(),
    children: [] as StubNode[],
    firstChild: null as StubNode | null,
    childNodes: [] as StubNode[],
    textContent: "",
    value: "",
    disabled: false,
    checked: false,
    selected: false,
    multiple: false,
    className: "",
    classList: {
      add: (...names: string[]) => names.forEach((name) => classes.add(name)),
      remove: (...names: string[]) => names.forEach((name) => classes.delete(name)),
      contains: (name: string) => classes.has(name),
      toggle: (name: string, force?: boolean) => {
        const on = force === undefined ? !classes.has(name) : Boolean(force);
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
    },
  } as unknown as StubNode;
  const extra = node as unknown as Record<string, unknown>;
  // textContent as the DOM's is: its own words plus everything below it; setting it replaces the children.
  let ownText = "";
  Object.defineProperty(extra, "textContent", {
    get: () => ownText + node.children.map((child) => String(child.textContent ?? "")).join(""),
    set: (value: string) => {
      ownText = String(value ?? "");
      node.children = [];
      node.firstChild = null;
    },
    configurable: true,
  });
  // A document name is whatever whoever uploaded it wrote, so the panel draws it as text and never as markup: a
  // write of innerHTML anywhere in what these tests drive fails the run instead of passing silently.
  Object.defineProperty(extra, "innerHTML", {
    get: () => "",
    set: () => { throw new Error("the panel drew markup into the page instead of text"); },
    configurable: true,
  });
  extra.appendChild = (child: StubNode) => {
    node.children.push(child);
    node.firstChild = node.children[0] ?? null;
    return child;
  };
  extra.removeChild = (child: StubNode) => {
    node.children = node.children.filter((item) => item !== child);
    node.firstChild = node.children[0] ?? null;
    return child;
  };
  extra.replaceChildren = (...children: StubNode[]) => {
    node.children = children;
    node.firstChild = children[0] ?? null;
  };
  extra.append = (...children: StubNode[]) => children.forEach((child) => (extra.appendChild as (item: StubNode) => StubNode)(child));
  extra.addEventListener = (name: string, handler: () => void) => {
    const list = listeners.get(name) || [];
    list.push(handler);
    listeners.set(name, list);
  };
  /** Fires what the panel wired for this element, the way a click or a change does. */
  extra.fire = (name: string) => (listeners.get(name) || []).forEach((handler) => handler());
  extra.remove = () => {};
  extra.setAttribute = () => {};
  extra.removeAttribute = () => {};
  extra.focus = () => {};
  extra.contains = () => false;
  extra.closest = () => null;
  extra.querySelectorAll = () => [];
  extra.querySelector = () => null;
  Object.defineProperty(extra, "childElementCount", { get: () => node.children.length });
  // A <select>'s options are its <option> children, in the order they were added (as the browser's are).
  Object.defineProperty(extra, "options", { get: () => node.children.filter((child) => child.tagName === "OPTION") });
  (node as unknown as { fire(name: string): void }).fire = extra.fire as (name: string) => void;
  return node;
}

const byId = new Map<string, StubNode>();
globals.document = {
  getElementById: (id: string) => {
    if (!byId.has(id)) byId.set(id, stubElement("div", id));
    return byId.get(id)!;
  },
  querySelector: () => stubElement(),
  querySelectorAll: () => [],
  createElement: (tag: string) => stubElement(tag),
  createTextNode: (text: string) => ({ textContent: String(text) }) as unknown as StubNode,
  addEventListener: () => {},
  activeElement: null,
  hidden: false,
  body: stubElement("body", "body"),
};
globals.setTimeout = () => 0;
globals.clearTimeout = () => {};

const panel = (await import(new URL("../admin/js/state.js", import.meta.url).href)) as { elements: Record<string, StubNode>; state: Record<string, any> };
const useInApp = (await import(new URL("../admin/js/views/useInApp.js", import.meta.url).href)) as {
  setupUseInAppTab(): void;
  loadAssistantsTab(): Promise<void>;
};
/** The picker's own rules, without a DOM: what the view draws is what this answers. */
const picker = (await import(new URL("../admin/js/mcpProtocol.js", import.meta.url).href)) as {
  mcpDocumentsPicker(input: Record<string, unknown>): { rows: Array<{ name: string; checked: boolean; disabled: boolean }>; picked: string[]; clearable: boolean; note: string };
};

const KEY = { id: "key_a", name: "Help site", key: "rsk_aaaaaaaaaaaaaaaa", allowedOrigins: [], maxRequestsPerMinute: 60, lastUsedAt: null, notes: [] };

/** One tool as `tools/list` answers it: the panel reads its `inputSchema`, so the type stays loose on purpose. */
type StubTool = {
  name: string;
  title?: string;
  inputSchema: { type: string; properties: Record<string, Record<string, unknown>>; required?: string[]; additionalProperties?: boolean };
};

/**
 * The four tools as the server's `tools/list` answers them: the same input schemas, in the same order, with the
 * descriptions cut to their first words (the panel shows them, but nothing here is about their text).
 */
const TOOLS: StubTool[] = [
  { name: "ragstation_list_collections", title: "List collections", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "ragstation_list_documents", title: "List documents", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  {
    name: "ragstation_search", title: "Search documents",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", minLength: 1, description: "What to look for in the documents." },
        k: { type: "integer", exclusiveMinimum: 0, maximum: 50, description: "How many passages to return, 1-50." },
        files: { type: "array", minItems: 1, items: { type: "string" }, description: "To search only some documents." },
        metadata: { type: "object", propertyNames: { type: "string" }, additionalProperties: {}, description: "To search only some of what the index stores." },
      },
      required: ["question"],
      additionalProperties: false,
    },
  },
  {
    name: "ragstation_read_around", title: "Read passages around one",
    inputSchema: {
      type: "object",
      properties: {
        passageId: { type: "string", description: "The passageId of one passage a search returned." },
        before: { type: "integer", minimum: 0, maximum: 10 },
        after: { type: "integer", minimum: 0, maximum: 10 },
      },
      required: ["passageId"],
      additionalProperties: false,
    },
  },
];

const DOCUMENTS = {
  collectionId: "col_1",
  fileCount: 3,
  documents: [{ file: "handbook.pdf" }, { file: "notes.md" }, { file: "reports/q1.md" }],
};

/** What the stub answers with; `documentsError` makes the list-documents call fail instead. */
let documentsAnswer: unknown = { structuredContent: DOCUMENTS };
let documentsError = "";
/** The `tools/call` bodies the panel sent, in order. */
const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];

/** The server's own number of documents one search may name, as GET /v1/admin/settings leaves it in the state. */
function setServerLimit(value: number | null) {
  panel.state.settings = {
    loaded: true, loading: false, error: null, saving: false,
    data: value === null ? null : { groups: [{ id: "apps", title: "Apps & websites", settings: [{ key: "maxSearchFiles", value }] }] },
  };
}
// What the panel holds for most of this file; a test that needs another number sets it and puts it back.
setServerLimit(2);

const json = (body: unknown, status = 200) => ({
  ok: status < 400, status, statusText: status < 400 ? "OK" : "Error",
  headers: { get: () => "application/json" }, text: async () => JSON.stringify(body),
});

globals.fetch = async (url: string, init?: { body?: string }) => {
  const address = String(url);
  if (address.includes("/access-keys")) return json({ accessKeys: [KEY], warnings: [] });
  if (address.includes("/snippets")) return json({ snippets: [], warnings: [] });
  const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params?: { name?: string } };
  if (body.method !== "tools/call") {
    if (body.method === "initialize") return json({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "ragstation", title: "RAGStation", version: "1" } } });
    if (body.method === "tools/list") return json({ jsonrpc: "2.0", id: 2, result: { tools: TOOLS } });
    return json({ jsonrpc: "2.0", id: 3, result: {} });
  }
  const name = body.params?.name;
  if (name === "ragstation_list_documents") {
    // `documentsError` is a call that never answered (a JSON-RPC error); a tool's own error is documentsAnswer.
    if (documentsError) return json({ jsonrpc: "2.0", id: 3, error: { message: documentsError } });
    return json({ jsonrpc: "2.0", id: 3, result: documentsAnswer });
  }
  calls.push({ name: String(name), arguments: (JSON.parse(String(init?.body ?? "{}")) as { params: { arguments: Record<string, unknown> } }).params.arguments });
  // A search: two passages of the two documents it was limited to (or of the whole collection).
  const named = Array.isArray(calls.at(-1)?.arguments.files) ? (calls.at(-1)!.arguments.files as string[]) : [];
  const passages = (named.length ? named : ["handbook.pdf", "notes.md", "reports/q1.md"]).map((file, index) => ({
    file, passageId: `id-${file}`, content: `A passage of ${file}.`, chunkIndex: index,
  }));
  return json({ jsonrpc: "2.0", id: 3, result: { structuredContent: { passages }, content: [] } });
};

// The panel wires its handlers once, when it boots (setupUseInAppTab in main.js sets up the MCP test too); the stub
// nodes are the same objects for the whole file, so wiring them again would stack a handler on every click.
useInApp.setupUseInAppTab();

/** Opens a collection, connects with its key and answers `tools/list` with the four tools. */
async function connect() {
  panel.state.auth = { authenticated: true, capabilities: ["read", "manageAccessKeys"] };
  panel.state.selectedCollection = { id: "col_1", displayName: "Docs" };
  panel.state.activeTab = "assistants";
  await useInApp.loadAssistantsTab();
  await (panel.elements.btnUseMcpConnect as unknown as { fire(name: string): void }).fire("click");
  await settle();
}

/** Lets the module's awaits finish (the stub answers are already resolved promises). */
const settle = async () => { for (let i = 0; i < 60; i += 1) await Promise.resolve(); };

const fire = (id: string, name: string) => (panel.elements[id] as unknown as { fire(name: string): void }).fire(name);

/** Every node below `root`, in the order the panel put them there (a text node has no children of its own). */
function descendants(root: StubNode): StubNode[] {
  return root.children.flatMap((child) => [child, ...(Array.isArray(child.children) ? descendants(child) : [])]);
}

/** The fields on screen: each one's label, its control's tag and id, and the words of its notes. */
function fieldsOnScreen(): Array<{ label: string; control: string; id: string; notes: string[] }> {
  return panel.elements.useMcpFields.children
    .filter((box) => box.children[0]?.tagName === "LABEL")
    .map((box) => {
    const label = box.children[0];
    // The control is the node whose id is the field's own (`useMcpField-<argument>`), wherever the field put it.
    const control = descendants(box).find((node) => node.id === `useMcpField-${(label?.textContent ?? "").split(" (")[0]}`);
    return {
      label: label?.textContent ?? "",
      control: `${control?.tagName ?? ""}#${control?.id ?? ""}`,
      id: control?.id ?? "",
      notes: box.children.filter((node) => node.tagName === "P").map((node) => node.textContent).filter((text) => text !== ""),
    };
  });
}

/** The control of one field, by the argument's name (its id is useMcpField-<name>). */
function controlOf(name: string): StubNode {
  const found = panel.elements.useMcpFields.children
    .flatMap((box) => box.children)
    .find((node) => node.id === `useMcpField-${name}`);
  assert.ok(found, `the ${name} field is on screen`);
  return found;
}

/** The note lines of one field, in the order they are drawn. */
function notesOf(name: string): string {
  return notesOfBox(fieldBox(name)).join(" ");
}

function notesOfBox(box: StubNode): string[] {
  return box.children.filter((node) => node.tagName === "P").map((node) => node.textContent);
}

function fieldBox(name: string): StubNode {
  const box = panel.elements.useMcpFields.children.find((candidate) => candidate.children.some((node) => node.id === `useMcpField-${name}`));
  assert.ok(box, `the ${name} field is on screen`);
  return box;
}

/** Fires what a drawn field wired (a field's node is not in `elements`; only the page's own ids are). */
function fireNode(node: StubNode, name: string) {
  (node as unknown as { fire(name: string): void }).fire(name);
}

function chooseTool(name: string) {
  panel.elements.useMcpTool.value = name;
  fire("useMcpTool", "change");
}

/** Types into a drawn field, as the user does. */
function typeInto(name: string, value: string) {
  const node = controlOf(name);
  node.value = value;
  fireNode(node, "input");
}

/** One row of the documents picker: the row the user clicks and the check box inside it. */
type DocumentRow = { name: string; row: StubNode; checkbox: StubNode };

/** The picker's rows, in the order they are drawn. */
function documentRows(): DocumentRow[] {
  return controlOf("files").children.map((row) => ({
    name: String(row.children[0]?.value ?? ""),
    row,
    checkbox: row.children[0]!,
  }));
}

/** The documents the picker shows as checked, in the order it draws them. */
function checkedDocuments(): string[] {
  return documentRows().filter((entry) => entry.checkbox.checked).map((entry) => entry.name);
}

/** The documents the picker shows as un-checkable (over the server's limit). */
function disabledDocuments(): string[] {
  return documentRows().filter((entry) => entry.checkbox.disabled).map((entry) => entry.name);
}

/** Checks or un-checks one document, as a click on its row does. */
function toggleDocument(name: string, checked: boolean) {
  const entry = documentRows().find((row) => row.name === name);
  assert.ok(entry, `${name} is a row of the picker`);
  entry.checkbox.checked = checked;
  fireNode(entry.checkbox, "change");
}

/** The picker's Clear button. */
function documentClear(): StubNode {
  const button = descendants(fieldBox("files")).find((node) => node.id === "useMcpField-files-clear");
  assert.ok(button, "the picker has a Clear button");
  return button;
}

/** Presses Clear, as a click on it does. */
function clearDocuments() {
  fireNode(documentClear(), "click");
}

describe("the MCP test's fields follow the chosen tool", () => {
  it("draws no field of its own before a connection, and the picker's first tool's fields once one worked", async () => {
    await connect();
    assert.equal(panel.elements.useMcpCallSection.classList.contains("hidden"), false);
    assert.deepEqual(panel.elements.useMcpTool.options.map((option) => option.value), TOOLS.map((tool) => tool.name),
      "the picker holds what tools/list answered, in its order");
    assert.equal(panel.elements.useMcpTool.value, "ragstation_list_collections", "the first tool is chosen");
    assert.deepEqual(fieldsOnScreen(), [], "a tool that takes no arguments draws no field");
    assert.deepEqual(panel.elements.useMcpFields.children.filter((node) => node.tagName === "P").map((node) => node.textContent),
      ["ragstation_list_collections takes no arguments: call it as it is."], "and says so, with only Call tool left");
    assert.equal(panel.elements.btnUseMcpCall.disabled, false);
  });

  it("draws the search tool's four fields from its schema, each in the control the panel has for it", async () => {
    await connect();
    chooseTool("ragstation_search");
    const shown = fieldsOnScreen();
    assert.deepEqual(shown.map((field) => [field.label, field.control]), [
      ["question (required)", "INPUT#useMcpField-question"],
      ["k (optional)", "INPUT#useMcpField-k"],
      ["files (optional)", "DIV#useMcpField-files"],
      ["metadata (optional)", "TEXTAREA#useMcpField-metadata"],
    ], "the fields are the schema's properties, in its order, marked required as the schema says");
    assert.equal((controlOf("k") as unknown as { type: string }).type, "number", "a number argument gets a number field");
    const k = controlOf("k") as unknown as { min: string; max: string; step: string };
    assert.deepEqual([k.min, k.max, k.step], ["1", "50", "1"], "the bounds the schema states reach the input");
    assert.match(shown[0].notes.join(" "), /What to look for in the documents\./, "the tool's own text for the argument is the note");
    assert.match(shown[2].notes.join(" "), /To search only some documents\./);
    assert.match(shown[3].notes.join(" "), /To search only some of what the index stores\./, "the object argument draws a JSON field with the tool's own text under it");
  });

  it("sends the search tool's metadata filter as the JSON object the field parses to", async () => {
    await connect();
    chooseTool("ragstation_search");
    typeInto("question", "only the spreadsheets");
    typeInto("metadata", '{"sourceType": {"in": ["csv", "xlsx"]}}');
    fire("btnUseMcpCall", "click");
    await settle();
    assert.deepEqual(calls.at(-1), {
      name: "ragstation_search",
      arguments: { question: "only the spreadsheets", metadata: { sourceType: { in: ["csv", "xlsx"] } } },
    }, "the filter goes as an object, the type the tool's schema gives");

    // Text that is no JSON object goes as it is: the server's own validation refuses it with its message, so a
    // filter the user meant is never silently dropped from the call.
    typeInto("metadata", "sourceType csv");
    fire("btnUseMcpCall", "click");
    await settle();
    assert.equal((calls.at(-1)!.arguments as { metadata?: unknown }).metadata, "sourceType csv");

    // An empty field sends nothing, as every empty field does.
    typeInto("metadata", "");
    fire("btnUseMcpCall", "click");
    await settle();
    assert.deepEqual(calls.at(-1), { name: "ragstation_search", arguments: { question: "only the spreadsheets" } });
  });

  it("draws the read-around tool's fields, with the last search's passages beside the passage id", async () => {
    await connect();
    chooseTool("ragstation_read_around");
    assert.deepEqual(fieldsOnScreen().map((field) => field.label), ["passageId (required)", "before (optional)", "after (optional)"]);
    const box = fieldBox("passageId");
    assert.deepEqual(box.children.map((node) => node.tagName), ["LABEL", "INPUT", "LABEL", "SELECT", "P", "P"],
      "the id field, the picker under it and the two notes");
    assert.match(notesOfBox(box).join(" "), /Only the read-around tool takes it: run the search tool first/);

    // A search fills the picker with what it returned, best first.
    chooseTool("ragstation_search");
    typeInto("question", "leave");
    fire("btnUseMcpCall", "click");
    await settle();
    chooseTool("ragstation_read_around");
    const picker = fieldBox("passageId").children[3];
    assert.deepEqual(picker.options.map((option) => option.value), ["", "id-handbook.pdf", "id-notes.md", "id-reports/q1.md"],
      "the placeholder and the search's passages, in its order");
    picker.value = "id-notes.md";
    fireNode(picker, "change");
    assert.equal(controlOf("passageId").value, "id-notes.md", "choosing writes the id into the field");
    assert.match(notesOf("passageId"), /One of the passages of the last search\./);
  });

  it("gives an argument the panel has no control for a plain field, so it is never invisible", async () => {
    TOOLS.push({
      name: "ragstation_new_tool", title: "A tool from tomorrow",
      inputSchema: { type: "object", properties: { topic: { type: "string" }, limit: { type: "integer" }, pairs: { type: "array", items: { type: "object" } }, on: { type: "boolean" } } },
    });
    try {
      await connect();
      chooseTool("ragstation_new_tool");
      assert.deepEqual(fieldsOnScreen().map((field) => [field.label, field.control]), [
        ["topic (optional)", "INPUT#useMcpField-topic"],
        ["limit (optional)", "INPUT#useMcpField-limit"],
        ["pairs (optional)", "TEXTAREA#useMcpField-pairs"],
        ["on (optional)", "INPUT#useMcpField-on"],
      ], "text, number, one item per line, and a checkbox");
      typeInto("topic", "hybrid search");
      typeInto("limit", "4");
      typeInto("pairs", "a\nb");
      controlOf("on").checked = true;
      fireNode(controlOf("on"), "change");
      fire("btnUseMcpCall", "click");
      await settle();
      assert.deepEqual(calls.at(-1), {
        name: "ragstation_new_tool",
        arguments: { topic: "hybrid search", limit: 4, pairs: ["a", "b"], on: true },
      }, "each in the type its schema gives");
    } finally {
      TOOLS.pop();
    }
  });

  it("sends only the chosen tool's arguments, and keeps what was typed when another tool is chosen and back", async () => {
    await connect();
    chooseTool("ragstation_search");
    typeInto("question", "What is hybrid search?");
    controlOf("k").value = "3";
    fireNode(controlOf("k"), "input");
    fire("btnUseMcpCall", "click");
    await settle();
    assert.deepEqual(calls.at(-1), { name: "ragstation_search", arguments: { question: "What is hybrid search?", k: 3 } });

    chooseTool("ragstation_read_around");
    typeInto("passageId", "id-1");
    fire("btnUseMcpCall", "click");
    await settle();
    assert.deepEqual(calls.at(-1), { name: "ragstation_read_around", arguments: { passageId: "id-1" } },
      "the question and k the search field holds are not sent to a tool that does not take them");

    chooseTool("ragstation_search");
    assert.equal(controlOf("question").value, "What is hybrid search?", "what was typed for it is still there");
    assert.equal((controlOf("k") as unknown as { value: string }).value, "3");
  });
});

describe("the documents field of the search tool", () => {
  it("offers the collection's documents as check boxes, and none picked sends no files", async () => {
    await connect();
    chooseTool("ragstation_search");
    await settle();
    assert.deepEqual(documentRows().map((entry) => entry.name), ["handbook.pdf", "notes.md", "reports/q1.md"],
      "the collection's documents, in the answer's order");
    // A check box inside its row's label: a click anywhere on the row, or the space bar on the box, is the choice.
    assert.deepEqual(documentRows().map((entry) => [entry.row.tagName, (entry.checkbox as unknown as { type: string }).type]),
      [["LABEL", "checkbox"], ["LABEL", "checkbox"], ["LABEL", "checkbox"]], "one check box per document, in a row that is a label");
    assert.deepEqual(documentRows().map((entry) => entry.row.textContent),
      ["handbook.pdf", "notes.md", "reports/q1.md"], "the row says which document it is, as text");
    assert.equal(controlOf("files").classList.contains("hidden"), false);
    assert.match(fieldBox("files").textContent, /Check the documents to search in\./, "the field says what to do before anyone has to guess");
    assert.deepEqual(checkedDocuments(), [], "nothing is picked to start with");
    assert.match(notesOf("files"), /0 of 3 picked\./);
    assert.match(notesOf("files"), /At most 2 of them \(Files per search\)\./, "the count is shown against the limit, and says where the limit comes from");
    assert.match(notesOf("files"), /None picked searches the whole collection\./);
    assert.equal(documentClear().disabled, true, "there is nothing to clear yet");
    assert.equal(calls.some((call) => call.name === "ragstation_list_documents"), false, "the listing is not a call the log shows as the user's");

    typeInto("question", "leave");
    fire("btnUseMcpCall", "click");
    await settle();
    assert.deepEqual(calls.at(-1), { name: "ragstation_search", arguments: { question: "leave" } }, "no files argument at all");
  });

  it("checks a document with one click, un-checks it with the same one, and clears the whole choice with Clear", async () => {
    await connect();
    chooseTool("ragstation_search");
    await settle();
    typeInto("question", "leave");

    toggleDocument("notes.md", true);
    assert.deepEqual(checkedDocuments(), ["notes.md"]);
    assert.equal(documentClear().disabled, false, "Clear has something to clear now");
    fire("btnUseMcpCall", "click");
    await settle();
    assert.deepEqual(calls.at(-1), { name: "ragstation_search", arguments: { question: "leave", files: ["notes.md"] } });

    // The same click on another row adds it, in the list's own order and not the order they were clicked in.
    toggleDocument("handbook.pdf", true);
    assert.deepEqual(checkedDocuments(), ["handbook.pdf", "notes.md"]);
    assert.match(notesOf("files"), /2 of 3 picked\./);

    // And the same click on a checked row un-checks it: no gesture to guess, and what the picker shows is what a call sends.
    toggleDocument("notes.md", false);
    assert.deepEqual(checkedDocuments(), ["handbook.pdf"]);
    fire("btnUseMcpCall", "click");
    await settle();
    assert.deepEqual(calls.at(-1), { name: "ragstation_search", arguments: { question: "leave", files: ["handbook.pdf"] } });

    clearDocuments();
    assert.deepEqual(checkedDocuments(), [], "one click puts the whole choice back");
    assert.equal(documentClear().disabled, true, "and there is nothing left to clear");
    fire("btnUseMcpCall", "click");
    await settle();
    assert.deepEqual(calls.at(-1), { name: "ragstation_search", arguments: { question: "leave" } }, "none picked again is the whole collection");
  });

  it("shows the limit as it is reached, and greys out the document that does not fit", async () => {
    await connect();
    chooseTool("ragstation_search");
    await settle();
    toggleDocument("handbook.pdf", true);
    toggleDocument("notes.md", true);
    assert.deepEqual(checkedDocuments(), ["handbook.pdf", "notes.md"]);
    assert.deepEqual(disabledDocuments(), ["reports/q1.md"], "the one that does not fit cannot be checked at all");
    assert.equal(documentRows()[2].row.classList.contains("opacity-60"), true, "its whole row is greyed, not only its box");
    assert.equal(documentRows()[0].row.classList.contains("opacity-60"), false, "a document that can be checked is not");
    assert.match(notesOf("files"), /At most 2 of them \(Files per search\)\. Un-check one to choose another\./);

    toggleDocument("handbook.pdf", false);
    assert.deepEqual(disabledDocuments(), [], "room for one more comes back");
    toggleDocument("reports/q1.md", true);
    assert.deepEqual(checkedDocuments(), ["notes.md", "reports/q1.md"], "and it can be checked in its place");
    assert.deepEqual(disabledDocuments(), ["handbook.pdf"]);
  });

  it("says so when the collection holds no documents, when the call fails, and when names were left out of the answer", async () => {
    documentsAnswer = { structuredContent: { collectionId: "col_1", fileCount: 0, documents: [], note: "The collection holds no documents yet." } };
    try {
      await connect();
      chooseTool("ragstation_search");
      await settle();
      assert.deepEqual(documentRows(), []);
      assert.equal(controlOf("files").classList.contains("hidden"), true, "an empty list draws no empty box");
      assert.match(notesOf("files"), /The collection holds no documents yet\./);
      assert.match(notesOf("files"), /Nothing to pick, so a call searches the whole collection\./);
      assert.equal(documentClear().disabled, true);
    } finally {
      documentsAnswer = { structuredContent: DOCUMENTS };
    }

    documentsAnswer = { structuredContent: { ...DOCUMENTS, fileCount: 250, documents: DOCUMENTS.documents, omittedDocuments: 247, note: "247 more documents were left out to keep the result small; the list is sorted by file name." } };
    try {
      await connect();
      chooseTool("ragstation_search");
      await settle();
      assert.match(notesOf("files"), /247 more documents were left out/);
      assert.deepEqual(documentRows().map((entry) => entry.name), ["handbook.pdf", "notes.md", "reports/q1.md"],
        "the names that came back are the ones on offer");
    } finally {
      documentsAnswer = { structuredContent: DOCUMENTS };
    }

    // The tool's own error (how the server answers a call it could not run) ...
    documentsAnswer = { isError: true, content: [{ type: "text", text: "COLLECTION_NOT_FOUND: The key's collection cannot be read." }] };
    try {
      await connect();
      chooseTool("ragstation_search");
      await settle();
      assert.deepEqual(documentRows(), []);
      assert.equal(controlOf("files").classList.contains("hidden"), true);
      assert.match(notesOf("files"), /Could not list the documents: COLLECTION_NOT_FOUND/);
      assert.match(notesOf("files"), /a call would search the whole collection\./);
    } finally {
      documentsAnswer = { structuredContent: DOCUMENTS };
    }

    // ... and a call that never got an answer (the connection or the key failed).
    documentsError = "unauthorised";
    try {
      await connect();
      chooseTool("ragstation_search");
      await settle();
      assert.match(notesOf("files"), /Could not list the documents: unauthorised/);
    } finally {
      documentsError = "";
    }
  });

  it("takes the limit the server's setting states, and the schema's own number when it states one", async () => {
    setServerLimit(5);
    try {
      await connect();
      chooseTool("ragstation_search");
      await settle();
      assert.match(notesOf("files"), /At most 5 of them \(Files per search\)\./);
      assert.deepEqual(disabledDocuments(), []);
    } finally {
      setServerLimit(2);
    }

    // With no limit to go by (the setting has not arrived and the schema states no maxItems, as today's does not)
    // nothing is capped: every name of the list stays checkable rather than the panel guessing a number.
    setServerLimit(null);
    try {
      await connect();
      chooseTool("ragstation_search");
      await settle();
      assert.doesNotMatch(notesOf("files"), /At most/);
      ["handbook.pdf", "notes.md", "reports/q1.md"].forEach((name) => toggleDocument(name, true));
      assert.deepEqual(checkedDocuments(), ["handbook.pdf", "notes.md", "reports/q1.md"]);
      assert.deepEqual(disabledDocuments(), []);
    } finally {
      setServerLimit(2);
    }

    TOOLS[2] = { ...TOOLS[2], inputSchema: { ...TOOLS[2].inputSchema, properties: { ...TOOLS[2].inputSchema.properties, files: { type: "array", maxItems: 1, items: { type: "string" } } } } };
    const original = TOOLS[2];
    try {
      await connect();
      chooseTool("ragstation_search");
      await settle();
      assert.match(notesOf("files"), /At most 1 of them \(this tool's schema\)\./, "the schema's own maxItems wins over the setting, and the note says so");
    } finally {
      TOOLS[2] = original;
    }
  });
});

describe("the documents picker's own rules", () => {
  // The pure helper the view draws (admin/js/mcpProtocol.js), read the way the other panel modules are.
  const pick = (input: Record<string, unknown>) => picker.mcpDocumentsPicker(input);
  const names = ["handbook.pdf", "notes.md", "reports/q1.md"];

  it("keeps the list's own order, whatever order the documents were picked in", () => {
    const state = pick({ names, chosen: ["reports/q1.md", "handbook.pdf"] });
    assert.deepEqual(state.picked, ["handbook.pdf", "reports/q1.md"]);
    assert.deepEqual(state.rows.map((row) => row.checked), [true, false, true]);
    assert.equal(state.clearable, true);
  });

  it("leaves out a name the collection no longer holds, rather than sending it", () => {
    const state = pick({ names, chosen: ["handbook.pdf", "gone.pdf"] });
    assert.deepEqual(state.picked, ["handbook.pdf"]);
  });

  it("caps the choice at the limit and names what was left out", () => {
    const state = pick({ names, chosen: names, limit: 2, limitLabel: "Files per search" });
    assert.deepEqual(state.picked, ["handbook.pdf", "notes.md"]);
    assert.deepEqual(state.rows.map((row) => [row.checked, row.disabled]), [[true, false], [true, false], [false, true]]);
    assert.equal(state.note, "2 of 3 picked. At most 2 of them (Files per search). Un-check one to choose another. Over the limit, left out: reports/q1.md.");
  });

  it("says what there is to say when there is nothing to pick", () => {
    assert.deepEqual(pick({ names: [], chosen: [] }).note, "The collection's document list is empty. Nothing to pick, so a call searches the whole collection.");
    assert.equal(pick({ names, chosen: [], loading: true }).note, "Loading the collection's documents…");
    assert.equal(pick({ names, chosen: ["handbook.pdf"], error: "unauthorised" }).note,
      "Could not list the documents: unauthorised. Nothing can be picked, so a call would search the whole collection.");
    assert.deepEqual(pick({ names: [], chosen: [] }).rows, [], "no rows, and nothing to clear");
  });

  it("counts against the limit when one is set, and says nothing about one when there is none", () => {
    assert.equal(pick({ names, chosen: ["notes.md"], limit: 3, limitLabel: "Files per search" }).note,
      "1 of 3 picked. At most 3 of them (Files per search).");
    assert.equal(pick({ names, chosen: [] }).note, "0 of 3 picked. None picked searches the whole collection.");
  });
});
