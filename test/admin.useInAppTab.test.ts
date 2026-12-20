import assert from "node:assert/strict";
import { describe, it } from "node:test";

/**
 * What the admin panel draws for the collection's keys and their MCP use, with the real modules and a stub DOM:
 * the panel is a set of browser ES modules with no build step (as in admin.documentsTab.test.ts), so state.js is a
 * plain object, `elements` is filled once by a stub `document.getElementById`, and every request the tab makes goes
 * to a stub `fetch`. What is checked is what the user gets on the screen: the text of the key list and of the
 * AI assistants tab's MCP use section, for each of the states the two answers can be in.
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
    className: "",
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
  extra.append = (...children: StubNode[]) => children.forEach((child) => (extra.appendChild as (item: StubNode) => StubNode)(child));
  extra.remove = () => {};
  extra.setAttribute = () => {};
  extra.removeAttribute = () => {};
  extra.addEventListener = (name: string, handler: () => void) => {
    const list = (listeners.get(name) || []);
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
  Object.defineProperty(extra, "childElementCount", { get: () => node.children.length });
  return node;
}

// state.js asks the DOM for its elements once, when it loads; the stub answers every id with an element of its own,
// so the tab draws into something and the test reads what it drew. The timers are stubbed: a toast would otherwise
// leave a timer running.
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
globals.requestAnimationFrame = (callback: () => void) => {
  callback();
  return 0;
};

type Panel = {
  elements: Record<string, StubNode>;
  state: Record<string, any>;
};
type UseInAppTab = {
  loadUseInAppTab(): Promise<void>;
  loadAssistantsTab(): Promise<void>;
  setupUseInAppTab(): void;
};

const panel = (await import(new URL("../admin/js/state.js", import.meta.url).href)) as Panel;
const tab = (await import(new URL("../admin/js/views/useInApp.js", import.meta.url).href)) as UseInAppTab;

// The panel wires its pickers once, when it boots; the stub nodes are the same objects for the whole file.
tab.setupUseInAppTab();

const KEY = { id: "key_1", name: "Assistant", key: "rsk_1234567890abcdef", allowedOrigins: [], maxRequestsPerMinute: 60, lastUsedAt: null, notes: [] };
const KEY_2 = { id: "key_2", name: "Notebook", key: "rsk_fedcba6543210", allowedOrigins: [], maxRequestsPerMinute: 60, lastUsedAt: null, notes: [] };
/** The two samples the AI assistants tab draws, as the snippets API answers them. */
const MCP_SAMPLES = {
  snippets: [
    { id: "mcp-connection", audience: "mcp", title: "MCP connection details", description: "Point an assistant at it.", code: "http://localhost:3010/v1/rag/mcp" },
    { id: "mcp-setup-prompt", audience: "mcp", title: "MCP setup prompt", description: "Paste into your assistant.", code: "Add this MCP server…" },
  ],
  warnings: [],
};
const USAGE = {
  accessKeyId: "key_1", name: "Assistant", deleted: false, calls: 3, succeeded: 2, failed: 0, refused: 1,
  firstKeptAt: "2026-12-19T11:00:00.000Z", lastUsedAt: "2026-12-19T11:30:00.000Z",
};

/** Every request the tab sent, and the answers it gets: an answer is a body, or a status for a failure. */
let answers: Record<string, unknown> | { status: number };
const requests: string[] = [];

globals.fetch = async (url: string) => {
  requests.push(String(url));
  const matched = Object.keys(answers).find((pattern) => new RegExp(pattern).test(String(url)));
  const answer = matched ? (answers as Record<string, unknown>)[matched] : {};
  const body = typeof (answer as { status?: number }).status === "number"
    ? { code: "INTERNAL_ERROR", message: "The server failed." }
    : answer;
  const status = typeof (answer as { status?: number }).status === "number" ? (answer as { status: number }).status : 200;
  return {
    ok: status < 400,
    status,
    statusText: status < 400 ? "OK" : "Error",
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(body),
  };
};

const text = (node: StubNode | undefined): string => !node ? ""
  : (typeof node.textContent === "string" ? node.textContent : "") + (node.children ?? []).map(text).join("");

/** Lets the loader's awaits finish (the stub answers are already resolved promises). */
const settle = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); };

/** Opens the collection the way the inspector does on the AI assistants tab, and returns what the tabs drew. */
async function openWith(answersFor: typeof answers, capabilities: string[] = ["read", "manageAccessKeys"]): Promise<{ keys: string; usage: string; note: string }> {
  requests.length = 0;
  answers = {
    "/access-keys": { accessKeys: [KEY], warnings: [] },
    "mcp-usage": { mcpUsage: [USAGE], logRetentionDays: 30 },
    "/snippets": MCP_SAMPLES,
    ...answersFor,
  };
  panel.state.auth = { authenticated: true, capabilities };
  panel.state.selectedCollection = { id: "col_1", displayName: "Docs" };
  panel.state.useInApp = { collectionId: null, keys: [], keysWarnings: [], snippets: null, keyId: "", kind: "chat-widget", mode: "", mcpSnippets: null, mcpKeyId: "", mcpUsage: [], mcpUsageRetention: null, mcpUsageError: null };
  byId.get("useKeysList")?.children.splice(0);
  byId.get("useMcpUsageList")?.children.splice(0);
  await tab.loadAssistantsTab();
  return {
    keys: text(panel.elements.useKeysList),
    usage: text(panel.elements.useMcpUsageList),
    note: text(panel.elements.useMcpUsageNote),
  };
}

describe("the Use in your app and AI assistants tabs", () => {
  it("shows a key's MCP use in the AI assistants tab, and asks the API for the counts", async () => {
    const shown = await openWith({});
    assert.ok(requests.includes("/v1/admin/audit-log/mcp-usage?collectionId=col_1"), "the counts are read for the open collection");
    assert.match(shown.usage, /Assistant/);
    assert.match(shown.usage, /3 MCP calls/);
    assert.match(shown.usage, /2 worked/);
    assert.match(shown.usage, /1 refused/);
    assert.match(shown.note, /30 days/);
    // The key's own card is about the key, not about MCP.
    assert.doesNotMatch(shown.keys, /MCP call/);
  });

  it("reads the counts for every role, not only for the one that manages access keys", async () => {
    const shown = await openWith({}, ["read"]);
    assert.ok(requests.includes("/v1/admin/audit-log/mcp-usage?collectionId=col_1"), "GET /v1/admin/audit-log/mcp-usage needs the capability read");
    assert.match(shown.usage, /Assistant/, "the answer names the key, so the operator sees it without the keys");
    assert.doesNotMatch(shown.keys, /Assistant/, "a role that manages no key sees no key card");
  });

  it("says so in the tab when the counts cannot be read, instead of showing nothing", async () => {
    const shown = await openWith({ "mcp-usage": { status: 500 } });
    assert.match(shown.usage, /Could not load the MCP use/, "a failed read is on the screen, not only in a toast");
    assert.doesNotMatch(shown.usage, /No counted MCP call/);
  });

  it("does not claim a key had no call when the kept rows hold none of it", async () => {
    // The two listing tools and the protocol's own requests write no audit row, so a key an assistant has used can
    // still have nothing counted; the line says what the numbers cover, not that nothing happened.
    const shown = await openWith({ "mcp-usage": { mcpUsage: [], logRetentionDays: null } });
    assert.match(shown.usage, /No counted MCP call/);
    assert.doesNotMatch(shown.usage, /No MCP call yet/);
    assert.match(shown.usage, /Assistant/, "an admin sees every key, counted or not");
    assert.doesNotMatch(shown.note, /days/, "no window to state when the log is kept for ever");
  });
});

describe("the AI assistants tab's one key picker", () => {
  /** The snippets the tab asked for last: one request per key it was asked to work with. */
  const snippetsRequest = () => requests.filter((url) => url.includes("/snippets")).at(-1) || "";

  it("picks the collection's only key by itself and shows its name with both samples", async () => {
    await openWith({});
    assert.equal(panel.elements.useMcpKey.value, KEY.id, "one key is picked by itself");
    assert.match(snippetsRequest(), /accessKeyId=key_1/, "the samples are the picked key's");
    assert.equal(panel.elements.useMcpConnectionSection.classList.contains("hidden"), false);
    assert.equal(panel.elements.useMcpPromptSection.classList.contains("hidden"), false);
    assert.equal(panel.elements.useMcpConnectionKeyName.textContent, "Access key: Assistant");
    assert.equal(panel.elements.useMcpPromptKeyName.textContent, "Access key: Assistant");
  });

  it("picks the newest of several keys, and every part of the tab works from that one", async () => {
    await openWith({ "/access-keys": { accessKeys: [KEY, KEY_2], warnings: [] } });
    assert.equal(panel.elements.useMcpKey.value, KEY_2.id, "the newest key, as the panel's other pickers do");
    assert.match(snippetsRequest(), /accessKeyId=key_2/);
    assert.equal(panel.elements.useMcpConnectionKeyName.textContent, "Access key: Notebook");
    assert.equal(panel.elements.useMcpPromptKeyName.textContent, "Access key: Notebook");
    assert.equal(panel.elements.useMcpSection.classList.contains("hidden"), false, "the MCP test works from the same picker");
    assert.equal(panel.elements.btnUseMcpConnect.disabled, false);
  });

  it("reads the samples of the key the user picks, and takes the old key's connection away", async () => {
    await openWith({ "/access-keys": { accessKeys: [KEY, KEY_2], warnings: [] } });
    assert.match(snippetsRequest(), /accessKeyId=key_2/);

    const picker = panel.elements.useMcpKey as unknown as { fire(name: string): void; value: string };
    picker.value = KEY.id;
    picker.fire("change");
    await settle();

    assert.match(snippetsRequest(), /accessKeyId=key_1$/, "the new key's samples replace the old key's");
    assert.equal(panel.elements.useMcpConnectionKeyName.textContent, "Access key: Assistant");
    assert.equal(panel.elements.useMcpPromptKeyName.textContent, "Access key: Assistant");
    assert.equal(panel.state.useInApp.mcpKeyId, KEY.id);
  });
});