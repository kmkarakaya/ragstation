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

const KEY_A = { id: "key_a", name: "Help site", key: "rsk_aaaaaaaaaaaaaaaa", allowedOrigins: [], maxRequestsPerMinute: 60, lastUsedAt: null, notes: [] };
const KEY_B = { id: "key_b", name: "Notebook", key: "rsk_bbbbbbbbbbbbbbbb", allowedOrigins: [], maxRequestsPerMinute: 60, lastUsedAt: null, notes: [] };
const TOOLS = { tools: [{ name: "ragstation_search", inputSchema: { properties: { question: {}, k: {} } } }] };

/** Answers every JSON-RPC call with what the server would; `fail` makes the connection fail instead. */
let fail = false;
const sent: string[] = [];

globals.fetch = async (_url: string, init?: { body?: string }) => {
  const body = JSON.parse(String(init?.body ?? "{}")) as { method: string };
  sent.push(body.method);
  if (fail) {
    return { ok: false, status: 401, statusText: "Unauthorized", headers: { get: () => "application/json" }, text: async () => JSON.stringify({ error: { message: "unauthorised" } }) };
  }
  const answer = body.method === "initialize"
    ? { jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "ragstation", version: "1" } } }
    : body.method === "tools/list" ? { jsonrpc: "2.0", id: 2, result: TOOLS } : { jsonrpc: "2.0", id: 3, result: {} };
  return { ok: true, status: 200, statusText: "OK", headers: { get: () => "application/json" }, text: async () => JSON.stringify(answer) };
};

// The panel wires its handlers once, when it boots (setupUseInAppTab in main.js); the stub nodes are the same
// objects for the whole file, so wiring them again would stack a second handler on every click.
test_.setupMcpTest();

/** The tab as the loader leaves it: the collection's keys known, the test shown to an admin, nothing connected. */
function openCollection(collectionId: string, keys: unknown[] = [KEY_A]) {
  sent.length = 0;
  fail = false;
  panel.state.auth = { authenticated: true, capabilities: ["read", "manageAccessKeys"] };
  panel.state.selectedCollection = { id: collectionId, displayName: "Docs" };
  panel.state.useInApp = { collectionId, keys, keysWarnings: [], snippets: null, keyId: "", kind: "chat-widget", mode: "" };
  test_.renderMcpTest(true);
}

/** Lets the module's awaits finish (the stub answers are already resolved promises). */
const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

const callBlockHidden = () => panel.elements.useMcpCallSection.classList.contains("hidden");
const fire = (id: string, name: string) => (panel.elements[id] as unknown as { fire(name: string): void }).fire(name);

describe("the MCP test's two steps", () => {
  it("shows the connect step first, and the call block only after the connection worked", async () => {
    openCollection("col_1");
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
    openCollection("col_2");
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
    openCollection("col_3");
    fail = true;
    await fire("btnUseMcpConnect", "click");
    await settle();
    assert.equal(callBlockHidden(), true, "a connection that did not work offers nothing to call");
    assert.match(panel.elements.useMcpStatus.textContent, /Failed: unauthorised/);
  });

  it("takes the call block away again when the picked key is deleted while the tab is open", async () => {
    openCollection("col_4");
    await fire("btnUseMcpConnect", "click");
    await settle();
    assert.equal(callBlockHidden(), false);

    // The keys are reloaded after the delete: the picked one is gone, so the next one takes its place.
    panel.state.useInApp.keys = [];
    test_.renderMcpTest(true);
    assert.equal(callBlockHidden(), true);
    assert.equal(panel.elements.btnUseMcpConnect.disabled, true, "with no key the connection cannot be made");
  });
});