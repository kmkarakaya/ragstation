import path from "node:path";
import type { VectorStoreKind } from "./types.js";

/**
 * Which vector databases this server has (machine settings in .env, read at start) and how to reach them. Only the
 * stores listed in RAG_VECTOR_STORES are installed, plus the ones an admin installs while the server runs
 * (src/installations/): the resolver (resolver.ts) creates their adapters, the API lists them, and a collection can
 * only use one of them. One store per kind, so a store's id is its kind.
 * This module imports no database client.
 */

/** Kinds an installation can list in RAG_VECTOR_STORES ("memory" is for tests only). */
export const INSTALLABLE_VECTOR_STORE_KINDS = ["chroma", "qdrant", "pgvector", "weaviate", "milvus", "lancedb"] as const;
export type InstallableVectorStoreKind = (typeof INSTALLABLE_VECTOR_STORE_KINDS)[number];

/** The store every collection used before stores became selectable (and the default when none is configured). */
export const LEGACY_VECTOR_STORE_ID = "chroma";

/** RAG_VECTOR_STORES of a new install (docker-compose.yml): no database is installed yet, the setup page installs them. */
export const NO_VECTOR_STORES = "none";

export const VECTOR_STORE_LABELS: Record<VectorStoreKind, string> = {
  chroma: "Chroma",
  qdrant: "Qdrant",
  pgvector: "PostgreSQL (pgvector)",
  weaviate: "Weaviate",
  milvus: "Milvus",
  lancedb: "LanceDB (embedded)",
  memory: "In-memory (tests)",
};

/** One installed store and its connection. Secrets (API keys, tokens, passwords in URLs) are never reported as is. */
export type VectorStoreSettings =
  | { id: string; kind: "chroma"; label: string; url: string }
  | { id: string; kind: "qdrant"; label: string; url: string; apiKey?: string }
  | { id: string; kind: "pgvector"; label: string; connectionString: string }
  | { id: string; kind: "weaviate"; label: string; url: string; grpcUrl?: string }
  | { id: string; kind: "milvus"; label: string; address: string; token?: string }
  | { id: string; kind: "lancedb"; label: string; uri: string }
  | { id: string; kind: "memory"; label: string };

/** The machine settings of the vector stores (part of MACHINE_ENV in src/config.ts, which also has RAG_CHROMA_URL). */
export const VECTOR_STORE_ENV = {
  vectorStores: "RAG_VECTOR_STORES",
  qdrantUrl: "RAG_QDRANT_URL",
  qdrantApiKey: "RAG_QDRANT_API_KEY",
  pgvectorUrl: "RAG_PGVECTOR_URL",
  weaviateUrl: "RAG_WEAVIATE_URL",
  weaviateGrpcUrl: "RAG_WEAVIATE_GRPC_URL",
  milvusAddress: "RAG_MILVUS_ADDRESS",
  milvusToken: "RAG_MILVUS_TOKEN",
  lancedbDir: "RAG_LANCEDB_DIR",
} as const;

export const DEFAULT_LANCEDB_DIR = "data/lancedb";

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

export function isInstallableVectorStoreKind(value: string): value is InstallableVectorStoreKind {
  return (INSTALLABLE_VECTOR_STORE_KINDS as readonly string[]).includes(value);
}

/** An http(s) URL, or a clear startup error naming the variable. */
function requireHttpUrl(env: NodeJS.ProcessEnv, name: string, example: string, value = envValue(env, name)): string | undefined {
  if (value === undefined) return undefined;
  let parsed: URL | null = null;
  try {
    parsed = new URL(value);
  } catch {
    parsed = null;
  }
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    throw new Error(`Invalid ${name}: expected a URL such as ${example}, got "${redactSecrets(value)}".`);
  }
  return value;
}

function missing(kind: InstallableVectorStoreKind, name: string, example: string): Error {
  return new Error(
    `The vector store "${kind}" needs an address, but ${name} is not set: set it to the address of your ${VECTOR_STORE_LABELS[kind]} `
      + `server (for example ${example}), or remove "${kind}" from ${VECTOR_STORE_ENV.vectorStores}.`,
  );
}

/**
 * The installed stores from the environment: RAG_VECTOR_STORES is a comma list of kinds (unset or empty: chroma only;
 * "none": no store yet), duplicates dropped, order kept; the first one is the fallback default for new collections. An
 * unknown kind, or a listed store without its connection setting, stops the start with a message that says what to set.
 */
export function parseVectorStoreSettings(env: NodeJS.ProcessEnv, cwd: string, chromaUrl: string): VectorStoreSettings[] {
  const raw = envValue(env, VECTOR_STORE_ENV.vectorStores);
  const kinds: InstallableVectorStoreKind[] = [];
  let none = false;
  for (const part of (raw ?? LEGACY_VECTOR_STORE_ID).split(",")) {
    const kind = part.trim().toLowerCase();
    if (!kind) continue;
    // Next to a database the word means nothing ("none,qdrant" after a line was edited by hand).
    if (kind === NO_VECTOR_STORES) {
      none = true;
      continue;
    }
    if (!isInstallableVectorStoreKind(kind)) {
      throw new Error(
        `Invalid ${VECTOR_STORE_ENV.vectorStores}: unknown vector store "${part.trim()}" (choose from ${INSTALLABLE_VECTOR_STORE_KINDS.join(", ")}, or ${NO_VECTOR_STORES}).`,
      );
    }
    if (!kinds.includes(kind)) kinds.push(kind);
  }
  if (kinds.length === 0 && !none) kinds.push(LEGACY_VECTOR_STORE_ID);
  return kinds.map((kind) => vectorStoreSettingsFor(kind, env, cwd, chromaUrl));
}

/**
 * One store's settings from the environment, whether RAG_VECTOR_STORES lists it or not: docker-compose.yml always
 * passes every address, so a store installed while the server runs can be used at once. Throws a message that names
 * the variable when its connection setting is missing or not valid.
 */
export function vectorStoreSettingsFor(
  kind: InstallableVectorStoreKind,
  env: NodeJS.ProcessEnv,
  cwd: string,
  chromaUrl: string,
): VectorStoreSettings {
  const base = { id: kind, label: VECTOR_STORE_LABELS[kind] };
  switch (kind) {
    case "chroma":
      return { ...base, kind, url: chromaUrl };
    case "qdrant": {
      const url = requireHttpUrl(env, VECTOR_STORE_ENV.qdrantUrl, "http://localhost:6333");
      if (!url) throw missing(kind, VECTOR_STORE_ENV.qdrantUrl, "http://localhost:6333");
      const apiKey = envValue(env, VECTOR_STORE_ENV.qdrantApiKey);
      return { ...base, kind, url, ...(apiKey ? { apiKey } : {}) };
    }
    case "pgvector": {
      const connectionString = envValue(env, VECTOR_STORE_ENV.pgvectorUrl);
      if (!connectionString) throw missing(kind, VECTOR_STORE_ENV.pgvectorUrl, "postgres://rag:password@localhost:5432/rag");
      if (!/^postgres(ql)?:\/\//i.test(connectionString)) {
        throw new Error(
          `Invalid ${VECTOR_STORE_ENV.pgvectorUrl}: expected a connection string such as postgres://rag:password@localhost:5432/rag, got "${redactSecrets(connectionString)}".`,
        );
      }
      return { ...base, kind, connectionString };
    }
    case "weaviate": {
      const url = requireHttpUrl(env, VECTOR_STORE_ENV.weaviateUrl, "http://localhost:8080");
      if (!url) throw missing(kind, VECTOR_STORE_ENV.weaviateUrl, "http://localhost:8080");
      const grpcUrl = requireHttpUrl(env, VECTOR_STORE_ENV.weaviateGrpcUrl, "http://localhost:50051");
      return { ...base, kind, url, ...(grpcUrl ? { grpcUrl } : {}) };
    }
    case "milvus": {
      const address = envValue(env, VECTOR_STORE_ENV.milvusAddress);
      if (!address) throw missing(kind, VECTOR_STORE_ENV.milvusAddress, "localhost:19530");
      const token = envValue(env, VECTOR_STORE_ENV.milvusToken);
      return { ...base, kind, address, ...(token ? { token } : {}) };
    }
    case "lancedb":
      return { ...base, kind, uri: path.resolve(cwd, envValue(env, VECTOR_STORE_ENV.lancedbDir) ?? DEFAULT_LANCEDB_DIR) };
  }
}

/**
 * The host of docker-compose.yml's own database service is its name (http://qdrant:6333): whether these settings point
 * at that service and not at a server of one's own, which RAGStation never installs or starts.
 */
export function isComposeVectorStore(settings: VectorStoreSettings): boolean {
  const address = "url" in settings ? settings.url : "connectionString" in settings ? settings.connectionString
    : "address" in settings ? settings.address : null;
  if (address === null) return false;
  try {
    return new URL(address.includes("://") ? address : `tcp://${address}`).hostname.toLowerCase() === settings.kind;
  } catch {
    return false;
  }
}

/** Postgres settings with the password the installer made (the process still has the address without it). */
export function withPgvectorPassword(settings: VectorStoreSettings, password: string | null | undefined): VectorStoreSettings {
  if (settings.kind !== "pgvector" || !password || !isComposeVectorStore(settings)) return settings;
  const url = new URL(settings.connectionString);
  url.password = encodeURIComponent(password);
  return { ...settings, connectionString: url.toString() };
}

const SENSITIVE_PARAMETER = /pass|secret|token|key|auth|credential/i;

/**
 * A URL or address safe to show: a password in it (postgres://user:password@host, user:password@host:port) and the
 * values of query parameters that look like secrets become "***". Everything else is returned unchanged.
 */
export function redactSecrets(value: string): string {
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {
    url = null;
  }
  if (url && url.host) {
    let changed = false;
    if (url.password) {
      url.password = "***";
      changed = true;
    }
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_PARAMETER.test(key)) {
        url.searchParams.set(key, "***");
        changed = true;
      }
    }
    return changed ? url.toString() : value;
  }
  // host:port with credentials in front (user:password@host:port), which URL does not parse as a host.
  return value.replace(/^([^@/:\s]+):[^@/\s]*@/, "$1:***@");
}

/** The secret values of the installed stores (API keys, tokens, passwords inside connection strings). */
function secretsOf(settings: readonly VectorStoreSettings[]): string[] {
  const secrets: string[] = [];
  const passwordOf = (value: string) => {
    let url: URL | null = null;
    try {
      url = new URL(value);
    } catch {
      url = null;
    }
    if (url && url.host) {
      if (url.password) secrets.push(url.password, decodeURIComponent(url.password));
      return;
    }
    // user:password@host:port, which URL does not parse as a host.
    const match = /^[^@/:\s]+:([^@/\s]+)@/.exec(value);
    if (match) secrets.push(match[1]!);
  };
  for (const entry of settings) {
    if ("apiKey" in entry && entry.apiKey) secrets.push(entry.apiKey);
    if ("token" in entry && entry.token) secrets.push(entry.token);
    if ("connectionString" in entry) passwordOf(entry.connectionString);
    if ("url" in entry) passwordOf(entry.url);
    if ("address" in entry) passwordOf(entry.address);
  }
  return [...new Set(secrets)].filter((secret) => secret.length >= 4);
}

/**
 * A message safe to show (an error of a database client may echo its connection string): passwords in URLs become
 * "***", and so does every secret of the installed stores wherever it appears.
 */
export function redactSecretsInText(text: string, settings: readonly VectorStoreSettings[] = []): string {
  let result = text.replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+@/gi, "$1***@");
  for (const secret of secretsOf(settings)) result = result.split(secret).join("***");
  return result;
}

/** Where a store is, for reports (readiness, the vector store list): its address with secrets redacted; null in memory. */
export function vectorStoreLocation(settings: VectorStoreSettings): string | null {
  switch (settings.kind) {
    case "chroma":
    case "qdrant":
    case "weaviate":
      return redactSecrets(settings.url);
    case "pgvector":
      return redactSecrets(settings.connectionString);
    case "milvus":
      return redactSecrets(settings.address);
    case "lancedb":
      return settings.uri;
    case "memory":
      return null;
  }
}
