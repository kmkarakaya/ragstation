import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import { recommendedActionFor } from "../src/readiness.js";

const configFor = (previous: string, current: string, extra: Record<string, string> = {}) => loadConfig({
  RAG_VECTOR_STORE: current,
  RAG_VECTOR_STORE_PREVIOUS: previous,
  RAG_CHROMA_URL: "http://localhost:8000",
  RAG_PGVECTOR_URL: "postgresql://rag:not-a-secret@localhost:5432/rag",
  RAG_QDRANT_URL: "http://localhost:6333",
  RAG_WEAVIATE_URL: "http://localhost:8080",
  RAG_OPENSEARCH_URL: "http://localhost:9200",
  ...extra,
});

describe("recommendedActionFor: the previous vector store", () => {
  it("has an action for each of the three PREVIOUS_VECTOR_STORE_* codes", () => {
    const config = configFor("chroma", "pgvector");
    for (const code of ["PREVIOUS_VECTOR_STORE_REACHABLE", "PREVIOUS_VECTOR_STORE_UNREACHABLE", "PREVIOUS_VECTOR_STORE_UNUSED"]) {
      assert.ok(recommendedActionFor(code, config), code);
    }
  });

  it("names the previous database's own address variables when it cannot be reached", () => {
    assert.match(recommendedActionFor("PREVIOUS_VECTOR_STORE_UNREACHABLE", configFor("chroma", "pgvector")) ?? "", /RAG_CHROMA_URL/);
    assert.match(recommendedActionFor("PREVIOUS_VECTOR_STORE_UNREACHABLE", configFor("pgvector", "chroma")) ?? "", /RAG_PGVECTOR_URL/);
    assert.match(recommendedActionFor("PREVIOUS_VECTOR_STORE_UNREACHABLE", configFor("qdrant", "chroma")) ?? "", /RAG_QDRANT_URL/);
    assert.match(
      recommendedActionFor("PREVIOUS_VECTOR_STORE_UNREACHABLE", configFor("weaviate", "chroma")) ?? "",
      /RAG_WEAVIATE_URL and RAG_WEAVIATE_GRPC_URL/,
    );
    assert.match(recommendedActionFor("PREVIOUS_VECTOR_STORE_UNREACHABLE", configFor("opensearch", "chroma")) ?? "", /RAG_OPENSEARCH_URL/);
  });

  it("says to remove RAG_VECTOR_STORE_PREVIOUS once every collection has moved", () => {
    assert.match(recommendedActionFor("PREVIOUS_VECTOR_STORE_UNUSED", configFor("chroma", "qdrant")) ?? "", /remove RAG_VECTOR_STORE_PREVIOUS/);
  });

  it("names the database a re-index moves a collection to, not the variable that chooses it", () => {
    for (const code of ["PREVIOUS_VECTOR_STORE_REACHABLE", "PREVIOUS_VECTOR_STORE_UNREACHABLE"]) {
      const action = recommendedActionFor(code, configFor("chroma", "qdrant")) ?? "";
      assert.match(action, /the database RAG_VECTOR_STORE names/, code);
      assert.doesNotMatch(action, /to RAG_VECTOR_STORE[.;]/, code);
    }
  });

  it("never prints the database password", () => {
    const config = configFor("pgvector", "chroma");
    for (const code of ["PREVIOUS_VECTOR_STORE_REACHABLE", "PREVIOUS_VECTOR_STORE_UNREACHABLE", "PREVIOUS_VECTOR_STORE_UNUSED"]) {
      assert.doesNotMatch(recommendedActionFor(code, config) ?? "", /not-a-secret/);
    }
  });
});
