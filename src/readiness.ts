import type { ChatProviderStatus, ChatTarget } from "./chat.js";
import type { ResolvedConfig } from "./config.js";
import type { EmbeddingTargetStatus } from "./embeddings/index.js";
import { SUPPORTED_EXTENSIONS } from "./ingestion/pipeline.js";

export type Capability = "retrieve" | "query" | "index";

export type ReadinessIssue = {
  code: string;
  capabilities: Capability[];
  message: string;
  details?: Record<string, unknown>;
  recommendedAction?: string;
};

/** The .env variables that hold a vector store's address. */
function vectorStoreAddressVariables(store: ResolvedConfig["vectorStore"] | null): string {
  if (store === "pgvector") return "RAG_PGVECTOR_URL";
  if (store === "qdrant") return "RAG_QDRANT_URL";
  if (store === "weaviate") return "RAG_WEAVIATE_URL and RAG_WEAVIATE_GRPC_URL";
  if (store === "opensearch") return "RAG_OPENSEARCH_URL";
  return "RAG_CHROMA_URL";
}

export function recommendedActionFor(code: string, runtimeConfig: ResolvedConfig): string | undefined {
  switch (code) {
    case "VECTOR_STORE_UNREACHABLE":
      if (runtimeConfig.vectorStore === "pgvector") return "Start PostgreSQL with the pgvector extension and check its connection string (RAG_PGVECTOR_URL in .env).";
      if (runtimeConfig.vectorStore === "qdrant") return "Start Qdrant and check its address (RAG_QDRANT_URL in .env; with the Docker profile it is http://qdrant:6333).";
      if (runtimeConfig.vectorStore === "weaviate") return "Start Weaviate and check its addresses (RAG_WEAVIATE_URL and RAG_WEAVIATE_GRPC_URL in .env; with the Docker profile it is http://weaviate:8080).";
      if (runtimeConfig.vectorStore === "opensearch") return "Start OpenSearch and check its address (RAG_OPENSEARCH_URL in .env; with the Docker profile it is http://opensearch:9200).";
      return "Start the vector store and check its address (RAG_CHROMA_URL in .env; with Docker it is http://chroma:8000).";
    case "PREVIOUS_VECTOR_STORE_REACHABLE":
      return "Re-index the collections still in the previous vector store (dependencies.previousVectorStore.collectionsRemaining); each re-index moves one collection into the database RAG_VECTOR_STORE names. When none remain, remove RAG_VECTOR_STORE_PREVIOUS from .env and restart the server.";
    case "PREVIOUS_VECTOR_STORE_UNREACHABLE":
      return `Start the previous vector store and check its address (${vectorStoreAddressVariables(runtimeConfig.previousVectorStore)} in .env), or re-index the collections still in it to move them into the database RAG_VECTOR_STORE names.`;
    case "PREVIOUS_VECTOR_STORE_UNUSED":
      return "Every collection has moved: remove RAG_VECTOR_STORE_PREVIOUS from .env and restart the server. Drop the old indexes in that database when you no longer need them.";
    case "COLLECTION_MISSING":
    case "COLLECTION_EMPTY":
      return "Run npm run index to create or populate the collection in the vector store before sending RAG queries.";
    case "COLLECTION_STATE_UNREADABLE":
      return "Inspect the collection's state in the vector store and verify the collection can be counted.";
    case "REGISTRY_UNREACHABLE":
      return "Verify SQLite registry database file path is accessible and not corrupted.";
    case "CHAT_NOT_CONFIGURED":
      return "Optional: to enable /query, add a chat service and choose it with a model in the admin panel (Chat services), or with POST /v1/admin/chat-services and PUT /v1/admin/chat-settings.";
    case "CHAT_SERVICE_NOT_FOUND":
      return "Choose an existing chat service and model with PUT /v1/admin/chat-settings, or turn answers off with DELETE /v1/admin/chat-settings.";
    case "CHAT_PROVIDER_UNREACHABLE":
      return "Check that the chat LLM is running and that its base URL (details.baseUrl) is correct; it must point to an OpenAI-compatible API such as http://localhost:11434/v1. Change it with PATCH /v1/admin/chat-services/<id> (admin panel: Chat services).";
    case "CHAT_PROVIDER_AUTH_FAILED":
      return "Check the chat API key: PATCH /v1/admin/chat-services/<id> with a new apiKey (admin panel: Chat services).";
    case "CHAT_MODEL_MISSING":
      return "Use a model offered by the chat service (see details.availableModels) with PUT /v1/admin/chat-settings, or pull it there (for Ollama: ollama pull <model>).";
    case "CHAT_MODEL_UNVERIFIED":
      return "The chat provider does not list its models, so the model name could not be verified; a failed /query will report the provider error.";
    case "EMBEDDING_MODEL_NOT_DOWNLOADED":
      return "No action needed: the built-in embedding model is downloaded automatically on the first indexing (one time).";
    case "EMBEDDING_MODEL_UNSUPPORTED":
      return "Choose a supported built-in embedding model (see GET /v1/admin/models) and re-index the collection.";
    case "EMBEDDING_PROVIDER_NOT_CONFIGURED":
      return "Add an embedding service in the admin panel (Embedding services) and choose it for the collection, or switch the collection to the builtin provider and re-index.";
    case "EMBEDDING_PROVIDER_UNREACHABLE":
      return "Check that the embedding service is running and that its base URL is correct (admin panel: Embedding services); for Ollama it is http://localhost:11434/v1.";
    case "EMBEDDING_PROVIDER_AUTH_FAILED":
      return "Check the embedding service's API key (admin panel: Embedding services, or PATCH /v1/admin/embedding-services/<id>).";
    case "EMBEDDING_MODEL_MISSING":
      return "Use a model offered by the embedding service (see details.availableModels), or pull it there (for Ollama: ollama pull <model>).";
    case "EMBEDDING_MODEL_UNVERIFIED":
      return "The embedding service does not list its models, so the model name could not be verified; indexing will report the provider error if it is wrong.";
    case "INDEXING_SOURCE_UNREADABLE":
      return "Check that the server can read its data folder (with Docker: the ./data volume and its permissions), then try again.";
    case "NO_INDEXABLE_DOCUMENTS":
      return `Upload documents with text in them (${SUPPORTED_EXTENSIONS.join(", ")}) to the collection, then re-index.`;
    case "COLLECTION_CHUNK_OVERLAP_INVALID":
      return "Reduce chunkOverlap so it stays smaller than chunkSize before saving or re-indexing.";
    case "COLLECTION_NO_ACTIVE_PHYSICAL_COLLECTION":
      return "Run re-index for this collection.";
    case "COLLECTION_ACTIVE_PHYSICAL_UNREADABLE":
      return "Inspect the active physical collection in the vector store and re-index if it is stale or corrupted.";
    case "COLLECTION_INDEX_JOB_ACTIVE":
      return "Wait for the current indexing job to finish before changing settings or starting another re-index.";
    default:
      return undefined;
  }
}

const CAPABILITY_LABELS: Record<Capability, { ready: string; notReady: string }> = {
  retrieve: { ready: "Ready to retrieve evidence.", notReady: "Not ready to retrieve evidence." },
  query: { ready: "Ready to serve RAG queries.", notReady: "Not ready to serve RAG queries." },
  index: {
    ready: "Ready to index uploaded documents.",
    notReady: "Not ready to index uploaded documents.",
  },
};

export const QUERY_DISABLED_SUMMARY =
  "Answer generation (/query) is disabled because no chat LLM is configured; retrieval and indexing work without it.";

export function capabilitySummary(capability: Capability, ready: boolean, blockers: ReadinessIssue[]): string {
  if (ready) {
    return CAPABILITY_LABELS[capability].ready;
  }

  const relevantBlockers = blockers.filter((issue) => issue.capabilities.includes(capability));
  if (relevantBlockers.length === 0) {
    return CAPABILITY_LABELS[capability].notReady;
  }

  return relevantBlockers.map((issue) => issue.message).join(" ");
}

export function unique(values: string[]): string[] {
  return [...new Set(values)];
}

export type ChatReadiness = {
  code: string;
  status: "pass" | "fail" | "warn" | "skip";
  /** Blocking checks gate /query only; retrieval never depends on the chat LLM. */
  blocking: boolean;
  message: string;
  details: Record<string, unknown>;
};

/** Readiness of the optional chat LLM, from the free GET /models probe (see chat.ts). */
export function describeChatReadiness(status: ChatProviderStatus, target?: ChatTarget): ChatReadiness {
  // The checked service: messages name its URL and model, whether it came from config or a tenant's choice.
  const chat = { baseUrl: status.baseUrl ?? "", model: status.model ?? "" };
  const details = {
    baseUrl: status.baseUrl,
    model: status.model,
    ...(target?.serviceId ? { serviceId: target.serviceId } : {}),
    ...(target ? { source: target.source } : {}),
    latencyMs: status.latencyMs,
    httpStatus: status.httpStatus,
    error: status.error,
  };

  if (target?.connectionError) {
    // The tenant chose a chat LLM that no longer exists: /query was meant to work, so this blocks it.
    return {
      code: "CHAT_SERVICE_NOT_FOUND",
      status: "fail",
      blocking: true,
      message: `Answer generation (/query) is unavailable: ${target.connectionError}`,
      details,
    };
  }
  if (!status.configured) {
    return {
      code: "CHAT_NOT_CONFIGURED",
      status: "skip",
      blocking: false,
      message: QUERY_DISABLED_SUMMARY,
      details,
    };
  }
  if (!status.reachable) {
    return {
      code: "CHAT_PROVIDER_UNREACHABLE",
      status: "fail",
      blocking: true,
      message: `The chat LLM at ${chat.baseUrl} is not reachable. ${status.error ?? ""}`.trim(),
      details,
    };
  }
  if (!status.authOk) {
    return {
      code: "CHAT_PROVIDER_AUTH_FAILED",
      status: "fail",
      blocking: true,
      message: `The chat LLM at ${chat.baseUrl} rejected the API key.`,
      details,
    };
  }
  if (status.modelListed === false) {
    return {
      code: "CHAT_MODEL_MISSING",
      status: "fail",
      blocking: true,
      message: `Chat model ${chat.model} is not offered by ${chat.baseUrl}, so answer generation cannot run.`,
      details: { ...details, availableModels: status.availableModels },
    };
  }
  if (status.modelListed === "unknown") {
    return {
      code: "CHAT_MODEL_UNVERIFIED",
      status: "warn",
      blocking: false,
      message: `The chat LLM at ${chat.baseUrl} is reachable but does not list its models, so ${chat.model} could not be verified.`,
      details,
    };
  }
  return {
    code: "CHAT_MODEL_AVAILABLE",
    status: "pass",
    blocking: true,
    message: `Chat model ${chat.model} is available at ${chat.baseUrl}.`,
    details,
  };
}

export type EmbeddingReadiness = {
  code: string;
  status: "pass" | "fail" | "warn";
  blocking: boolean;
  message: string;
  details: Record<string, unknown>;
};

/** Readiness of one embedding provider/model, from a cheap check that never downloads or embeds (see embeddings/index.ts). */
export function describeEmbeddingReadiness(status: EmbeddingTargetStatus): EmbeddingReadiness {
  const label = `${status.provider}/${status.model}`;
  const details: Record<string, unknown> = {
    provider: status.provider,
    model: status.model,
    latencyMs: status.latencyMs,
    ...(status.httpStatus !== undefined ? { httpStatus: status.httpStatus } : {}),
    ...(status.error ? { error: status.error } : {}),
  };

  if (status.provider === "builtin") {
    if (!status.supported) {
      return { code: "EMBEDDING_MODEL_UNSUPPORTED", status: "fail", blocking: true, message: `${status.model} is not a supported built-in embedding model.`, details };
    }
    if (!status.downloaded) {
      return {
        code: "EMBEDDING_MODEL_NOT_DOWNLOADED",
        status: "warn",
        blocking: false,
        message: `Built-in embedding model ${status.model} is not downloaded yet; it is downloaded on the first indexing (~${status.approxDownloadMb ?? "?"} MB).`,
        details,
      };
    }
    return { code: "EMBEDDING_MODEL_READY", status: "pass", blocking: true, message: `Built-in embedding model ${status.model} is downloaded.`, details };
  }

  if (!status.configured) {
    return {
      code: "EMBEDDING_PROVIDER_NOT_CONFIGURED",
      status: "fail",
      blocking: true,
      message: `${label} needs the openai-compatible embedding service, but embedding.baseUrl is not set.`,
      details,
    };
  }
  if (!status.reachable) {
    return { code: "EMBEDDING_PROVIDER_UNREACHABLE", status: "fail", blocking: true, message: `The embedding service is not reachable. ${status.error ?? ""}`.trim(), details };
  }
  if (!status.authOk) {
    return { code: "EMBEDDING_PROVIDER_AUTH_FAILED", status: "fail", blocking: true, message: "The embedding service rejected the API key.", details };
  }
  if (status.modelListed === false) {
    return {
      code: "EMBEDDING_MODEL_MISSING",
      status: "fail",
      blocking: true,
      message: `Embedding model ${status.model} is not offered by the embedding service.`,
      details: { ...details, availableModels: status.availableModels },
    };
  }
  if (status.modelListed === "unknown") {
    return {
      code: "EMBEDDING_MODEL_UNVERIFIED",
      status: "warn",
      blocking: false,
      message: `The embedding service does not list its models, so ${status.model} could not be verified.`,
      details,
    };
  }
  return { code: "EMBEDDING_MODEL_READY", status: "pass", blocking: true, message: `Embedding model ${label} is available.`, details };
}
