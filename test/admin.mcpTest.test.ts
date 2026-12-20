import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * The AI assistants tab of the admin panel: the MCP setup, the MCP test and the MCP use per key. Its protocol
 * helpers (admin/js/mcpProtocol.js) are a plain ES module with no imports and no DOM, loaded here as in the
 * browser; the tab is checked statically.
 */

type McpTool = { name: string; inputSchema?: { properties?: Record<string, unknown> } };

type Passage = { passageId?: string; file?: string; location?: string; content?: string };

type McpProtocol = {
  parseMcpResponse(text: string): unknown;
  mcpToolArguments(tool: McpTool | undefined, form?: { question?: string; k?: string; passageId?: string }): Record<string, unknown>;
  readablePassages(passages: unknown): Passage[];
  passageChoiceLabel(passage: Passage): string;
  isPassageOfLastSearch(passages: unknown, value: unknown): boolean;
};

let protocol: McpProtocol;

const searchTool: McpTool = { name: "ragstation_search", inputSchema: { properties: { question: {}, k: {} } } };
const listTool: McpTool = { name: "ragstation_list_collections", inputSchema: { properties: {} } };
const documentsTool: McpTool = { name: "ragstation_list_documents", inputSchema: { properties: {} } };
const readAroundTool: McpTool = { name: "ragstation_read_around", inputSchema: { properties: { passageId: {}, before: {}, after: {} } } };

function readAdminFile(file: string): Promise<string> {
  return readFile(path.resolve(process.cwd(), "admin", file), "utf8");
}

/** The markup of one collection tab, from its panel up to the next one. */
function tabOf(html: string, id: string, until: string): string {
  const from = html.indexOf(`id="tab-${id}"`);
  const to = html.indexOf(`id="tab-${until}"`, from + 1);
  assert.ok(from >= 0 && to > from, `the ${id} tab is in the page, before the ${until} tab`);
  return html.slice(from, to);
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

  it("gives the MCP content a tab of its own, after Use in your app, and shows nothing MCP in that tab", async () => {
    const html = await readAdminFile("index.html");
    const tabs = [...html.matchAll(/data-tab="([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(tabs, ["ready", "files", "playground", "use", "assistants", "chatbot", "editor"],
      "the AI assistants tab sits between Use in your app and Chatbot");
    assert.ok(html.includes('id="tab-assistants" role="tabpanel"'));
    // Every MCP item is in the new tab and in no other place of the page: once, not twice.
    const use = tabOf(html, "use", "assistants");
    assert.ok(!/id="[^"]*mcp/i.test(use), "the Use in your app tab holds no MCP element of its own");
    const assistants = tabOf(html, "assistants", "chatbot");
    for (const id of ["useMcpUsageSection", "useMcpUsageList", "useMcpUsageNote", "useMcpConnectionSection", "useMcpPromptSection", "useMcpSection"]) {
      assert.equal(assistants.split(`id="${id}"`).length - 1, 1, `${id} appears once in the AI assistants tab`);
    }
    // The tab has its own route and its own help topic, like its siblings.
    const [router, help] = await Promise.all([readAdminFile("js/router.js"), readAdminFile("js/helpTopics.js")]);
    assert.ok(router.includes('assistants: "ai-assistants"'), "the tab has its own route");
    assert.ok(help.includes('assistants: { label: "AI assistants"'), "and its own help topic");
  });

  it("says in the tab that an access key is needed when there is none, and where one is created", async () => {
    const [html, useInApp] = await Promise.all([readAdminFile("index.html"), readAdminFile("js/views/useInApp.js")]);
    const tab = tabOf(html, "assistants", "chatbot");
    // The note is in the tab, before the setup it stands in for, and it is hidden until there is no key to use.
    assert.ok(tab.includes('id="useMcpNoKeyNote" class="hidden'), "the note is hidden while the tab has a key");
    assert.ok(tab.includes('id="useMcpNoKeyText"'), "the wording is written from the state, not fixed in the page");
    const at = (needle: string) => tab.indexOf(needle);
    assert.ok(at('id="useMcpKeySection"') < at('id="useMcpNoKeyNote"') && at('id="useMcpNoKeyNote"') < at('id="useMcpConnectionSection"'),
      "the note stands where the picker and the setup are");
    assert.match(tab, /id="linkUseMcpCreateKey"[^>]*>Create an access key in the Use in your app tab<\/a>/, "the link names the tab a key is created in");
    // The two sentences: for one who may create a key, and for one who may not (they cannot, so no link is offered).
    assert.ok(useInApp.includes("This collection has no access key, and an AI assistant cannot connect without one."));
    assert.ok(useInApp.includes("Only an admin can see or create one, so ask an admin for a key for this collection."));
    assert.ok(useInApp.includes('elements.linkUseMcpCreateKey?.classList.toggle("hidden", !manage)'), "no link for the one who cannot create one");
    // And no placeholder text is fetched to show: the samples are not asked for without a key.
    assert.ok(useInApp.includes("if (!canManageKeys() || !mcpKeyId) {"), "the server's placeholder samples are never drawn");
    // The test's buttons look disabled while they are (the panel's disabled tone, as its other buttons).
    for (const id of ["btnUseMcpConnect", "btnUseMcpCall"]) {
      assert.match(tab, new RegExp(`id="${id}"[^>]*disabled:opacity-50 disabled:cursor-not-allowed`), `${id} looks disabled`);
    }
  });

  it("offers the passages of the last search to pick from, and says which value is not one of them", () => {
    const search = { structuredContent: { passages: [
      { passageId: "id-1", file: "handbook.pdf", location: "page 3", content: "Employees get 30 days of leave, and more\n   if they ask." },
      { passageId: "id-2", file: "policies/leave.md", location: "Planning" },
      { file: "notes.md", content: "A passage the index could not locate has no id." },
    ] } };

    // Only the passages that carry an id can be read around, in the search's own order.
    assert.deepEqual(protocol.readablePassages(search.structuredContent.passages).map((passage) => passage.passageId), ["id-1", "id-2"]);
    assert.deepEqual(protocol.readablePassages(undefined), [], "an answer that is not a search");
    assert.deepEqual(protocol.readablePassages("nonsense"), [], "nor a broken one");

    // Each option says where the passage is, so two of them can be told apart; the text is cut and one line.
    assert.equal(protocol.passageChoiceLabel(search.structuredContent.passages[0]), 'handbook.pdf, page 3 — "Employees get 30 days of leave, and more if they ask."');
    assert.equal(protocol.passageChoiceLabel(search.structuredContent.passages[1]), "policies/leave.md, Planning");
    assert.equal(protocol.passageChoiceLabel({ content: "x".repeat(200) }), 'a passage — "' + "x".repeat(60) + '…"');
    assert.equal(protocol.passageChoiceLabel({}), "a passage", "a passage with nothing to say still gets an option");

    // The field's value is checked against those ids, and nothing else is: a pasted id is not refused here.
    assert.equal(protocol.isPassageOfLastSearch(search.structuredContent.passages, " id-1 "), true);
    assert.equal(protocol.isPassageOfLastSearch(search.structuredContent.passages, "4"), false);
    assert.equal(protocol.isPassageOfLastSearch(search.structuredContent.passages, ""), false);
    assert.equal(protocol.isPassageOfLastSearch(undefined, "4"), false);
  });

  it("fills the passage field from the picker and warns on a value that is not one of the search's, without blocking the call", async () => {
    const [view, html] = await Promise.all([
      readAdminFile("js/views/mcpTest.js"),
      readAdminFile("index.html"),
    ]);
    // The picker is built from the answer of a tool call alone, so it cannot hold a passage the search did not return.
    assert.ok(view.includes("mcp.passages = readablePassages(result?.structuredContent?.passages)"));
    assert.ok(view.includes("if (!result?.isError) rememberPassages(result);"), "a failed call leaves the last search's passages alone");
    assert.ok(view.includes("elements.useMcpPassageChoice?.addEventListener(\"change\""), "choosing a passage writes it into the field");
    assert.ok(view.includes("elements.useMcpPassageId.value = elements.useMcpPassageChoice.value;"));
    assert.ok(view.includes("elements.useMcpPassageId?.addEventListener(\"input\", renderPassageNote)"), "and a pasted id is checked the same way");
    // The field is never taken away: a hand-typed id still reaches the call.
    assert.ok(view.includes("passageId: elements.useMcpPassageId.value"), "the call takes what is in the field");
    assert.ok(!view.includes("alert(") && !/useMcpCall\.disabled\s*=/.test(view), "nothing stops the call");
    // The warning names what the server does with such a value, in the panel's own words.
    assert.ok(view.includes("Not one of the passages of the last search"));
    assert.ok(view.includes("No search yet: run the search tool first"), "with no search yet the picker says what to do");
    assert.ok(html.includes('id="useMcpPassageChoice"') && html.includes('id="useMcpPassageNote"'), "both are in the AI assistants tab's MCP test");
    // The tool's own sentence for the value is shown, not hidden behind "see below".
    assert.ok(view.includes("The tool returned an error: ${toolErrorText(result)"), "the status carries the answer");
  });

  it("shows the server's MCP connection details and setup prompt above the MCP test, with no text of its own", async () => {
    const [html, setup, useInApp] = await Promise.all([
      readAdminFile("index.html"),
      readAdminFile("js/views/mcpSetup.js"),
      readAdminFile("js/views/useInApp.js"),
    ]);
    const tab = tabOf(html, "assistants", "chatbot");
    for (const id of ["useMcpConnectionSection", "useMcpConnectionTitle", "useMcpConnectionDescription", "useMcpConnectionBlock",
      "btnUseMcpConnectionCopy", "useMcpPromptSection", "useMcpPromptTitle", "useMcpPromptDescription", "useMcpPromptBlock", "btnUseMcpPromptCopy"]) {
      assert.ok(tab.includes(`id="${id}"`), `${id} is in the AI assistants tab`);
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

  it("shows how each key is used over MCP in the AI assistants tab, every number the audit-log answer gives", async () => {
    const [html, api, view] = await Promise.all([
      readAdminFile("index.html"),
      readAdminFile("js/api.js"),
      readAdminFile("js/views/useInApp.js"),
    ]);
    const tab = tabOf(html, "assistants", "chatbot");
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
    // A key the answer does not list has no counted call — not "no call", since the listing tools leave no row —
    // and the note says what the counts cover (the calls that leave a row, and the setting's window).
    assert.ok(view.includes('createEl("span", "italic", "No counted MCP call")'));
    assert.ok(view.includes("a search, a read-around, and a request the key's rate limit turned away. Listing the collections or the documents leaves none."));
    assert.ok(view.includes("Entries older than ${mcpUsageRetention} day${mcpUsageRetention === 1 ? \"\" : \"s\"} are deleted daily."));
    assert.ok(view.includes("This server keeps every row."), "logRetentionDays null: kept for ever, said as much");
    // A failed read says so on the screen instead of showing an empty list.
    assert.ok(view.includes("Could not load the MCP use of the keys"));
    assert.ok(view.includes('showErrorToast(error, "Could not load the MCP use")'));
    // Everyone signed in reads it (the route's capability is `read`, as the Audit log's), so it is not behind the keys.
    assert.ok(view.includes("await loadMcpUsage();"), "the counts are read for every role, not only for the key managers");
    assert.ok(!view.includes("if (manage) await loadMcpUsage();"));
    assert.ok(!view.includes(".innerHTML"));
  });

  it("is an admin-only section of the AI assistants tab that calls the public MCP endpoint with the chosen key", async () => {
    const [html, view, useInApp] = await Promise.all([
      readAdminFile("index.html"),
      readAdminFile("js/views/mcpTest.js"),
      readAdminFile("js/views/useInApp.js"),
    ]);
    const tab = tabOf(html, "assistants", "chatbot");
    for (const id of ["useMcpSection", "useMcpKey", "useMcpTool", "useMcpQuestion", "useMcpK", "useMcpPassageId", "btnUseMcpConnect", "btnUseMcpCall", "useMcpLog"]) {
      assert.ok(tab.includes(`id="${id}"`), `${id} is in the AI assistants tab`);
    }
    assert.ok(view.includes("elements.useMcpPassageId.value"), "the form's passage id reaches the call, so the read-around tool can be tested");
    assert.ok(tab.includes('id="useMcpSection" class="hidden'), "hidden until the keys are known to be manageable");
    assert.ok(useInApp.includes("renderMcpTest(canManageKeys())"), "shown only to those who manage access keys");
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
