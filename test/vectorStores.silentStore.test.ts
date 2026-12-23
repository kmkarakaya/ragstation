import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { createChromaVectorStoreAdapter } from "../src/vectorStores/chroma.js";
import { createPgvectorVectorStoreAdapter } from "../src/vectorStores/pgvector.js";
import { createOpenSearchVectorStoreAdapter } from "../src/vectorStores/opensearch.js";
import { createQdrantVectorStoreAdapter } from "../src/vectorStores/qdrant.js";
import { createWeaviateVectorStoreAdapter } from "../src/vectorStores/weaviate.js";
import type { VectorStoreAdapter } from "../src/vectorStores/types.js";

/**
 * A database that is *there* but does not answer: a port that takes every connection and never replies. A database
 * that is **not running** refuses the connection at once and every adapter turns that into
 * `VectorStoreUnreachableError` (pinned by test/vectorStoreErrors.test.ts and the conformance suite); this is the
 * other half — a stopped virtual machine, a firewall that drops packets, a container that hung.
 *
 * The contract in src/vectorStores/types.ts says an adapter "applies its database's own deadline when the caller
 * names none", and the callers that drop a retired index name none (the sweep in src/indexing/cleanup.ts). Without
 * such a deadline of their own, those calls wait for the operating system, which for a database that is down and
 * not refusing is minutes or never.
 */
async function silentPort(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    port,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.close(() => resolve());
    }),
  };
}

/** The five databases, each built against `port`, with a short deadline of its own. */
const STORES: Array<{ type: string; config(port: number): ResolvedConfig; build(config: ResolvedConfig): VectorStoreAdapter }> = [
  {
    type: "chroma",
    config: (port) => loadConfig({ RAG_CHROMA_URL: `http://127.0.0.1:${port}` }),
    build: createChromaVectorStoreAdapter,
  },
  {
    type: "pgvector",
    config: (port) => loadConfig({ RAG_VECTOR_STORE: "pgvector", RAG_PGVECTOR_URL: `postgres://rag:secret@127.0.0.1:${port}/rag` }),
    build: createPgvectorVectorStoreAdapter,
  },
  {
    type: "qdrant",
    config: (port) => loadConfig({ RAG_VECTOR_STORE: "qdrant", RAG_QDRANT_URL: `http://127.0.0.1:${port}` }),
    build: createQdrantVectorStoreAdapter,
  },
  {
    type: "weaviate",
    config: (port) => loadConfig({ RAG_VECTOR_STORE: "weaviate", RAG_WEAVIATE_URL: `http://127.0.0.1:${port}`, RAG_WEAVIATE_GRPC_URL: `http://127.0.0.1:${port}` }),
    build: createWeaviateVectorStoreAdapter,
  },
  {
    type: "opensearch",
    config: (port) => loadConfig({ RAG_VECTOR_STORE: "opensearch", RAG_OPENSEARCH_URL: `http://127.0.0.1:${port}` }),
    build: createOpenSearchVectorStoreAdapter,
  },
];

/** How long a call may take before the test says it has no deadline of its own (ten times the adapter's own). */
const WINDOW_MS = 5_000;

/** "hung" when the call is still going after `windowMs`, otherwise what it settled with. */
async function settlesWithin(promise: Promise<unknown>, windowMs: number): Promise<{ hung: boolean; error?: unknown }> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<{ hung: true }>((resolve) => {
    timer = setTimeout(() => resolve({ hung: true }), windowMs);
  });
  const settled = promise.then(() => ({ hung: false }), (error: unknown) => ({ hung: false, error }));
  try {
    return await Promise.race([guard, settled]);
  } finally {
    clearTimeout(timer);
  }
}

describe("a vector database that accepts the connection and never answers", () => {
  for (const store of STORES) {
    it(`${store.type}: dropping a collection stops at the adapter's own deadline, so the sweep is not stuck on it`, async () => {
      const silent = await silentPort();
      const runtimeConfig: ResolvedConfig = { ...store.config(silent.port), readyTimeoutMs: 250 };
      const adapter = store.build(runtimeConfig);
      try {
        // A call whose caller may name a deadline already answers: the readability check, for one.
        const readable = await settlesWithin(adapter.assertReadable({ name: "rag_default_silent_v1" }), WINDOW_MS);
        assert.equal(readable.hung, false, "assertReadable has no deadline of its own");
        assert.ok(readable.error, "assertReadable was expected to fail against a database that does not answer");

        // The drop is the one a caller cannot give a deadline to (the retired-index sweep names none).
        const dropped = await settlesWithin(adapter.deleteCollection({ name: "rag_default_silent_v1" }), WINDOW_MS);
        assert.equal(dropped.hung, false, `${store.type}: deleteCollection waits for the database with no deadline of its own`);
        assert.ok(dropped.error, "deleteCollection was expected to fail against a database that does not answer");
      } finally {
        await silent.close();
      }
    });
  }
});