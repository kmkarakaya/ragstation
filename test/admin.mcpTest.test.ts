import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * The MCP test of the admin panel's Use in your app tab. Its protocol helpers (admin/js/mcpProtocol.js) are a
 * plain ES module with no imports and no DOM, loaded here as in the browser; the view is checked statically.
 */

type McpTool = { name: string; inputSchema?: { properties?: Record<string, unknown> } };

type McpProtocol = {
  parseMcpResponse(text: string): unknown;
  mcpToolArguments(tool: McpTool | undefined, form?: { question?: string; k?: string; passageId?: string }): Record<string, unknown>;
};

let protocol: McpProtocol;

const searchTool: McpTool = { name: "ragstation_search", inputSchema: { properties: { question: {}, k: {} } } };
const listTool: McpTool = { name: "ragstation_list_collections", inputSchema: { properties: {} } };
const documentsTool: McpTool = { name: "ragstation_list_documents", inputSchema: { properties: {} } };
const readAroundTool: McpTool = { name: "ragstation_read_around", inputSchema: { properties: { passageId: {}, before: {}, after: {} } } };

function readAdminFile(file: string): Promise<string> {
  return readFile(path.resolve(process.cwd(), "admin", file), "utf8");
}

describe("admin panel MCP test", () => {
  before(async () => {
    protocol = (await import(new URL("../admin/js/mcpProtocol.js", import.meta.url).href)) as McpProtocol;
  });

  it("reads a plain JSON answer", () => {
    assert.deepEqual(protocol.parseMcpResponse(' {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n'), {
      jsonrpc: "2.0", id: 1, result: { tools: [] },
    });
  });

  it("reads the data lines of an event-stream answer", () => {
    const text = 'event: message\r\ndata: {"jsonrpc":"2.0","id":2,"result":{"ok":true}}\r\n\r\n';
    assert.deepEqual(protocol.parseMcpResponse(text), { jsonrpc: "2.0", id: 2, result: { ok: true } });
  });

  it("gives null for an answer with no message and throws on broken JSON", () => {
    assert.equal(protocol.parseMcpResponse(""), null);
    assert.equal(protocol.parseMcpResponse("event: message\n\n"), null);
    assert.throws(() => protocol.parseMcpResponse("data: {broken"));
  });

  it("sends only the arguments the tool's schema has, k as a number and k and passageId only when set", () => {
    assert.deepEqual(protocol.mcpToolArguments(searchTool, { question: "  What is hybrid search? ", k: "3" }), {
      question: "What is hybrid search?", k: 3,
    });
    assert.deepEqual(protocol.mcpToolArguments(searchTool, { question: "q", k: "" }), { question: "q" });
    assert.deepEqual(protocol.mcpToolArguments(listTool, { question: "q", k: "3" }), {});
    assert.deepEqual(protocol.mcpToolArguments(documentsTool, { question: "q", k: "3" }), {}, "the documents tool takes no arguments");
    assert.deepEqual(protocol.mcpToolArguments(readAroundTool, { question: "q", k: "3", passageId: "  eyJzIjo0LCJlIjo0LCJoIjoiZjM5NjFkMjk3M2RkYmQxNiJ9 " }), {
      passageId: "eyJzIjo0LCJlIjo0LCJoIjoiZjM5NjFkMjk3M2RkYmQxNiJ9",
    }, "the read-around tool takes the passage id, trimmed, and nothing else the form holds");
    assert.deepEqual(protocol.mcpToolArguments(readAroundTool, { question: "q", k: "3" }), {}, "with no id the call carries none, and the server says the id is required");
    assert.deepEqual(protocol.mcpToolArguments(searchTool, { question: "q", k: "3", passageId: "x" }), { question: "q", k: 3 }, "the search tool takes no passage id");
    assert.deepEqual(protocol.mcpToolArguments(undefined), {});
  });

  it("shows the server's MCP connection details and setup prompt above the MCP test, with no text of its own", async () => {
    const [html, setup, useInApp] = await Promise.all([
      readAdminFile("index.html"),
      readAdminFile("js/views/mcpSetup.js"),
      readAdminFile("js/views/useInApp.js"),
    ]);
    const tab = html.slice(html.indexOf('id="tab-use"'), html.indexOf('id="tab-chatbot"'));
    for (const id of ["useMcpConnectionSection", "useMcpConnectionTitle", "useMcpConnectionDescription", "useMcpConnectionBlock",
      "btnUseMcpConnectionCopy", "useMcpPromptSection", "useMcpPromptTitle", "useMcpPromptDescription", "useMcpPromptBlock", "btnUseMcpPromptCopy"]) {
      assert.ok(tab.includes(`id="${id}"`), `${id} is in the Use in your app tab`);
    }
    // The order the setup follows: the details, then the prompt to paste, then the test of the connection.
    const at = (needle: string) => tab.indexOf(needle);
    assert.ok(at('id="useMcpConnectionSection"') < at('id="useMcpPromptSection"') && at('id="useMcpPromptSection"') < at('id="useMcpSection"'),
      "connection details, then the setup prompt, then the MCP test");
    for (const id of ["useMcpConnectionSection", "useMcpPromptSection"]) {
      assert.ok(tab.includes(`id="${id}" class="hidden`), `${id} is hidden until its sample has arrived`);
    }
    // Everything is the server's: the ids of the two samples, their title, description and text, and nothing else.
    assert.ok(setup.includes('{ id: "mcp-connection"') && setup.includes('{ id: "mcp-setup-prompt"'), "the two samples of the snippets answer");
    assert.ok(setup.includes("elements[place.title].textContent = sample.title"), "the heading is the sample's title");
    assert.ok(setup.includes("elements[place.block].textContent = sample.code"), "the text is set as text, never as HTML");
    assert.ok(useInApp.includes("renderMcpSetup(canManageKeys())"), "shown with the fresh snippets, only to those who manage keys");
    assert.doesNotMatch(setup, /claude|cursor|\bvs ?code\b|Bearer|rsk_|\/v1\/rag\/mcp|Streamable HTTP/i, "no assistant, no key and no address of its own");
  });

  it("shows how each key is used over MCP on its card, every number the audit-log answer gives", async () => {
    const [html, api, view] = await Promise.all([
      readAdminFile("index.html"),
      readAdminFile("js/api.js"),
      readAdminFile("js/views/useInApp.js"),
    ]);
    const tab = html.slice(html.indexOf('id="tab-use"'), html.indexOf('id="tab-chatbot"'));
    assert.ok(tab.includes('id="useMcpUsageNote" class="hidden'), "the window note is hidden until there is something to say");
    // The address is built in api.js from the panel's API base and carries the collection, like the keys' address.
    assert.ok(api.includes("return `${API.admin}/audit-log/mcp-usage?collectionId=${encodeURIComponent(collectionId)}`;"));
    assert.ok(view.includes("await apiRequest(adminAuditMcpUsageUrl(collectionId))"), "the counts are read, never counted here");
    // Every number on the card is the answer's: the calls, the three outcomes, and when it was last used.
    assert.ok(view.includes("${usage.calls} MCP call${usage.calls === 1 ? \"\" : \"s\"}"));
    assert.ok(view.includes('createBadge(`${usage.succeeded} worked`, getStatusColor("succeeded"))'));
    assert.ok(view.includes('createBadge(`${usage.failed} failed`, getStatusColor("failed"))'));
    // A refusal is not the colour of a failure: amber, the panel's "not an error, but look" tone.
    assert.ok(view.includes('createBadge(`${usage.refused} refused`, getStatusColor("warn"))'));
    assert.ok(view.includes("last ${formatDateTime(usage.lastUsedAt)}"));
    // A key the answer does not list has no MCP use, and the note says what the counts cover (the setting's window).
    assert.ok(view.includes('createEl("span", "italic", "No MCP call yet")'));
    assert.ok(view.includes("entries older than ${mcpUsageRetention} day${mcpUsageRetention === 1 ? \"\" : \"s\"} are deleted daily."));
    assert.ok(view.includes("this server keeps them for ever"), "logRetentionDays null: kept for ever, said as much");
    // A failed read says so instead of showing "no MCP call" for every key.
    assert.ok(view.includes("if (state.useInApp.mcpUsageError) return null;"));
    assert.ok(view.includes('showErrorToast(error, "Could not load the MCP use")'));
    // Only those who manage keys see it, with the keys it counts.
    assert.ok(view.includes("if (manage) await loadMcpUsage();"));
    assert.ok(!view.includes(".innerHTML"));
  });

  it("is an admin-only section of the Use in your app tab that calls the public MCP endpoint with the chosen key", async () => {
    const [html, view, useInApp] = await Promise.all([
      readAdminFile("index.html"),
      readAdminFile("js/views/mcpTest.js"),
      readAdminFile("js/views/useInApp.js"),
    ]);
    const tab = html.slice(html.indexOf('id="tab-use"'), html.indexOf('id="tab-chatbot"'));
    for (const id of ["useMcpSection", "useMcpKey", "useMcpTool", "useMcpQuestion", "useMcpK", "useMcpPassageId", "btnUseMcpConnect", "btnUseMcpCall", "useMcpLog"]) {
      assert.ok(tab.includes(`id="${id}"`), `${id} is in the Use in your app tab`);
    }
    assert.ok(view.includes("elements.useMcpPassageId.value"), "the form's passage id reaches the call, so the read-around tool can be tested");
    assert.ok(tab.includes('id="useMcpSection" class="hidden'), "hidden until the keys are known to be manageable");
    assert.ok(useInApp.includes("renderMcpTest(manage)"), "shown only to those who manage access keys");
    assert.ok(view.includes("const mcpUrl = () => `${API.rag}/mcp`;"), "the address comes from the panel's API base, not a copy of the path");
    assert.ok(view.includes("await fetch(mcpUrl(), {"), "and is read when a call is made");
    // state.js imports the views that import this one, so a module-level value read from it is still undefined here.
    assert.ok(!/^const \w+ = [^(\n]*\bAPI\./m.test(view), "no module-level value is read from state.js");
    assert.ok(view.includes("Authorization: `Bearer ${key.key}`"), "signs in with the access key");
    assert.ok(view.includes('credentials: "omit"'), "never with the admin's session");
    assert.ok(view.includes('rpc("initialize"') && view.includes('rpc("tools/list"') && view.includes('rpc("tools/call"'));
    assert.ok(view.includes("mcp.tools = Array.isArray(listed?.tools)"), "the tool list is what the server answers, so a new tool needs no panel change");
    assert.ok(view.includes("elements.useMcpLog.textContent +="), "shows the JSON as text, never as HTML");
    assert.ok(!view.includes(".innerHTML"));
  });
});
