import assert from "node:assert/strict";
import { describe, it } from "node:test";

/**
 * The includeInSearch switch in the Documents tab (admin/js/views/documents.js): what the tab draws for a
 * document taken out of search, who the switch is offered to (the one document mutation a read-only server
 * folder collection still has), and what pressing it sends — with the real modules and a stub DOM, the harness
 * of admin.useInAppTab.test.ts.
 */

const globals = globalThis as unknown as Record<string, unknown>;

type StubNode = {
  id: string;
  classList: { contains(name: string): boolean };
  children: StubNode[];
  firstChild: StubNode | null;
  textContent: string;
  value: string;
  disabled: boolean;
};

function stubElement(id = ""): StubNode {
  const classes = new Set<string>();
  const listeners = new Map<string, Array<() => void>>();
  const node = {
    id,
    children: [] as StubNode[],
    firstChild: null as StubNode | null,
    textContent: "",
    style: {},
    dataset: {},
    value: "",
    disabled: false,
    title: "",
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
  } as StubNode;
  // Like the real DOM, className and classList are one list seen two ways: createEl writes the
  // class list through className, the panel's own code toggles it through classList.
  Object.defineProperty(node, "className", {
    get: () => [...classes].join(" "),
    set: (value: string) => {
      classes.clear();
      String(value).split(/\s+/).filter(Boolean).forEach((name) => classes.add(name));
    },
  });
  const extra = node as unknown as Record<string, unknown>;
  extra.appendChild = (child: StubNode) => {
    node.children.push(child);
    node.firstChild = node.children[0] ?? null;
    (child as unknown as { parent: StubNode }).parent = node;
    return child;
  };
  extra.removeChild = (child:StubNode) => {
    node.children = node.children.filter((item) => item !== child);
    node.firstChild = node.children[0] ?? null;
    return child;
  };
  // A dialog takes itself out of document.body when it closes, so the next one is the one that is pressed.
  extra.remove = () => {
    const parent = extra.parent as StubNode | undefined;
    if (!parent) return;
    parent.children = parent.children.filter((item) => item !== node);
    parent.firstChild = parent.children[0] ?? null;
  };
  extra.append = (...children: StubNode[]) => children.forEach((child) => (extra.appendChild as (item: StubNode) => StubNode)(child));
  extra.setAttribute = () => {};
  extra.removeAttribute = () => {};
  extra.addEventListener = (name: string, handler: () => void) => {
    const list = listeners.get(name) || [];
    list.push(handler);
    listeners.set(name, list);
  };
  /** What a click or a change on this element does. */
  extra.fire = (name: string) => (listeners.get(name) || []).forEach((handler) => handler());
  extra.focus = () => {};
  extra.contains = () => false;
  extra.closest = () => null;
  extra.querySelectorAll = () => [];
  extra.querySelector = () => null;
  return node;
}

const byId = new Map<string, StubNode>();
const body = stubElement("body");
globals.document = {
  getElementById: (id: string) => {
    if (!byId.has(id)) byId.set(id, stubElement(id));
    return byId.get(id)!;
  },
  querySelector: () => stubElement(),
  querySelectorAll: () => [],
  createElement: () => stubElement(),
  createTextNode: (text: string) => ({ textContent: String(text) }) as unknown as StubNode,
  addEventListener: () => {},
  removeEventListener: () => {},
  activeElement: null,
  hidden: false,
  body,
};
// confirmDialog checks `previousFocus instanceof HTMLElement` when it closes.
globals.HTMLElement = class HTMLElement {};
globals.setTimeout = () => 0;
globals.clearTimeout = () => {};
globals.requestAnimationFrame = (callback: () => void) => {
  callback();
  return 0;
};

type Panel = {
  elements: Record<string, StubNode>;
  state: Record<string, any>;
};
type DocumentsTab = {
  resetFilesTab(): void;
  loadCollectionFiles(options?: { quiet?: boolean }): Promise<void>;
};

const panel = (await import(new URL("../admin/js/state.js", import.meta.url).href)) as Panel;
const tab = (await import(new URL("../admin/js/views/documents.js", import.meta.url).href)) as DocumentsTab;

/** Every request the tab sent, with its method and body; the answers are pattern-matched like the keys tab's. */
type Request = { url: string; method: string; body: unknown };
const requests: Request[] = [];
type Answer = unknown | ((url: string, init?: { method?: string; body?: string }) => unknown);
let answers: Record<string, Answer> = {};

globals.fetch = async (url: string, init?: { method?: string; body?: string }) => {
  requests.push({ url: String(url), method: (init?.method || "GET").toUpperCase(), body: init?.body ? JSON.parse(init.body) : undefined });
  const matched = Object.keys(answers).find((pattern) => new RegExp(pattern).test(String(url)));
  const given = matched ? answers[matched] : {};
  const answer = typeof given === "function" ? given(String(url), init) : given;
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(answer),
  };
};

const text = (node: StubNode | undefined): string => !node ? ""
  : (typeof node.textContent === "string" ? node.textContent : "") + (node.children ?? []).map(text).join("");

function buttonLabelled(root: StubNode, label: string): StubNode | undefined {
  for (const child of root.children ?? []) {
    if (child.firstChild?.textContent === label) return child;
    const found = buttonLabelled(child, label);
    if (found) return found;
  }
  return undefined;
}

const settle = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); };

async function press(root: StubNode, label: string): Promise<void> {
  const button = buttonLabelled(root, label);
  assert.ok(button, `a "${label}" button is on the screen`);
  (button as unknown as { fire(name: string): void }).fire("click");
  await settle();
}

/** One file of the listing; the fields the tab reads and nothing more. */
function file(name: string, includeInSearch = true) {
  return { name, sizeBytes: 10, modifiedAt: null, supported: true, ocrNeed: null, includeInSearch };
}

/** The listing the files route answers from on; the hide test flips it when the PATCH lands, like the server does. */
let currentFiles: ReturnType<typeof file>[] = [];
let writable = true;

function resetFilesAnswers() {
  answers = {
    "auth/action-token": { actionToken: "tok" },
    "collections/col_1/files$": () => ({
      collectionId: "col_1",
      sourceFolder: writable ? null : "hr",
      writable,
      files: currentFiles,
      fileCount: currentFiles.length,
      totalBytes: 10 * currentFiles.length,
      indexState: { status: "ready", reindexRequired: false, documentsChanged: false, reasons: [] },
    }),
    "collections/col_1/files/": (url: string, init?: { method?: string; body?: string }) => {
      if ((init?.method || "GET").toUpperCase() !== "PATCH") return {};
      const patch = JSON.parse(init?.body || "{}");
      const name = decodeURIComponent(url.split("/files/")[1]);
      currentFiles = currentFiles.map((item) => (item.name === name ? { ...item, includeInSearch: patch.includeInSearch } : item));
      return { fileName: name, includeInSearch: patch.includeInSearch, reindexJob: patch.includeInSearch ? { id: "job_1", status: "queued" } : null };
    },
    "collections/col_1$": { collection: { id: "col_1", displayName: "Docs", status: "ready" } },
  };
}

/** Opens the collection the way the inspector does and loads its documents, as opening the tab does. */
async function openFiles(capabilities: string[], files: ReturnType<typeof file>[], asWritable = true): Promise<void> {
  writable = asWritable;
  currentFiles = files;
  resetFilesAnswers();
  requests.length = 0;
  panel.state.auth = { authenticated: true, capabilities };
  panel.state.selectedCollection = { id: "col_1", displayName: "Docs", status: "ready" };
  panel.state.serverInfo = { uploads: { maxFilesPerRequest: 20, maxFileSizeBytes: 50 * 1024 * 1024 } };
  // No dialog of an earlier test stays in the body: the modules are one instance for the whole file.
  body.children.splice(0);
  body.firstChild = null;
  tab.resetFilesTab();
  await tab.loadCollectionFiles();
  await settle();
}

const list = () => panel.elements.filesList;

describe("the includeInSearch switch in the Documents tab", () => {
  it("marks a document that is out of search, dimmed and badged but never hidden from the admins", async () => {
    await openFiles(["read", "manageDocuments"], [file("current.pdf"), file("superseded.pdf", false)]);
    const drawn = text(list());
    assert.match(drawn, /superseded\.pdf/, "the hidden document is listed like every other file");
    assert.match(drawn, /Out of search/, "and marked as out of search");
    // The dimmed cells are the hidden row's text cells and only those (deliberate state, not a
    // failure): the dimming sits on the text and not on the row, so the row's own buttons — the
    // ones a person acts with — are never dimmed and stay readable in both screens.
    const dimmed: StubNode[] = [];
    const collectDimmed = (node: StubNode) => {
      if (node?.classList?.contains("opacity-60")) dimmed.push(node);
      (node?.children ?? []).forEach(collectDimmed);
    };
    collectDimmed(list());
    assert.equal(dimmed.length, 3, "the hidden row's three text cells are dimmed");
    const parentOf = (node: StubNode) => (node as unknown as { parent?: StubNode }).parent;
    const hiddenRow = parentOf(dimmed[0]);
    assert.ok(hiddenRow, "the dimmed cells hang on a row");
    for (const cell of dimmed) {
      assert.equal(parentOf(cell), hiddenRow, "all three sit on one row");
      assert.ok(!buttonLabelled(cell, "Back in search") && !buttonLabelled(cell, "Open"), "no button is inside a dimmed cell");
    }
    assert.ok(!hiddenRow.classList.contains("opacity-60"), "the row itself is not dimmed");
    assert.match(text(hiddenRow), /superseded\.pdf/, "and it is the hidden document's");
    assert.ok(!text(hiddenRow).includes("current.pdf"));
    // And the rows offer the opposite turns of the switch, undimmed.
    assert.ok(buttonLabelled(hiddenRow, "Back in search"), "the hidden one can be read back in");
    const visibleRow = (list().children ?? []).map(function find(node: StubNode): StubNode | undefined {
      if (!node?.children) return undefined;
      if (text(node).includes("current.pdf") && buttonLabelled(node, "Open")) return node;
      for (const child of node.children) { const hit = find(child); if (hit) return hit; }
      return undefined;
    }).find(Boolean);
    assert.ok(visibleRow, "a row for the visible document");
    assert.ok(buttonLabelled(visibleRow!, "Out of search"), "the visible one can be taken out");
  });

  it("offers the switch on a read-only server folder collection, where Delete is not offered", async () => {
    await openFiles(["read", "manageDocuments"], [file("policy.pdf")], false);
    const drawn = list();
    assert.ok(buttonLabelled(drawn, "Out of search"), "the switch is not a write to the folder, so it is there");
    assert.ok(!buttonLabelled(drawn, "Delete"), "but the files themselves stay read-only");
  });

  it("offers nothing to a role without manageDocuments", async () => {
    await openFiles(["read"], [file("policy.pdf")]);
    assert.ok(!buttonLabelled(list(), "Out of search"));
    assert.ok(!buttonLabelled(list(), "Delete"));
  });

  it("hiding asks once, then PATCHes the document and the row turns into the hidden one", async () => {
    await openFiles(["read", "manageDocuments"], [file("policy.pdf")]);
    await press(list(), "Out of search");

    // Nothing has gone out yet: the dialog asks first, in the document's own name.
    assert.ok(!requests.some((request) => request.method === "PATCH"), "no PATCH before the confirmation");
    assert.match(text(body), /Take "policy\.pdf" out of search\?/);
    await press(body, "Out of search");

    const patch = requests.find((request) => request.method === "PATCH");
    assert.ok(patch, "the confirmation sent the PATCH");
    assert.equal(patch!.url, "/v1/admin/collections/col_1/files/policy.pdf");
    assert.deepEqual(patch!.body, { includeInSearch: false });
    await settle();
    // The listing is read again (the stub answers it hidden now), and the row is the hidden one.
    assert.match(text(list()), /Out of search/);
    assert.ok(buttonLabelled(list(), "Back in search"));
    assert.match(text(panel.elements.toastContainer), /out of search/i);
  });

  it("showing again PATCHes true and the toast carries the re-index job the server started", async () => {
    await openFiles(["read", "manageDocuments"], [file("policy.pdf", false)]);
    await press(list(), "Back in search");
    assert.ok(!requests.some((request) => request.method === "PATCH"), "no PATCH before the confirmation");
    await press(body, "Back in search");

    const patch = requests.find((request) => request.method === "PATCH");
    assert.ok(patch, "the confirmation sent the PATCH");
    assert.deepEqual(patch!.body, { includeInSearch: true });
    await settle();
    assert.match(text(panel.elements.toastContainer), /job_1/, "the answer's job is what the user is told about");
  });

  it("a cancel sends nothing", async () => {
    await openFiles(["read", "manageDocuments"], [file("policy.pdf")]);
    await press(list(), "Out of search");
    await press(body, "Cancel");
    assert.ok(!requests.some((request) => request.method === "PATCH"), "the dialog closed without the PATCH");
    assert.equal(currentFiles[0].includeInSearch, true, "and nothing changed");
  });
});
