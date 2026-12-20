import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import { AUDIT_CHANNELS, auditChannelCondition, auditChannelOf } from "../src/observability/auditChannels.js";
import { auditUrl, auditValue } from "../src/observability/auditChanges.js";
import { auditSafeText, createAuditThrottle, takeLayered } from "../src/observability/auditThrottle.js";
import { parseTrustProxy } from "../src/config.js";
import { createRequestContext, type RequestContext } from "../src/http/requestContext.js";
import { collectionFieldChanges } from "../src/http/adminRouter.js";
import type { RagCollection } from "../src/collections/types.js";
import express from "express";
import { createOperationalHttpLogger, requestSourceFields, type OperationalLogEvent } from "../src/observability/logger.js";

const tenantA = { tenantId: "tenant-a", userId: "admin", requestId: "r" };
const tenantB = { tenantId: "tenant-b", userId: "admin", requestId: "r" };

describe("RAG_TRUST_PROXY", () => {
  it("is off when empty or 0, takes a number of proxies or a list of names, addresses and ranges", () => {
    assert.equal(parseTrustProxy(undefined), false);
    assert.equal(parseTrustProxy("0"), false);
    assert.equal(parseTrustProxy("2"), 2);
    assert.equal(parseTrustProxy("loopback"), "loopback");
    assert.equal(parseTrustProxy("loopback, 10.0.0.0/8 ,fd00::/8,192.168.1.5"), "loopback,10.0.0.0/8,fd00::/8,192.168.1.5");
  });

  it("refuses true, nonsense and bad ranges", () => {
    for (const value of ["true", "yes", "11", "10.0.0.0/33", "10.0.0/8", "fd00::/129", "1.2.3.4/8/9", "-1", ",", " , ", "0.0.0.0/0", "::/0"]) {
      assert.throws(() => parseTrustProxy(value), (error: Error) =>
        /RAG_TRUST_PROXY/.test(error.message) && !/RAG_SOURCE_FOLDERS_HOST_DIR/.test(error.message), value);
    }
  });

  it("points a folder path to the source folders setting", () => {
    for (const value of ["C:\\Users\\me\\Desktop", "C:/Users/me/Documents", "/home/me/docs", "./source-folders", "~/docs"]) {
      assert.throws(() => parseTrustProxy(value), /This looks like a folder: .*RAG_SOURCE_FOLDERS_HOST_DIR/, value);
    }
  });
});

describe("who sent a request, in the audit log", () => {
  const client = { ip: "203.0.113.7", origin: "https://shop.example.com", userAgent: "ShopBot/1.0" };
  const keyContext: RequestContext = {
    ...tenantA,
    userId: "access-key",
    accessKey: { id: "ak_1", name: "Shop", collectionId: "c1", maxRequestsPerMinute: 60 },
    client,
  };

  it("public requests: the key and website, the end user's address and agent only when the setting is on", () => {
    assert.deepEqual(requestSourceFields(keyContext, "/v1/rag/collections/c1/query"), {
      userId: undefined,
      accessKeyId: "ak_1",
      clientIp: undefined,
      details: { accessKeyName: "Shop", origin: "https://shop.example.com" },
    });
    assert.deepEqual(requestSourceFields(keyContext, "/v1/rag/collections/c1/query", { recordPublicClientDetails: () => true }), {
      userId: undefined,
      accessKeyId: "ak_1",
      clientIp: "203.0.113.7",
      details: { accessKeyName: "Shop", origin: "https://shop.example.com", userAgent: "ShopBot/1.0" },
    });
  });

  it("public requests without a key: a header-claimed user is marked, a signed-in one is not", () => {
    const header: RequestContext = { ...tenantA, userId: "someone", userClaimed: true };
    const anonymous: RequestContext = { ...tenantA, userId: "local-dev" };
    assert.equal(requestSourceFields(anonymous, "/v1/rag/collections/c1/query").details.userFromHeader, undefined, "the default name is no claim");
    assert.equal(requestSourceFields(header, "/v1/rag/collections/c1/query").details.userFromHeader, true);
    const session: RequestContext = { ...tenantA, userId: "admin", signedIn: true };
    assert.equal(requestSourceFields(session, "/v1/rag/collections/c1/query").details.userFromHeader, undefined);
  });

  it("admin requests: the user and the address, never the agent", () => {
    const admin: RequestContext = { ...tenantA, client };
    assert.deepEqual(requestSourceFields(admin, "/v1/admin/settings"), {
      userId: "admin",
      accessKeyId: undefined,
      clientIp: "203.0.113.7",
      details: { origin: "https://shop.example.com" },
    });
  });
});

describe("audit log filters", () => {
  it("filters by access key and status, scoped by tenant", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const rows = [
      { tenantId: "tenant-a", operation: "query", status: "succeeded" as const, accessKeyId: "ak_1", clientIp: "203.0.113.7" },
      { tenantId: "tenant-a", operation: "query", status: "failed" as const, accessKeyId: "ak_1" },
      { tenantId: "tenant-a", operation: "query", status: "succeeded" as const, accessKeyId: "ak_2" },
      { tenantId: "tenant-a", operation: "settings_update", status: "succeeded" as const },
      { tenantId: "tenant-b", operation: "query", status: "succeeded" as const, accessKeyId: "ak_1" },
    ];
    for (const row of rows) await registry.appendOperationalLog!(row);

    const byKey = await registry.listAuditLog!(tenantA, { accessKeyId: ["ak_1"] });
    assert.equal(byKey.auditLog.length, 2, "another tenant's row with the same key id is not listed");
    assert.deepEqual(byKey.auditLog.map((row) => row.status).sort(), ["failed", "succeeded"]);
    assert.equal(byKey.auditLog.find((row) => row.status === "succeeded")?.clientIp, "203.0.113.7");

    const failed = await registry.listAuditLog!(tenantA, { status: ["failed"] });
    assert.deepEqual(failed.auditLog.map((row) => row.accessKeyId), ["ak_1"]);

    const both = await registry.listAuditLog!(tenantA, { accessKeyId: ["ak_1", "ak_2"], status: ["succeeded"] });
    assert.equal(both.auditLog.length, 2);
    assert.equal((await registry.listAuditLog!(tenantB, { accessKeyId: ["ak_2"] })).auditLog.length, 0);
    registry.close?.();
  });

  it("filters questions by answered, leaving out rows that are not queries", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    await registry.appendOperationalLog!({ tenantId: "tenant-a", operation: "query", status: "succeeded", details: { answered: true } });
    await registry.appendOperationalLog!({ tenantId: "tenant-a", operation: "query", status: "succeeded", details: { answered: false } });
    await registry.appendOperationalLog!({ tenantId: "tenant-a", operation: "settings_update", status: "succeeded" });
    await registry.appendOperationalLog!({ tenantId: "tenant-b", operation: "query", status: "succeeded", details: { answered: false } });
    const unanswered = await registry.listAuditLog!(tenantA, { answered: false });
    assert.deepEqual(unanswered.auditLog.map((row) => row.details?.answered), [false]);
    assert.equal((await registry.listAuditLog!(tenantA, { answered: true })).auditLog.length, 1);
    assert.equal((await registry.listAuditLog!(tenantA, {})).auditLog.length, 3);
    assert.equal((await registry.listAuditLog!(tenantB, { answered: false })).auditLog.length, 1, "each tenant sees its own");
    assert.equal((await registry.listAuditLog!(tenantB, { answered: true })).auditLog.length, 0);
    registry.close?.();
  });

  /**
   * The rows of one tenant as the writers of the server store them: the MCP server's own rows (a tool call, and the
   * request its key's limit turned away, which has no transport because no call was made), a search from a website
   * (a browser sends its origin), a search from an app (no origin) and an admin call of the panel.
   */
  const CHANNEL_ROWS = [
    { operation: "retrieve", status: "succeeded" as const, accessKeyId: "ak_1", details: { method: "POST", path: "/v1/rag/mcp", statusCode: 200, transport: "mcp", tool: "ragstation_search" } },
    { operation: "read", status: "rejected" as const, accessKeyId: "ak_1", details: { method: "POST", path: "/v1/rag/mcp", statusCode: 429 } },
    { operation: "retrieve", status: "succeeded" as const, accessKeyId: "ak_1", details: { method: "POST", path: "/v1/rag/collections/c1/retrieve", statusCode: 200, origin: "https://shop.example.com" } },
    { operation: "retrieve", status: "succeeded" as const, accessKeyId: "ak_2", details: { method: "POST", path: "/v1/rag/collections/c1/retrieve", statusCode: 200 } },
    { operation: "settings_update", status: "succeeded" as const, details: { method: "PUT", path: "/v1/admin/settings", statusCode: 200 } },
  ];

  async function channelRegistry() {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    for (const row of CHANNEL_ROWS) await registry.appendOperationalLog!({ tenantId: "tenant-a", ...row });
    await registry.appendOperationalLog!({ tenantId: "tenant-b", operation: "retrieve", status: "succeeded", details: { path: "/v1/rag/mcp", transport: "mcp" } });
    return registry;
  }

  const operationsOf = async (registry: ReturnType<typeof createSqliteCollectionRegistry>, channel?: string[]) =>
    (await registry.listAuditLog!(tenantA, channel ? { channel } : {})).auditLog.map((row) => `${row.operation}/${row.accessKeyId ?? "none"}`);

  it("filters by the channel a public request came from: over MCP, from a website, from an app", async () => {
    const registry = await channelRegistry();
    // Over MCP: the tool call and the request the key's limit turned away (no transport, the path says it), newest
    // first as the log answers them.
    assert.deepEqual(await operationsOf(registry, ["mcp"]), ["read/ak_1", "retrieve/ak_1"]);
    // From a website: another public request that carried an origin.
    assert.deepEqual(await operationsOf(registry, ["website"]), ["retrieve/ak_1"]);
    // From an app: a public request with no origin.
    assert.deepEqual(await operationsOf(registry, ["app"]), ["retrieve/ak_2"]);
    // All three leave the panel's own call out; no filter lists every row of the tenant.
    assert.deepEqual(await operationsOf(registry, ["mcp", "website", "app"]), ["retrieve/ak_2", "retrieve/ak_1", "read/ak_1", "retrieve/ak_1"]);
    assert.equal((await operationsOf(registry)).length, 5);
    // Each tenant sees its own: tenant-b's MCP row is in none of tenant-a's answers.
    assert.equal((await registry.listAuditLog!(tenantB, { channel: ["mcp"] })).auditLog.length, 1);
    registry.close?.();
  });

  it("keeps the channel filter working with the operation, key, status and paging filters", async () => {
    const registry = await channelRegistry();
    const rows = async (filters: Parameters<NonNullable<ReturnType<typeof createSqliteCollectionRegistry>["listAuditLog"]>>[1]) =>
      (await registry.listAuditLog!(tenantA, filters)).auditLog.map((row) => `${row.operation}/${row.status}`);

    // The operation filter of the two listing rows: an MCP row is a retrieve or a read, and the channel narrows it.
    assert.deepEqual(await rows({ channel: ["mcp"], operation: ["read"] }), ["read/rejected"]);
    assert.deepEqual(await rows({ channel: ["mcp", "website"], operation: ["retrieve"] }), ["retrieve/succeeded", "retrieve/succeeded"]);
    // With the key and the status filters, and with paging over the rows a channel leaves.
    assert.deepEqual(await rows({ channel: ["mcp"], accessKeyId: ["ak_1"], status: ["succeeded"] }), ["retrieve/succeeded"]);
    assert.deepEqual(await rows({ channel: ["website"], accessKeyId: ["ak_2"] }), [], "the website's key is ak_1");
    const page = await registry.listAuditLog!(tenantA, { channel: ["mcp", "website"], limit: 2 });
    assert.equal(page.auditLog.length, 2);
    assert.ok(page.nextCursor, "there is a third row of those two channels");
    const rest = await registry.listAuditLog!(tenantA, { channel: ["mcp", "website"], limit: 2, cursor: page.nextCursor });
    assert.deepEqual(rest.auditLog.map((row) => row.operation), ["retrieve"], "the third row is the website's search");
    assert.equal(rest.nextCursor, null);
    registry.close?.();
  });
});

describe("the channel rule, on the inputs the SQL and the row's field could disagree on", () => {
  /**
   * The rule (`auditChannelOf`, what every row's `channel` field reads) and the SQL the filter runs
   * (`auditChannelCondition`) must name the same channel for every stored row. These are the inputs where the
   * first spelling of the SQL said something else: an empty origin and an origin that is not a text (the SQL
   * called both `website`), and a path whose case differs (SQLite's LIKE folds ASCII case). The inputs the two
   * always agreed on are pinned too: the rate limiter's row (the public path, no transport), a missing path, an
   * admin path, a JSON-null origin.
   */
  const EDGE_ROWS: Array<{ details: Record<string, unknown>; channel: string | null }> = [
    { details: { method: "POST", path: "/v1/rag/mcp", statusCode: 200, transport: "mcp", tool: "ragstation_search" }, channel: "mcp" },
    { details: { method: "POST", path: "/v1/rag/mcp", statusCode: 429 }, channel: "mcp" },
    { details: { method: "POST", path: "/v1/rag/collections/c1/retrieve", statusCode: 200, origin: "https://shop.example.com" }, channel: "website" },
    { details: { method: "POST", path: "/v1/rag/collections/c1/retrieve", statusCode: 200 }, channel: "app" },
    { details: { method: "POST", path: "/v1/rag/collections/c1/retrieve", statusCode: 200, origin: "" }, channel: "app" },
    { details: { method: "POST", path: "/v1/rag/collections/c1/retrieve", statusCode: 200, origin: null }, channel: "app" },
    { details: { method: "POST", path: "/v1/rag/collections/c1/retrieve", statusCode: 200, origin: 443 }, channel: "app" },
    { details: { method: "POST", path: "/v1/rag/collections/c1/retrieve", statusCode: 200, origin: { page: "/" } }, channel: "app" },
    { details: { method: "POST", path: "/V1/RAG/collections/c1/retrieve", statusCode: 200, origin: "https://shop.example.com" }, channel: null },
    { details: { method: "POST", path: "/V1/RAG/MCP", statusCode: 200 }, channel: null },
    { details: { method: "PUT", path: "/v1/admin/settings", statusCode: 200, origin: "http://localhost:3010" }, channel: null },
    { details: { method: "POST", statusCode: 200 }, channel: null },
  ];

  const keyOf = (row: { operation: string; details?: Record<string, unknown> }) => `${row.operation} ${JSON.stringify(row.details)}`;

  it("names the channel of each row directly, the rule the row's field reads", () => {
    for (const row of EDGE_ROWS) assert.equal(auditChannelOf(row.details), row.channel, JSON.stringify(row.details));
    assert.equal(auditChannelOf(undefined), null);
  });

  it("the filter keeps exactly the rows the rule names, and every kept row answers that channel", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    for (const row of EDGE_ROWS) {
      await registry.appendOperationalLog!({ tenantId: "tenant-a", operation: "retrieve", status: "succeeded", details: row.details });
    }
    const kept = async (channels: string[]) =>
      (await registry.listAuditLog!(tenantA, channels.length > 0 ? { channel: channels } : {})).auditLog;

    // No filter: every row, each answering the channel the rule names it.
    const all = await kept([]);
    assert.equal(all.length, EDGE_ROWS.length);
    for (const row of all) {
      const expected = EDGE_ROWS.find((edge) => JSON.stringify(edge.details) === JSON.stringify(row.details))!.channel;
      assert.equal(row.channel ?? null, expected, JSON.stringify(row.details));
    }

    // Each channel, on its own: the filter keeps exactly the rows the rule names, and every row it keeps answers
    // that channel — the filter and the field checked against each other on the same rows.
    for (const channel of AUDIT_CHANNELS) {
      const expected = EDGE_ROWS.filter((edge) => edge.channel === channel).map((edge) => keyOf({ operation: "retrieve", details: edge.details })).sort();
      const rows = await kept([channel]);
      assert.deepEqual(rows.map(keyOf).sort(), expected, `channel=${channel}`);
      for (const row of rows) assert.equal(row.channel, channel, JSON.stringify(row.details));
    }

    // The three together are every public row, and a row the rule gives no channel is in none of them.
    assert.equal((await kept([...AUDIT_CHANNELS])).length, EDGE_ROWS.filter((edge) => edge.channel !== null).length);

    // An unknown channel is an error in the SQL builder, never a condition that keeps the rows it should not.
    assert.throws(() => auditChannelCondition("nope"), /Unknown audit log channel/);
    registry.close?.();
  });
});

describe("a question the documents could not answer", () => {
  async function rowFor(handler: express.RequestHandler): Promise<OperationalLogEvent> {
    const events: OperationalLogEvent[] = [];
    const app = express();
    app.use(createOperationalHttpLogger((event) => { events.push(event); }));
    app.post("/v1/rag/collections/:id/query", handler);
    const server = app.listen(0);
    try {
      const port = (server.address() as { port: number }).port;
      await fetch(`http://127.0.0.1:${port}/v1/rag/collections/docs/query`, { method: "POST" });
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      server.close();
    }
    assert.equal(events.length, 1);
    return events[0]!;
  }

  it("is a succeeded row with answered: false and the reason in details, not an error", async () => {
    const row = await rowFor((_req, res) => {
      res.locals.auditDetails = { answered: false };
      res.locals.errorCode = "ANSWER_NOT_IN_RETRIEVED_CONTEXT";
      res.locals.errorMessage = "Retrieved chunks were found, but they did not contain grounded evidence.";
      res.status(422).json({});
    });
    assert.equal(row.status, "succeeded");
    assert.equal(row.errorCode, undefined);
    assert.equal(row.details?.answered, false);
    assert.equal(row.details?.noAnswerReason, "ANSWER_NOT_IN_RETRIEVED_CONTEXT");
    assert.equal(row.details?.statusCode, 422, "the client still got 422");
  });

  it("the same over a stream: the error event's 422 counts, the row is still succeeded", async () => {
    const row = await rowFor((_req, res) => {
      res.locals.auditDetails = { answered: false };
      res.locals.errorCode = "NO_RELEVANT_CONTEXT";
      res.locals.streamStatusCode = 422;
      res.status(200).type("text/event-stream").end("event: error\ndata: {}\n\n");
    });
    assert.equal(row.status, "succeeded");
    assert.equal(row.errorCode, undefined);
    assert.equal(row.details?.noAnswerReason, "NO_RELEVANT_CONTEXT");
    assert.equal(row.details?.statusCode, 422);
  });

  it("a real failure stays failed", async () => {
    const row = await rowFor((_req, res) => {
      res.locals.errorCode = "CHAT_PROVIDER_ERROR";
      res.status(502).json({});
    });
    assert.equal(row.status, "failed");
    assert.equal(row.errorCode, "CHAT_PROVIDER_ERROR");
  });
});

describe("audit throttle", () => {
  it("lets one row per key a window through and counts the rest into the next row", () => {
    let nowMs = 0;
    const throttle = createAuditThrottle({ windowMs: 1000, maxKeys: 2, now: () => nowMs });
    assert.deepEqual(throttle.take("a"), { emit: true, suppressed: 0 });
    for (let i = 0; i < 5; i++) assert.equal(throttle.take("a").emit, false);
    assert.deepEqual(throttle.take("b"), { emit: true, suppressed: 0 }, "keys are separate");
    nowMs = 1000;
    assert.deepEqual(throttle.take("a"), { emit: true, suppressed: 5 });
    assert.equal(throttle.take("a").emit, false);
    throttle.take("c");
    throttle.take("d");
    assert.deepEqual(throttle.take("a"), { emit: true, suppressed: 0 }, "bounded: the oldest keys are dropped");
  });
});

describe("layered audit throttle", () => {
  it("a row passes only when every level allows it, and refused rows do not use up broader levels", () => {
    let nowMs = 0;
    const throttle = createAuditThrottle({ windowMs: 1000, now: () => nowMs });
    const levels = (caller: string) => [[`c:${caller}`, 1], ["addr:1.2.3.4", 3], ["*", 100]] as const;
    assert.equal(takeLayered(throttle, levels("a")).emit, true);
    assert.equal(takeLayered(throttle, levels("a")).emit, false, "the same caller again");
    assert.equal(takeLayered(throttle, levels("b")).emit, true);
    assert.equal(takeLayered(throttle, levels("c")).emit, true);
    assert.equal(takeLayered(throttle, levels("d")).emit, false, "the address limit, though d is new");
    nowMs = 1000;
    assert.deepEqual(takeLayered(throttle, levels("a")), { emit: true, suppressed: 2 }, "a's own and the address's left-out rows");
  });

  it("keeps text printable and bounded", () => {
    assert.equal(auditSafeText("a\nb\u0000c\u007f", 100), "a?b?c?");
    assert.equal(auditSafeText("abcdef", 3), "abc");
  });
});

describe("old and new values in audit rows", () => {
  it("keeps plain values, cuts text, and writes only \"changed\" for lists and objects", () => {
    assert.equal(auditValue("x".repeat(300)), "x".repeat(200));
    assert.deepEqual([auditValue(3), auditValue(false), auditValue(undefined), auditValue(null)], [3, false, null, null]);
    assert.equal(auditValue(["https://a.example"]), "changed");
    assert.equal(auditValue({ apiKey: "secret" }), "changed");
  });

  it("writes OCR languages as one bounded scalar value, not as a list", () => {
    const before = { ocr: false, ocrLanguages: ["eng"] } as RagCollection;
    const after = { ocr: true, ocrLanguages: ["eng", "tur"] } as RagCollection;
    assert.deepEqual(collectionFieldChanges(before, after), {
      ocr: { from: false, to: true },
      ocrLanguages: { from: "eng", to: "eng, tur" },
    });
  });

  it("keeps a service address without credentials, query or fragment", () => {
    assert.equal(auditUrl("https://user:pw@llm.example.com/v1?key=SECRET#x"), "https://llm.example.com/v1");
    assert.equal(auditUrl(null), null);
  });
});

describe("caller-supplied ids", () => {
  it("x-user-id and x-tenant-id are bounded and printable; a sent x-user-id is a claim", () => {
    const req = { headers: { "x-user-id": "u".repeat(5000), "x-tenant-id": "t".repeat(500) }, ip: "127.0.0.1" } as any;
    const context = createRequestContext(req);
    assert.equal(context.userId.length, 128);
    assert.equal(context.tenantId.length, 128);
    assert.equal(context.userClaimed, true);
    assert.equal(createRequestContext({ headers: {}, ip: "127.0.0.1" } as any).userClaimed, false);
  });
});
