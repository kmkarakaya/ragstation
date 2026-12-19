/**
 * The MCP server's tool names, in one file of their own: the server registers its tools with them
 * (src/mcp/server.ts) and the generated code samples name them (src/snippets/collectionSnippets.ts), so a client
 * and the text that sets it up cannot drift apart. No MCP SDK here, so importing the names costs nothing.
 */

/** Product-prefixed, so they do not collide with other servers' tools in clients that do not prefix them. */
export const MCP_TOOL_NAMES = {
  list: "ragstation_list_collections",
  documents: "ragstation_list_documents",
  search: "ragstation_search",
  readAround: "ragstation_read_around",
} as const;