import assert from "node:assert/strict";
import { describe, it } from "node:test";

/**
 * Where a public request came from in the Audit log view: the badge the Source cell puts next to the key, and the
 * `channel` parameter the view asks `GET /v1/admin/audit-log` with. The real modules (admin/js/views/audit.js and
 * admin/js/api.js) with a stub DOM and no fetch, as admin.mcpTestSteps.test.ts does.
 */

const globals = globalThis as unknown as Record<string, unknown>;

type StubNode = {
  children: StubNode[];
  firstChild: StubNode | null;
  textContent: string;
  className: string;
  value: string;
  type: string;
  checked: boolean;
  dataset: Record<string, string>;
};

function stubElement(): StubNode {
  const node = {
    children: [] as StubNode[],
    firstChild: null as StubNode | null,
    textContent: "",
    className: "",
    value: "",
    type: "",
    checked: false,
    dataset: {} as Record<string, string>,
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
  extra.setAttribute = () => {};
  extra.querySelectorAll = () => [];
  extra.contains = () => false;
  return node;
}

globals.document = {
  getElementById: () => stubElement(),
  querySelector: () => stubElement(),
  querySelectorAll: () => [],
  createElement: () => stubElement(),
  createTextNode: (text: string) => ({ children: [], firstChild: null, textContent: String(text), className: "", value: "", type: "", checked: false, dataset: {} }) as unknown as StubNode,
  addEventListener: () => {},
  activeElement: null,
  hidden: false,
  body: stubElement(),
};
globals.setTimeout = () => 0;
globals.clearTimeout = () => {};

const panel = (await import(new URL("../admin/js/state.js", import.meta.url).href)) as { state: Record<string, any>; elements: Record<string, StubNode | undefined> };
const api = (await import(new URL("../admin/js/api.js", import.meta.url).href)) as { adminAuditLogUrl(options: unknown): string };
const audit = (await import(new URL("../admin/js/views/audit.js", import.meta.url).href)) as {
  formatAuditSource(record: unknown): { title: string | null; lines: string[]; channel: string | null };
  createAuditLogRow(record: unknown): StubNode;
  renderAuditChannelPickerList(): void;
};

/** Every text under a node, in order: the stub keeps a text node as a child, not as its parent's textContent. */
function textOf(node: StubNode | null | undefined): string {
  if (!node) return "";
  return [node.textContent, ...node.children.map(textOf)].filter(Boolean).join(" ");
}

/** The Source cell of a rendered row (the fourth of the nine) and its badges. */
function sourceCell(record: unknown): { text: string; badges: string[] } {
  const row = audit.createAuditLogRow(record);
  const cell = row.children[3]!;
  const badges = cell.children.flatMap((child) => child.children).filter((child) => child.className.includes("rounded-full"));
  return { text: textOf(cell), badges: badges.map((badge) => textOf(badge).trim()) };
}

/**
 * A row as `GET /v1/admin/audit-log` answers it: `channel` is the server's own reading of the row's details
 * (`details.path`, `details.origin`), and the panel shows what it is told. The tests that pin how the server reads a
 * row are in audit.log.test.ts.
 */
const SEARCH_ROW = {
  timestamp: "2026-12-19T08:03:10.772Z",
  operation: "retrieve",
  status: "succeeded",
  accessKeyId: "ak_1",
  channel: "mcp",
  details: { method: "POST", path: "/v1/rag/mcp", statusCode: 200, transport: "mcp", tool: "ragstation_search", accessKeyName: "Assistant" },
};

describe("where a public request came from, in the Audit log view", () => {
  it("says MCP next to the key of a row the MCP server wrote, and of one its limit turned away", () => {
    // The tool call: the MCP server's own row.
    assert.equal(audit.formatAuditSource(SEARCH_ROW).channel, "mcp");
    assert.deepEqual(sourceCell(SEARCH_ROW).badges, ["MCP"]);
    assert.match(sourceCell(SEARCH_ROW).text, /Assistant/);

    // The request the key's rate limit turned away: no transport and no tool (no call was made), the path says it.
    const refused = { ...SEARCH_ROW, operation: "read", status: "rejected", details: { method: "POST", path: "/v1/rag/mcp", statusCode: 429, accessKeyName: "Assistant" } };
    assert.equal(audit.formatAuditSource(refused).channel, "mcp");
    assert.deepEqual(sourceCell(refused).badges, ["MCP"]);

    // A row the server sends with no channel at all is shown without a badge, whatever its details.
    const anonymous = { ...SEARCH_ROW, channel: undefined };
    assert.equal(audit.formatAuditSource(anonymous).channel, null);
    assert.deepEqual(sourceCell(anonymous).badges, []);

    // A value the server does not use is not shown as one.
    assert.equal(audit.formatAuditSource({ ...SEARCH_ROW, channel: "browser" }).channel, null);
    assert.deepEqual(sourceCell({ ...SEARCH_ROW, channel: "browser" }).badges, []);
  });

  it("says Website next to the key of a public request that carried an origin", () => {
    const record = {
      timestamp: "2026-12-19T08:03:10.772Z",
      operation: "retrieve",
      status: "succeeded",
      accessKeyId: "ak_1",
      channel: "website",
      details: { method: "POST", path: "/v1/rag/collections/c1/retrieve", statusCode: 200, origin: "https://shop.example.com", accessKeyName: "Shop" },
    };
    assert.equal(audit.formatAuditSource(record).channel, "website");
    assert.deepEqual(sourceCell(record).badges, ["Website"]);
    assert.match(sourceCell(record).text, /https:\/\/shop\.example\.com/, "the website's own address is still shown");
  });

  it("says App next to the key of a public request that sent no origin", () => {
    const record = {
      timestamp: "2026-12-19T08:03:10.772Z",
      operation: "retrieve",
      status: "succeeded",
      accessKeyId: "ak_2",
      channel: "app",
      details: { method: "POST", path: "/v1/rag/collections/c1/retrieve", statusCode: 200 },
    };
    assert.equal(audit.formatAuditSource(record).channel, "app");
    assert.deepEqual(sourceCell(record).badges, ["App"]);
    assert.match(sourceCell(record).text, /ak_2/, "with no name in the row the key's id is the title");
  });

  it("gives no channel to a row that is not a public request", () => {
    const admin = {
      timestamp: "2026-12-19T08:03:10.772Z",
      operation: "settings_update",
      status: "succeeded",
      userId: "admin",
      channel: null,
      details: { method: "PUT", path: "/v1/admin/settings", statusCode: 200, origin: "http://localhost:3010" },
    };
    assert.equal(audit.formatAuditSource(admin).channel, null);
    assert.deepEqual(sourceCell(admin).badges, [], "the panel's own call is not from a website");
  });

  it("asks the audit log for the channels it selected, with the other filters", () => {
    // The collection filter only keeps the ids of the collections the panel can see.
    panel.state.collections = [{ id: "c1", displayName: "Docs", status: "ready", activePhysicalCollection: "phys_1" }];
    panel.state.auditLogChannelFilter = ["mcp", "website"];
    panel.state.auditLogCollectionFilter = ["c1"];
    panel.state.auditLogOperationFilter = ["retrieve"];
    panel.state.auditLogAccessKeyFilter = ["ak_1"];
    panel.state.auditLogStatusFilter = ["succeeded"];
    panel.state.auditLogAnswerFilter = ["false"];

    const url = new URL(api.adminAuditLogUrl({
      limit: 50,
      collectionIds: panel.state.auditLogCollectionFilter,
      operations: panel.state.auditLogOperationFilter,
      accessKeyIds: panel.state.auditLogAccessKeyFilter,
      statuses: panel.state.auditLogStatusFilter,
      answers: panel.state.auditLogAnswerFilter,
      channels: panel.state.auditLogChannelFilter,
    }), "http://localhost");

    assert.deepEqual(url.searchParams.getAll("channel"), ["mcp", "website"]);
    assert.deepEqual(url.searchParams.getAll("collectionId"), ["c1"]);
    assert.deepEqual(url.searchParams.getAll("operation"), ["retrieve"]);
    assert.deepEqual(url.searchParams.getAll("accessKeyId"), ["ak_1"]);
    assert.deepEqual(url.searchParams.getAll("status"), ["succeeded"]);
    assert.equal(url.searchParams.get("answered"), "false");
    assert.equal(url.searchParams.get("limit"), "50");

    // No channel selected is no filter, and a value the server does not know is not sent.
    panel.state.auditLogChannelFilter = [];
    assert.equal(new URL(api.adminAuditLogUrl({ channels: [] }), "http://localhost").searchParams.getAll("channel").length, 0);
    panel.state.auditLogChannelFilter = ["nope", "app"];
    assert.deepEqual(new URL(api.adminAuditLogUrl({ channels: panel.state.auditLogChannelFilter }), "http://localhost").searchParams.getAll("channel"), ["app"]);
  });

  it("renders the channel picker's explanatory line into its meta element", () => {
    // The picker writes its hint into `elements.auditChannelMeta`, so state.js must look that id up like it looks
    // up the other pickers' meta elements; without the lookup the element is undefined and the line never shows.
    assert.ok(panel.elements.auditChannelMeta, "state.js looks up #auditChannelMeta like the other pickers' meta elements");
    audit.renderAuditChannelPickerList();
    assert.match(
      panel.elements.auditChannelMeta!.textContent,
      /Only the rows of a public request have a channel/,
      "the hint says which rows have a channel",
    );
  });
});