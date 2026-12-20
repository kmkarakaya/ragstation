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
    (child as unknown as { parent: StubNode }).parent = node;
    return child;
  };
  extra.removeChild = (child: StubNode) => {
    node.children = node.children.filter((item) => item !== child);
    node.firstChild = node.children[0] ?? null;
    return child;
  };
  // A dialog takes itself out of document.body when it closes, so the next one is the one that is pressed.
  extra.remove = () => {
    const parent = (extra.parent as StubNode | undefined);
    if (!parent) return;
    parent.children = parent.children.filter((item) => item !== node);
    parent.firstChild = parent.children[0] ?? null;
  };
  extra.append = (...children: StubNode[]) => children.forEach((child) => (extra.appendChild as (item: StubNode) => StubNode)(child));
  // setButtonLoading snapshots `childNodes` and puts them back with `replaceChildren`.
  extra.replaceChildren = (...children: StubNode[]) => {
    node.children = children;
    node.firstChild = children[0] ?? null;
  };
  Object.defineProperty(extra, "childNodes", { get: () => node.children });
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
type UseInAppTab = {
  loadUseInAppTab(): Promise<void>;
  loadAssistantsTab(): Promise<void>;
  setupUseInAppTab(): void;
  saveAccessKey(event?: { preventDefault(): void }): Promise<void>;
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

/**
 * Every request the tab sent, and the answers it gets: an answer is a body, a status for a failure, or a function of
 * the request (so a test can answer a create or a delete differently from a read).
 */
type Answer = unknown | { status: number } | ((url: string, init?: { method?: string; body?: string }) => unknown);
let answers: Record<string, Answer>;
const requests: string[] = [];

globals.fetch = async (url: string, init?: { method?: string; body?: string }) => {
  requests.push(String(url));
  const matched = Object.keys(answers).find((pattern) => new RegExp(pattern).test(String(url)));
  const given = matched ? answers[matched] : {};
  const answer = typeof given === "function" ? given(String(url), init) : given;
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

/** The collection's keys as they stand now, so a create or a delete changes what the next read answers. */
let current: Array<typeof KEY> = [KEY];

const text = (node: StubNode | undefined): string => !node ? ""
  : (typeof node.textContent === "string" ? node.textContent : "") + (node.children ?? []).map(text).join("");

/** The button labelled `label` anywhere under `root` (a key card's Delete, a dialog's Confirm). */
function buttonLabelled(root: StubNode, label: string): StubNode | undefined {
  for (const child of root.children ?? []) {
    if (child.firstChild?.textContent === label) return child;
    const found = buttonLabelled(child, label);
    if (found) return found;
  }
  return undefined;
}

/** Presses a button the panel drew (a key card's, or the dialog a delete opens), and lets it finish. */
async function press(root: StubNode, label: string): Promise<void> {
  const button = buttonLabelled(root, label);
  assert.ok(button, `a "${label}" button is on the screen`);
  (button as unknown as { fire(name: string): void }).fire("click");
  await settle();
}

/** Lets the loader's awaits finish (the stub answers are already resolved promises). */
const settle = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); };

/**
 * Opens the collection the way the inspector does on one of its two key tabs (`tab`: which loader the inspector
 * calls), and returns what the tabs drew. `collectionKeys` is what the access-keys route answers from then on.
 */
async function openWith(
  answersFor: typeof answers,
  capabilities: string[] = ["read", "manageAccessKeys"],
  openedTab: "use" | "assistants" = "assistants",
  collectionKeys: Array<typeof KEY> = [KEY],
): Promise<{ keys: string; usage: string; note: string }> {
  requests.length = 0;
  current = collectionKeys;
  answers = {
    "/access-keys": { accessKeys: current, warnings: [] },
    "mcp-usage": { mcpUsage: [USAGE], logRetentionDays: 30 },
    "/snippets": MCP_SAMPLES,
    ...answersFor,
  };
  panel.state.auth = { authenticated: true, capabilities };
  panel.state.selectedCollection = { id: "col_1", displayName: "Docs" };
  panel.state.activeTab = openedTab;
  panel.state.useInApp = { collectionId: null, keys: [], keysWarnings: [], snippets: null, keyId: "", kind: "chat-widget", mode: "", mcpSnippets: null, mcpKeyId: "", mcpUsage: [], mcpUsageRetention: null, mcpUsageError: null };
  byId.get("useKeysList")?.children.splice(0);
  byId.get("useMcpUsageList")?.children.splice(0);
  if (openedTab === "assistants") await tab.loadAssistantsTab();
  else await tab.loadUseInAppTab();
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

describe("a key created or deleted without reloading the page", () => {
  const KEY_3 = { id: "key_3", name: "Terminal", key: "rsk_ccc333", allowedOrigins: [], maxRequestsPerMinute: 60, lastUsedAt: null, notes: [] };
  const hidden = (id: string) => panel.elements[id].classList.contains("hidden");
  const lastSnippets = () => requests.filter((url) => url.includes("/snippets")).at(-1) || "";

  /**
   * The Use in your app tab over a collection whose keys are `kept`, with the access-keys routes behaving like the
   * server's: a POST adds the key it returns, a DELETE takes the one in the address away, a GET lists what is left.
   */
  async function openUseTab(kept: Array<typeof KEY>) {
    current = kept;
    return openWith({
      "/access-keys": (url: string, init?: { method?: string }) => {
        if (init?.method === "POST") {
          current = [...current, KEY_3];
          return { accessKey: { ...KEY_3, warnings: [] } };
        }
        if (init?.method === "DELETE") {
          const id = String(url).split("/").pop();
          current = current.filter((key) => key.id !== id);
          return {};
        }
        return { accessKeys: current, warnings: [] };
      },
    }, ["read", "manageAccessKeys"], "use", kept);
  }

  /** Deletes the key of the card named `name`: its Delete button, then the confirmation's. */
  async function deleteKey(name: string) {
    const card = (panel.elements.useKeysList.children as StubNode[]).find((item) => text(item).includes(name));
    assert.ok(card, `a card for "${name}" is on the screen`);
    await press(card!, "Delete");
    await press(body, "Delete key");
    await settle();
  }

  it("the first key created leaves the no-key state, and the code below uses it", async () => {
    await openUseTab([]);
    assert.equal(hidden("useMcpNoKeyNote"), false, "the collection has no key yet");

    // The key form is filled the way the user fills it and sent.
    panel.elements.useKeyName.value = "Terminal";
    await tab.saveAccessKey({ preventDefault() {} });

    assert.equal(hidden("useMcpNoKeyNote"), true, "the note is gone as soon as there is a key");
    assert.equal(panel.elements.btnUseMcpConnect.disabled, false, "and the test can be connected");
    assert.equal(panel.state.useInApp.keyId, KEY_3.id, "the code uses the key that was just created");
    assert.match(lastSnippets(), /accessKeyId=key_3/);
  });

  it("a key created on the Use in your app tab does not move the key the AI assistants tab works with", async () => {
    await openUseTab([KEY]);
    panel.elements.useKeyName.value = "Terminal";
    await tab.saveAccessKey({ preventDefault() {} });

    await tab.loadAssistantsTab();
    assert.equal(panel.state.useInApp.mcpKeyId, KEY.id, "the picked key stays picked; the user picks the new one");
    assert.equal(panel.elements.useMcpConnectionKeyName.textContent, "Access key: Assistant");
    assert.equal(panel.state.useInApp.keyId, KEY_3.id, "the code the tab that was on screen shows uses the new key");
  });

  it("deleting the last key gives the AI assistants tab its no-key state, and nothing of the key is left", async () => {
    await openUseTab([KEY_2]);
    await tab.loadAssistantsTab();
    assert.equal(panel.state.useInApp.mcpKeyId, KEY_2.id);
    assert.equal(hidden("useMcpConnectionSection"), false, "the setup of that key is on the screen");

    await deleteKey("Notebook");

    assert.equal(panel.state.useInApp.keyId, "", "the code's picker has no key left");
    assert.equal(panel.state.useInApp.mcpKeyId, "", "and so has the AI assistants tab's");
    assert.equal(panel.state.useInApp.mcpSnippets, null, "nothing of the deleted key's samples is left to draw");
    assert.equal(hidden("useMcpNoKeyNote"), false, "the tab is in its no-key state");
    assert.equal(hidden("useMcpConnectionSection"), true, "and no setup text of a deleted key is on the screen");
    assert.equal(panel.elements.btnUseMcpConnect.disabled, true);
  });

  it("deleting one of several keys leaves the other one working, in both tabs", async () => {
    await openUseTab([KEY, KEY_2]);
    await tab.loadAssistantsTab();
    assert.equal(panel.elements.useMcpConnectionKeyName.textContent, "Access key: Notebook", "the newest is picked");

    // Delete the key the AI assistants tab works with; the older one stays.
    await deleteKey("Notebook");

    assert.equal(panel.state.useInApp.mcpKeyId, KEY.id, "the rule falls back to the key that is left");
    assert.equal(panel.state.useInApp.mcpSnippets, null, "the deleted key's samples are not kept");
    await tab.loadAssistantsTab();
    assert.equal(panel.elements.useMcpConnectionKeyName.textContent, "Access key: Assistant");
    assert.equal(hidden("useMcpNoKeyNote"), true);
    assert.match(lastSnippets(), /accessKeyId=key_1/);
  });
});