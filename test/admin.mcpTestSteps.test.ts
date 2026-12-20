import assert from "node:assert/strict";
import { describe, it } from "node:test";

/**
 * The MCP test of the AI assistants tab, driven the way a user drives it: the real module (admin/js/views/mcpTest.js)
 * with a stub DOM and a stub `fetch` that answers the JSON-RPC the panel sends, as admin.useInAppTab.test.ts does
 * for the loader. What is checked is what the user sees between the two steps: whether the call block is on the
 * screen, and which button a step is reachable with.
 */

const globals = globalThis as unknown as Record<string, unknown>;

type StubNode = {
  id: string;
  children: StubNode[];
  firstChild: StubNode | null;
  textContent: string;
  value: string;
  disabled: boolean;
  classList: { contains(name: string): boolean };
};

function stubElement(id = ""): StubNode {
  const classes = new Set<string>();
  const listeners = new Map<string, Array<() => void>>();
  const node = {
    id,
    children: [] as StubNode[],
    firstChild: null as StubNode | null,
    childNodes: [] as StubNode[],
    textContent: "",
    value: "",
    disabled: false,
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
  } as StubNode;
  const extra = node as unknown as Record<string, unknown>;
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
  (node as unknown as { fire(name: string): void }).fire = extra.fire as (name: string) => void;
  return node;
}

const byId = new Map<string, StubNode>();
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
  activeElement: null,
  hidden: false,
  body: stubElement("body"),
};
globals.setTimeout = () => 0;
globals.clearTimeout = () => {};

const panel = (await import(new URL("../admin/js/state.js", import.meta.url).href)) as { elements: Record<string, StubNode>; state: Record<string, any> };
const test_ = (await import(new URL("../admin/js/views/mcpTest.js", import.meta.url).href)) as {
  renderMcpTest(manage: boolean): void;
  setupMcpTest(): void;
};
const useInApp = (await import(new URL("../admin/js/views/useInApp.js", import.meta.url).href)) as {
  setupUseInAppTab(): void;
  loadAssistantsTab(): Promise<void>;
};

const KEY_A = { id: "key_a", name: "Help site", key: "rsk_aaaaaaaaaaaaaaaa", allowedOrigins: [], maxRequestsPerMinute: 60, lastUsedAt: null, notes: [] };
const KEY_B = { id: "key_b", name: "Notebook", key: "rsk_bbbbbbbbbbbbbbbb", allowedOrigins: [], maxRequestsPerMinute: 60, lastUsedAt: null, notes: [] };
const TOOLS = { tools: [{ name: "ragstation_search", inputSchema: { properties: { question: {}, k: {} } } }] };

/** The collection's keys the stub answers `GET .../access-keys` with; `fail` makes the MCP connection fail instead. */
let keys: unknown[] = [KEY_A];
let fail = false;
const sent: string[] = [];
/** Every address the tab asked for, so a test can say what it did *not* ask for. */
const asked: string[] = [];

const json = (body: unknown, status = 200) => ({
  ok: status < 400, status, statusText: status < 400 ? "OK" : "Error",
  headers: { get: () => "application/json" }, text: async () => JSON.stringify(body),
});

globals.fetch = async (url: string, init?: { body?: string }) => {
  const address = String(url);
  asked.push(address);
  if (address.includes("/access-keys")) return json({ accessKeys: keys, warnings: [] });
  if (address.includes("/snippets")) return json({ snippets: [], warnings: [] });
  if (address.includes("/audit-log/")) return json({ mcpUsage: [], logRetentionDays: null });
  // The MCP endpoint: one JSON-RPC request per call, answered as the server would.
  const body = JSON.parse(String(init?.body ?? "{}")) as { method: string };
  sent.push(body.method);
  if (fail) return json({ error: { message: "unauthorised" } }, 401);
  if (body.method === "initialize") return json({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "ragstation", version: "1" } } });
  if (body.method === "tools/list") return json({ jsonrpc: "2.0", id: 2, result: TOOLS });
  return json({ jsonrpc: "2.0", id: 3, result: {} });
};

// The panel wires its handlers once, when it boots (setupUseInAppTab in main.js, which sets up the MCP test too);
// the stub nodes are the same objects for the whole file, so wiring them again would stack a handler on every click.
useInApp.setupUseInAppTab();

/**
 * Opens a collection through the real loader, as the inspector does when the AI assistants tab is chosen: the keys
 * are read, the picker is filled and nothing is connected yet.
 */
async function openCollection(collectionId: string, collectionKeys: unknown[] = [KEY_A], capabilities = ["read", "manageAccessKeys"]) {
  sent.length = 0;
  asked.length = 0;
  fail = false;
  keys = collectionKeys;
  panel.state.auth = { authenticated: true, capabilities };
  panel.state.selectedCollection = { id: collectionId, displayName: "Docs" };
  panel.state.activeTab = "assistants";
  await useInApp.loadAssistantsTab();
}

/** Lets the module's awaits finish (the stub answers are already resolved promises). */
const settle = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); };

const callBlockHidden = () => panel.elements.useMcpCallSection.classList.contains("hidden");
const fire = (id: string, name: string) => (panel.elements[id] as unknown as { fire(name: string): void }).fire(name);

describe("the MCP test's two steps", () => {
  it("shows the connect step first, and the call block only after the connection worked", async () => {
    await openCollection("col_1");
    assert.equal(callBlockHidden(), true, "nothing to call before a connection: the block is out of the way");
    assert.equal(panel.elements.btnUseMcpConnect.disabled, false);

    await fire("btnUseMcpConnect", "click");
    await settle();
    assert.deepEqual(sent, ["initialize", "tools/list"], "the first step is the handshake and the tool list");
    assert.equal(callBlockHidden(), false, "the connection worked, so the call is on offer");
    assert.match(panel.elements.useMcpStatus.textContent, /Connected to ragstation 1: 1 tool\(s\)\./, "the server's own words and the tool count");
    assert.equal(panel.elements.btnUseMcpCall.disabled, false, "the listed tool can be called");
  });

  it("takes the call block away again when the key changes, because the tools were listed with the old one", async () => {
    await openCollection("col_2");
    await fire("btnUseMcpConnect", "click");
    await settle();
    assert.equal(callBlockHidden(), false);

    panel.elements.useMcpKey.value = KEY_B.id;
    fire("useMcpKey", "change");
    assert.equal(callBlockHidden(), true, "another key is another connection");
    assert.equal(panel.elements.useMcpStatus.textContent, "", "and the first step's status starts again");
    assert.equal(panel.elements.btnUseMcpCall.disabled, true, "no tool is listed for the new key");
  });

  it("takes the call block away again when the connection fails", async () => {
    await openCollection("col_3");
    fail = true;
    await fire("btnUseMcpConnect", "click");
    await settle();
    assert.equal(callBlockHidden(), true, "a connection that did not work offers nothing to call");
    assert.match(panel.elements.useMcpStatus.textContent, /Failed: unauthorised/);
  });

  it("takes the call block away again when the picked key is deleted while the tab is open", async () => {
    await openCollection("col_4");
    await fire("btnUseMcpConnect", "click");
    await settle();
    assert.equal(callBlockHidden(), false);

    // The keys are read again after the delete, as the loader does: the collection has none left.
    keys = [];
    await useInApp.loadAssistantsTab();
    assert.equal(callBlockHidden(), true, "no key, no connection, and nothing to call");
    assert.equal(panel.elements.btnUseMcpConnect.disabled, true, "with no key the connection cannot be made");
  });
});

describe("the AI assistants tab with no access key", () => {
  const hidden = (id: string) => panel.elements[id].classList.contains("hidden");

  it("says a key is needed and links to the tab that creates one, instead of a setup to copy", async () => {
    await openCollection("col_no_key", []);
    assert.equal(hidden("useMcpNoKeyNote"), false, "the note stands where the picker would be");
    assert.match(panel.elements.useMcpNoKeyText.textContent, /no access key/);
    // The link's words are the page's (admin.mcpTest.test.ts reads them out of index.html); here it is shown.
    assert.equal(hidden("linkUseMcpCreateKey"), false, "and the link to where one is created");

    // Nothing to pick, and nothing that needs a key to copy: the samples are not even asked for, so no
    // YOUR_ACCESS_KEY placeholder can reach the screen.
    assert.equal(hidden("useMcpKeySection"), true);
    assert.equal(hidden("useMcpConnectionSection"), true);
    assert.equal(hidden("useMcpPromptSection"), true);
    assert.equal(asked.filter((url) => url.includes("/snippets")).length, 0, "the samples are not requested without a key");

    // The test stays on the screen with its buttons disabled: it is the next step, and it cannot be made yet.
    assert.equal(hidden("useMcpSection"), false);
    assert.equal(panel.elements.btnUseMcpConnect.disabled, true);
    assert.equal(panel.elements.useMcpKey.disabled, true);
  });

  it("tells a user who may not manage keys that an admin has to give one, and offers no link they cannot use", async () => {
    await openCollection("col_viewer", [], ["read"]);
    assert.equal(hidden("useMcpNoKeyNote"), false);
    assert.match(panel.elements.useMcpNoKeyText.textContent, /Only an admin can see or create one/);
    assert.equal(hidden("linkUseMcpCreateKey"), true, "they cannot create one, so there is nothing to link to");
    assert.equal(hidden("useMcpConnectionSection"), true);
    assert.equal(hidden("useMcpPromptSection"), true);
    assert.equal(asked.some((url) => url.includes("/snippets")), false);
    assert.equal(hidden("useMcpSection"), true, "the test is for those who may read a key, as before");
  });

  it("takes the note away, and asks for the samples again, once the collection has a key", async () => {
    await openCollection("col_then_key", []);
    assert.equal(hidden("useMcpNoKeyNote"), false);
    keys = [KEY_A];
    await useInApp.loadAssistantsTab();
    assert.equal(hidden("useMcpNoKeyNote"), true);
    assert.equal(hidden("useMcpKeySection"), false);
    assert.equal(panel.elements.btnUseMcpConnect.disabled, false);
    assert.equal(asked.filter((url) => url.includes("/snippets")).at(-1), "/v1/admin/collections/col_then_key/snippets?accessKeyId=key_a");
  });
});