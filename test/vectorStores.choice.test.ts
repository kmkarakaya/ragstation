import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import { withEfSearch } from "../src/vectorStores/pgvector.js";
import { createVectorStoreAdapter, vectorStoreAdapterFor, vectorStoreDisplayUrl } from "../src/vectorStores/index.js";
import { createOpenSearchClient } from "../src/vectorStores/opensearch.js";

// The one place that chooses the vector database (RAG_VECTOR_STORE); none of this needs a running database: an
// adapter connects on its first call, never when it is built.
describe("vectorStores: choosing the database", () => {
  const pgvectorConfig = () => loadConfig({ RAG_VECTOR_STORE: "pgvector", RAG_PGVECTOR_URL: "postgres://rag:secret@db.internal:5433/rag?sslmode=require&password=other" });

  it("builds the adapter RAG_VECTOR_STORE names, one per config", async () => {
    const chroma = loadConfig({});
    assert.equal(vectorStoreAdapterFor(chroma).type, "chroma");
    assert.equal(vectorStoreAdapterFor(chroma), vectorStoreAdapterFor(chroma));

    const pgvector = pgvectorConfig();
    const adapter = vectorStoreAdapterFor(pgvector);
    assert.equal(adapter.type, "pgvector");
    assert.equal(adapter, vectorStoreAdapterFor(pgvector));
    assert.equal(typeof adapter.close, "function", "an adapter with a connection pool closes it");
    await adapter.close?.();

    assert.equal(vectorStoreAdapterFor(loadConfig({ RAG_VECTOR_STORE: "qdrant", RAG_QDRANT_URL: "http://qdrant:6333" })).type, "qdrant");
    const opensearch = vectorStoreAdapterFor(loadConfig({ RAG_VECTOR_STORE: "opensearch", RAG_OPENSEARCH_URL: "http://opensearch:9200" }));
    assert.equal(opensearch.type, "opensearch");
    assert.equal(typeof opensearch.close, "function", "an adapter with a client closes it");
    await opensearch.close?.();
    const weaviate = vectorStoreAdapterFor(loadConfig({ RAG_VECTOR_STORE: "weaviate", RAG_WEAVIATE_URL: "http://weaviate:8080" }));
    assert.equal(weaviate.type, "weaviate");
    assert.equal(typeof weaviate.close, "function", "an adapter with a client closes it");
    await weaviate.close?.();

    // A process that owns its adapter (npm run index) gets its own, not the shared one.
    const own = createVectorStoreAdapter(pgvector);
    assert.notEqual(own, vectorStoreAdapterFor(pgvector));
    await own.close?.();
    assert.equal(createVectorStoreAdapter(chroma).type, "chroma");
  });

  it("shows the store's address without the user, the password or the query of a connection string", () => {
    assert.equal(vectorStoreDisplayUrl(loadConfig({ RAG_CHROMA_URL: "http://chroma:8000" })), "http://chroma:8000");
    const shown = vectorStoreDisplayUrl(pgvectorConfig());
    assert.equal(shown, "postgres://db.internal:5433/rag");
    assert.equal(
      vectorStoreDisplayUrl(loadConfig({ RAG_VECTOR_STORE: "qdrant", RAG_QDRANT_URL: "https://user:secret@qdrant.internal/api/?key=x" })),
      "https://qdrant.internal/api",
    );
    assert.equal(
      vectorStoreDisplayUrl(loadConfig({ RAG_VECTOR_STORE: "weaviate", RAG_WEAVIATE_URL: "https://user:secret@weaviate.internal:8443/?key=x" })),
      "https://weaviate.internal:8443",
    );
    assert.equal(
      vectorStoreDisplayUrl(loadConfig({ RAG_VECTOR_STORE: "opensearch", RAG_OPENSEARCH_URL: "https://user:secret@opensearch.internal:9200/prefix/?key=x" })),
      "https://opensearch.internal:9200/prefix",
    );
  });


  it("passes OpenSearch basic-auth credentials from the URL, decoded, with the path prefix kept", async () => {
    const seen: { authorization?: string; url?: string } = {};
    const server = http.createServer((request, response) => {
      seen.authorization = request.headers.authorization;
      seen.url = request.url;
      response.statusCode = 200;
      response.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const client = createOpenSearchClient(`http://user%40example.com:s%3Aecret@127.0.0.1:${port}/prefix`);
    try {
      await client.ping();
    } finally {
      await client.close();
      server.close();
      await once(server, "close");
    }
    assert.equal(seen.authorization, `Basic ${Buffer.from("user@example.com:s:ecret").toString("base64")}`);
    assert.equal(seen.url, "/prefix/");
  });

  it("sets hnsw.ef_search for every connection, next to the options the connection string has", () => {
    const plain = new URL(withEfSearch("postgres://u:p@db:5432/rag"));
    assert.equal(plain.searchParams.get("options"), "-c hnsw.ef_search=200");
    const withPath = new URL(withEfSearch("postgres://u:p@db:5432/rag?options=-c%20search_path%3Dvectors&sslmode=require"));
    assert.equal(withPath.searchParams.get("options"), "-c search_path=vectors -c hnsw.ef_search=200");
    assert.equal(withPath.searchParams.get("sslmode"), "require");
    assert.equal(withPath.password, "p");
  });
});
