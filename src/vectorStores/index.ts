import type { ResolvedConfig, VectorStoreType } from "../config.js";
import { chromaVectorStoreAdapter, createChromaVectorStoreAdapter } from "./chroma.js";
import { createPgvectorVectorStoreAdapter } from "./pgvector.js";
import { createOpenSearchVectorStoreAdapter } from "./opensearch.js";
import { createQdrantVectorStoreAdapter } from "./qdrant.js";
import { createWeaviateVectorStoreAdapter } from "./weaviate.js";
import type { VectorStoreAdapter } from "./types.js";

/**
 * The one place that chooses the vector database: the machine setting RAG_VECTOR_STORE (`runtimeConfig.vectorStore`,
 * default chroma). One adapter per config object, so the server, the job runner, the HTTP routers and `npm run index`
 * share it; tests that need their own build an adapter directly. During a switch (RAG_VECTOR_STORE_PREVIOUS) the
 * server routes the reads of not yet rebuilt collections to the previous database (`createSwitchingVectorStoreAdapter`
 * in ./switching.ts); this function always answers the current one.
 */
const adapters = new WeakMap<ResolvedConfig, VectorStoreAdapter>();
const previousAdapters = new WeakMap<ResolvedConfig, VectorStoreAdapter>();

export function vectorStoreAdapterFor(runtimeConfig: ResolvedConfig): VectorStoreAdapter {
  if (runtimeConfig.vectorStore === "chroma") return chromaVectorStoreAdapter(runtimeConfig);
  let adapter = adapters.get(runtimeConfig);
  if (!adapter) {
    adapter = createVectorStoreAdapter(runtimeConfig);
    adapters.set(runtimeConfig, adapter);
  }
  return adapter;
}

/** The shared adapter of the previous database (RAG_VECTOR_STORE_PREVIOUS), or null when no switch is under way. */
export function previousVectorStoreAdapterFor(runtimeConfig: ResolvedConfig): VectorStoreAdapter | null {
  const previous = runtimeConfig.previousVectorStore;
  if (!previous) return null;
  if (previous === "chroma") return chromaVectorStoreAdapter(runtimeConfig);
  let adapter = previousAdapters.get(runtimeConfig);
  if (!adapter) {
    adapter = createVectorStoreAdapterOfType(runtimeConfig, previous);
    previousAdapters.set(runtimeConfig, adapter);
  }
  return adapter;
}

/**
 * A new adapter of the configured database, not shared: for a process that owns it and closes it when done
 * (`npm run index`).
 */
export function createVectorStoreAdapter(runtimeConfig: ResolvedConfig): VectorStoreAdapter {
  return createVectorStoreAdapterOfType(runtimeConfig, runtimeConfig.vectorStore);
}

/** A new adapter of the previous database, not shared (`npm run index`); null when no switch is under way. */
export function createPreviousVectorStoreAdapter(runtimeConfig: ResolvedConfig): VectorStoreAdapter | null {
  return runtimeConfig.previousVectorStore ? createVectorStoreAdapterOfType(runtimeConfig, runtimeConfig.previousVectorStore) : null;
}

function createVectorStoreAdapterOfType(runtimeConfig: ResolvedConfig, type: VectorStoreType): VectorStoreAdapter {
  switch (type) {
    case "pgvector":
      return createPgvectorVectorStoreAdapter(runtimeConfig);
    case "qdrant":
      return createQdrantVectorStoreAdapter(runtimeConfig);
    case "weaviate":
      return createWeaviateVectorStoreAdapter(runtimeConfig);
    case "opensearch":
      return createOpenSearchVectorStoreAdapter(runtimeConfig);
    case "chroma":
      return createChromaVectorStoreAdapter(runtimeConfig);
  }
}

/**
 * The address of a vector database as `GET /ready` and its messages show it (default: the server's own). A
 * PostgreSQL connection string carries a user and a password (and may carry more in its query), so only its
 * scheme, host, port and database are shown.
 */
export function vectorStoreDisplayUrl(runtimeConfig: ResolvedConfig, type: VectorStoreType = runtimeConfig.vectorStore): string {
  if (type === "qdrant" && runtimeConfig.qdrantUrl) return withoutCredentials(runtimeConfig.qdrantUrl);
  if (type === "weaviate" && runtimeConfig.weaviateUrl) return withoutCredentials(runtimeConfig.weaviateUrl);
  if (type === "opensearch" && runtimeConfig.opensearchUrl) return withoutCredentials(runtimeConfig.opensearchUrl);
  if (type !== "pgvector" || !runtimeConfig.pgvectorUrl) return runtimeConfig.chromaUrl;
  try {
    const url = new URL(runtimeConfig.pgvectorUrl);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return "postgres://";
  }
}

/** An HTTP address without a user, a password or a query (they may carry credentials). */
function withoutCredentials(address: string): string {
  try {
    const url = new URL(address);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return address;
  }
}
