import { MCP_ENDPOINT_PATH } from "../mcp/toolNames.js";

/**
 * Where a public request came from: the Audit log's channel filter and the badge its table shows next to the key.
 * Nothing new is stored to answer it — the rows already carry what says it: the `details.path` every row records,
 * `details.transport` and `details.tool` on the rows the MCP server wrote for a tool call, and `details.origin` on
 * the requests a browser sent.
 *
 * - `mcp`: the request went to the MCP server (`POST /v1/rag/mcp`), however it ended. The path is what says it and
 *   not `details.transport`, because the row of a request the rate limiter turned away has no transport (no tool was
 *   called) — it is a request of an assistant all the same. The rows of 0.14.0 and 0.15.0 carry both.
 * - `website`: another public request that carried an `Origin`: a page of a website, in a browser.
 * - `app`: another public request with no `Origin`: a backend, a script, curl, an assistant that is not a page.
 *
 * A row that is not a public request (the panel's own calls, the index jobs, the sign-ins) has no channel and
 * matches none of the three. The rule has this one home; `SqliteRegistry.listAuditLog` says it in SQL for the
 * filter, over the same `details_json`, and the tests pin the two to each other row by row.
 */
export const AUDIT_CHANNELS = ["mcp", "website", "app"] as const;

export type AuditChannel = (typeof AUDIT_CHANNELS)[number];

/** Every public request is under this prefix; the MCP server's own address is inside it and is not a website or an app. */
const PUBLIC_PATH_PREFIX = "/v1/rag/";

/**
 * The channel one stored row's details say it came from, or null when the row is not a public request. This is the
 * rule; `auditChannelCondition` below says the same in SQL so the filter can run over the rows without reading them,
 * and the tests check the two agree row by row.
 */
export function auditChannelOf(details: Record<string, unknown> | undefined | null): AuditChannel | null {
  const path = typeof details?.path === "string" ? details.path : "";
  if (!path.startsWith(PUBLIC_PATH_PREFIX)) return null;
  if (path === MCP_ENDPOINT_PATH) return "mcp";
  return typeof details?.origin === "string" && details.origin !== "" ? "website" : "app";
}

/** The SQL expression that reads a row's path and origin out of its stored details (`details_json`). */
const PATH = "json_extract(details_json, '$.path')";
const ORIGIN = "json_extract(details_json, '$.origin')";
const ORIGIN_TYPE = "json_type(details_json, '$.origin')";

/**
 * The SQL that keeps the rows of one channel, for the audit log query's `channel` filter. A channel is one of
 * AUDIT_CHANNELS and never a caller's text in the query it builds: an unknown one is an error, not a condition.
 *
 * The two spellings of the rule must name the same channel for every stored row, so the SQL says what the rule
 * says for every input, not only the ones the writers produce today:
 *
 * - the public prefix is `GLOB`, which is case-sensitive, because the rule's `startsWith` is; SQLite's `LIKE`
 *   folds ASCII case, so `LIKE` would put `/V1/RAG/…` in a channel the rule gives none to;
 * - a row is a website only when its `origin` is a non-empty text, as in the rule: an empty origin, a JSON null
 *   and a value that is not a string (a number, an object) all make the row an app, where `origin IS NOT NULL`
 *   said website for the empty one and the non-text one;
 * - the app case negates that condition through `COALESCE`: `json_type` is NULL when the field is missing or a
 *   JSON null, and `NOT NULL` is NULL, which would drop those rows from the app filter as well.
 */
export function auditChannelCondition(channel: string): string {
  const publicRow = `(${PATH} GLOB '${PUBLIC_PATH_PREFIX}*' AND ${PATH} <> '${MCP_ENDPOINT_PATH}')`;
  const websiteOrigin = `(${ORIGIN_TYPE} = 'text' AND ${ORIGIN} <> '')`;
  switch (channel) {
    case "mcp": return `(${PATH} = '${MCP_ENDPOINT_PATH}')`;
    case "website": return `(${publicRow} AND ${websiteOrigin})`;
    case "app": return `(${publicRow} AND NOT COALESCE(${websiteOrigin}, 0))`;
    default: throw new Error(`Unknown audit log channel: ${channel}. Use ${AUDIT_CHANNELS.join(", ")}.`);
  }
}