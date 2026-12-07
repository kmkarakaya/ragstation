import { createWeaviateVectorStore } from "../../src/vectorstores/weaviate.js";
import { describeVectorStoreConformance } from "../helpers/vectorStoreConformance.js";

/**
 * The Weaviate adapter against a real server: the test container by default (REST localhost:18080, gRPC
 * localhost:15051), another one with RAG_TEST_WEAVIATE_URL / RAG_TEST_WEAVIATE_GRPC_URL. Without RAG_TEST_WEAVIATE_URL
 * the suite is skipped when the default server does not answer; with it, an unreachable server fails the suite.
 */
const configuredUrl = process.env.RAG_TEST_WEAVIATE_URL;
const url = configuredUrl || "http://localhost:18080";
const grpcUrl = process.env.RAG_TEST_WEAVIATE_GRPC_URL || "http://localhost:15051";

async function answers(): Promise<boolean> {
  try {
    return (await fetch(`${url}/v1/.well-known/ready`, { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

const skip = configuredUrl || (await answers()) ? false : `Weaviate does not answer at ${url} (set RAG_TEST_WEAVIATE_URL)`;

describeVectorStoreConformance("weaviate", () => createWeaviateVectorStore({ url, grpcUrl }), {
  skip,
  makeUnreachable: () => createWeaviateVectorStore({ url: "http://127.0.0.1:1", grpcUrl: "http://127.0.0.1:2" }),
});
