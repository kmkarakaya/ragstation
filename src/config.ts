import os from "node:os";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { z } from "zod";
import { detectAvailableCpus, resolveBuiltinThreads } from "./embeddings/models.js";

/**
 * Where settings live (one organisation per server):
 * - .env (or the process environment): the machine, set once at install, read at start (a change needs a restart):
 *   MACHINE_ENV below. Docker passes them from the .env next to docker-compose.yml; `npm run dev/start/index` read
 *   the .env in the working folder.
 * - the admin panel (Settings, stored in the registry, applied at once): everything else, see src/settings.ts.
 * Embedding and chat services, users and access keys are managed in the admin panel too.
 */

function readFileOrNull(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

/** CPUs this process may use: the machine's, capped by a container's cgroup CPU limit when there is one. */
function availableCpus(): number {
  return detectAvailableCpus(os.availableParallelism(), readFileOrNull);
}

/** Smallest retention of a retired index: it outlives the searches that resolved it before a swap. */
export const MIN_CLEANUP_RETENTION_MS = 5 * 60 * 1000;
/** Most results one search returns (a retrieve request's k, a collection's retrievalK and its default). */
export const MAX_RETRIEVAL_K = 50;

export const DISTANCE_METRICS = ["l2", "cosine", "ip"] as const;
export type DistanceMetric = (typeof DISTANCE_METRICS)[number];

/** Root folder for uploaded documents, relative to the project root (inside the Docker data mount). */
export const UPLOADS_DIR = "data/collections";

/** How long readiness checks (GET /models of a service, Chroma) may take. */
const READY_TIMEOUT_MS = 30_000;

/** The machine settings: the only ones in .env. Empty values count as unset. */
export const MACHINE_ENV = {
  port: "RAG_PORT",
  registryPath: "RAG_REGISTRY_PATH",
  chromaUrl: "RAG_CHROMA_URL",
  vectorStore: "RAG_VECTOR_STORE",
  previousVectorStore: "RAG_VECTOR_STORE_PREVIOUS",
  pgvectorUrl: "RAG_PGVECTOR_URL",
  qdrantUrl: "RAG_QDRANT_URL",
  weaviateUrl: "RAG_WEAVIATE_URL",
  opensearchUrl: "RAG_OPENSEARCH_URL",
  weaviateGrpcUrl: "RAG_WEAVIATE_GRPC_URL",
  embeddingCacheDir: "RAG_EMBEDDING_CACHE_DIR",
  builtinThreads: "RAG_EMBEDDING_BUILTIN_THREADS",
  sampleCollection: "RAG_SAMPLE_COLLECTION",
  sourceFoldersDir: "RAG_SOURCE_FOLDERS_DIR",
  trustProxy: "RAG_TRUST_PROXY",
} as const;

/** The vector databases a server can use; one per server, chosen in .env (RAG_VECTOR_STORE). */
export const VECTOR_STORES = ["chroma", "pgvector", "qdrant", "weaviate", "opensearch"] as const;
export type VectorStoreType = (typeof VECTOR_STORES)[number];

type VectorStoreSettings = {
  vectorStore: VectorStoreType;
  /** The database a switch moves away from (RAG_VECTOR_STORE_PREVIOUS): only read, until every collection is rebuilt. */
  previousVectorStore: VectorStoreType | null;
  pgvectorUrl: string | null;
  qdrantUrl: string | null;
  weaviateUrl: string | null;
  opensearchUrl: string | null;
  weaviateGrpcUrl: string | null;
};

/** A RAG_VECTOR_STORE-style value: one of VECTOR_STORES, in any case; undefined when unset. */
function vectorStoreValue(env: NodeJS.ProcessEnv, name: string): VectorStoreType | undefined {
  const raw = envValue(env, name);
  if (raw === undefined) return undefined;
  const value = raw.toLowerCase();
  if (!(VECTOR_STORES as readonly string[]).includes(value)) {
    throw new Error(`Invalid ${name}: expected one of ${VECTOR_STORES.join(", ")}, got "${value}".`);
  }
  return value as VectorStoreType;
}

/**
 * RAG_VECTOR_STORE, RAG_VECTOR_STORE_PREVIOUS and the addresses of the databases they name. Chroma keeps
 * RAG_CHROMA_URL (with its default); the others have no default address: pgvector's connection string names a user
 * and a database of the operator's, and Qdrant's, Weaviate's and OpenSearch's addresses are wherever the operator
 * runs them. Weaviate also has a gRPC address, which defaults to the host of RAG_WEAVIATE_URL on port 50051. The previous
 * database needs its address like the current one; it must be another database than the current one.
 */
function vectorStoreSettings(env: NodeJS.ProcessEnv): VectorStoreSettings {
  const vectorStore = vectorStoreValue(env, MACHINE_ENV.vectorStore) ?? "chroma";
  const previousVectorStore = vectorStoreValue(env, MACHINE_ENV.previousVectorStore) ?? null;
  if (previousVectorStore === vectorStore) {
    throw new Error(
      `${MACHINE_ENV.previousVectorStore}=${previousVectorStore} names the database the server already uses (${MACHINE_ENV.vectorStore}). Set it only while switching to another database, to the one switched from.`,
    );
  }
  const settings: VectorStoreSettings = {
    vectorStore,
    previousVectorStore,
    pgvectorUrl: null,
    qdrantUrl: null,
    weaviateUrl: null,
    opensearchUrl: null,
    weaviateGrpcUrl: null,
  };
  for (const [store, variable] of [[vectorStore, MACHINE_ENV.vectorStore], [previousVectorStore, MACHINE_ENV.previousVectorStore]] as const) {
    if (store === "qdrant") settings.qdrantUrl = requiredHttpUrl(env, MACHINE_ENV.qdrantUrl, "http://localhost:6333", variable);
    if (store === "opensearch") settings.opensearchUrl = requiredHttpUrl(env, MACHINE_ENV.opensearchUrl, "http://localhost:9200", variable);
    if (store === "weaviate") {
      const weaviateUrl = requiredHttpUrl(env, MACHINE_ENV.weaviateUrl, "http://localhost:8080", variable);
      const weaviateGrpcUrl = envValue(env, MACHINE_ENV.weaviateGrpcUrl) ?? defaultWeaviateGrpcUrl(weaviateUrl);
      if (!z.url({ protocol: /^https?$/ }).safeParse(weaviateGrpcUrl).success) {
        throw new Error(`Invalid ${MACHINE_ENV.weaviateGrpcUrl}: expected an address such as http://localhost:50051.`);
      }
      settings.weaviateUrl = weaviateUrl;
      settings.weaviateGrpcUrl = weaviateGrpcUrl;
    }
    if (store === "pgvector") settings.pgvectorUrl = requiredPgvectorUrl(env, variable);
  }
  return settings;
}

/** The PostgreSQL connection string a pgvector store needs (`variable` named pgvector). Never echoed: it carries a password. */
function requiredPgvectorUrl(env: NodeJS.ProcessEnv, variable: string): string {
  const pgvectorUrl = envValue(env, MACHINE_ENV.pgvectorUrl);
  if (!pgvectorUrl) {
    throw new Error(
      `${variable}=pgvector needs ${MACHINE_ENV.pgvectorUrl}, a PostgreSQL connection string such as postgres://user:password@localhost:5432/ragstation.`,
    );
  }
  let protocol: string;
  try {
    protocol = new URL(pgvectorUrl).protocol;
  } catch {
    protocol = "";
  }
  if (protocol !== "postgres:" && protocol !== "postgresql:") {
    // The value is not echoed: a connection string carries a password.
    throw new Error(`Invalid ${MACHINE_ENV.pgvectorUrl}: expected a connection string such as postgres://user:password@localhost:5432/ragstation.`);
  }
  return pgvectorUrl;
}

/** Weaviate's gRPC address when RAG_WEAVIATE_GRPC_URL is not set: the HTTP address's host, port 50051. */
function defaultWeaviateGrpcUrl(weaviateUrl: string): string {
  const url = new URL(weaviateUrl);
  // `hostname` keeps the brackets of an IPv6 address.
  return `${url.protocol}//${url.hostname}:50051`;
}

/** The HTTP address a chosen store needs (`variable` named it): required (no default database address), and a URL. */
function requiredHttpUrl(env: NodeJS.ProcessEnv, name: string, example: string, variable: string): string {
  const value = envValue(env, name);
  if (!value) {
    throw new Error(`${variable}=${envValue(env, variable)?.toLowerCase()} needs ${name}, an address such as ${example}.`);
  }
  if (!z.url({ protocol: /^https?$/ }).safeParse(value).success) {
    throw new Error(`Invalid ${name}: expected an address such as ${example}.`);
  }
  return value;
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function envInteger(env: NodeJS.ProcessEnv, name: string, fallback: number, check: (value: number) => boolean, rule: string): number {
  const raw = envValue(env, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || !check(value)) throw new Error(`Invalid ${name}: expected ${rule}, got "${raw}".`);
  return value;
}

const TRUST_PROXY_NAMES = new Set(["loopback", "linklocal", "uniquelocal"]);

/** A folder path in RAG_TRUST_PROXY is almost always meant for the source folders setting. */
function folderHint(raw: string): string {
  const looksLikePath = /^[A-Za-z]:[\\/]|^\.{0,2}\/|^~|\\/.test(raw);
  return looksLikePath
    ? ` This looks like a folder: a folder of documents goes in RAG_SOURCE_FOLDERS_HOST_DIR (Docker) or `
      + `${MACHINE_ENV.sourceFoldersDir}; leave ${MACHINE_ENV.trustProxy} empty unless a reverse proxy is in front.`
    : "";
}

/**
 * Express's "trust proxy" from RAG_TRUST_PROXY: empty = off (req.ip is the connecting address); a number = that many
 * proxies in front; or a comma-separated list of loopback / linklocal / uniquelocal / addresses / CIDR ranges.
 * "true" (trust every X-Forwarded-For) is refused: any client could then claim any address.
 */
export function parseTrustProxy(raw: string | undefined): false | number | string {
  if (raw === undefined) return false;
  const name = MACHINE_ENV.trustProxy;
  if (/^\d+$/.test(raw)) {
    const hops = Number(raw);
    if (hops > 10) throw new Error(`Invalid ${name}: at most 10 proxies, got "${raw}".`);
    return hops === 0 ? false : hops;
  }
  const entries = raw.split(",").map((entry) => entry.trim()).filter(Boolean);
  // A /0 range is every address: the same as "true".
  const validPrefix = (prefix: string, version: number) =>
    /^\d+$/.test(prefix) && Number(prefix) >= 1 && Number(prefix) <= (version === 6 ? 128 : 32);
  for (const entry of entries) {
    const [address, prefix, ...rest] = entry.split("/");
    const version = isIP(address ?? "");
    if (!TRUST_PROXY_NAMES.has(entry) && (rest.length > 0 || version === 0 || (prefix !== undefined && !validPrefix(prefix, version)))) {
      throw new Error(`Invalid ${name}: expected a number of proxies (such as 1), or loopback / linklocal / `
        + `uniquelocal / IP addresses / CIDR ranges separated by commas, got "${raw}".${folderHint(raw)}`);
    }
  }
  if (entries.length === 0) {
    throw new Error(`Invalid ${name}: expected a number of proxies (such as 1) or a list of proxies, got "${raw}".`);
  }
  return entries.join(",");
}

function sourceFoldersDir(env: NodeJS.ProcessEnv, cwd: string): string | null {
  const value = envValue(env, MACHINE_ENV.sourceFoldersDir);
  return value ? path.resolve(cwd, value) : null;
}

function envBoolean(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = envValue(env, name)?.toLowerCase();
  if (raw === undefined) return fallback;
  if (raw !== "true" && raw !== "false") throw new Error(`Invalid ${name}: expected true or false, got "${raw}".`);
  return raw === "true";
}

/**
 * The settings changed in the admin panel (Settings), with their defaults. src/settings.ts validates and applies
 * them; until a value is saved, the default holds.
 */
export const SETTING_DEFAULTS = {
  publicBaseUrl: "",
  requireAccessKey: true,
  maxSearchFiles: 20,
  queueTimeoutMs: 30_000,
  maxConcurrentIndexJobs: 2,
  rateLimitPerMinute: 60,
  stepTimeoutMs: 180_000,
  maxUploadFileSizeMb: 50,
  chunkSize: 500,
  chunkOverlap: 200,
  retrievalK: 5,
  retrievalDistanceThreshold: 1.2,
  hybridSearch: true,
  neighbourPassages: true,
  distanceMetric: "l2" as DistanceMetric,
  defaultEmbeddingModel: "",
  defaultRerankModel: "",
  temperature: null as number | null,
  maxTokens: null as number | null,
  maxContextTokens: null as number | null,
  retiredIndexRetentionMinutes: 60,
  logRetentionDays: null as number | null,
  folderScanIntervalMinutes: 5,
  checkForUpdates: true,
  auditQuestionText: false,
  auditClientDetails: false,
};

export type SettingValues = typeof SETTING_DEFAULTS;

/** The machine settings from the environment, and every panel setting at its default. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()) {
  const chromaUrl = envValue(env, MACHINE_ENV.chromaUrl) ?? "http://localhost:8000";
  if (!z.url().safeParse(chromaUrl).success) {
    throw new Error(`Invalid ${MACHINE_ENV.chromaUrl}: expected a URL such as http://localhost:8000, got "${chromaUrl}".`);
  }
  const { vectorStore, previousVectorStore, pgvectorUrl, qdrantUrl, weaviateUrl, weaviateGrpcUrl, opensearchUrl } = vectorStoreSettings(env);
  const defaults = SETTING_DEFAULTS;
  const collectionDefaults = {
    distanceMetric: defaults.distanceMetric,
    chunkSize: defaults.chunkSize,
    chunkOverlap: defaults.chunkOverlap,
    retrievalK: defaults.retrievalK,
    retrievalDistanceThreshold: defaults.retrievalDistanceThreshold,
    hybridSearch: defaults.hybridSearch,
    neighbourPassages: defaults.neighbourPassages,
    defaultEmbeddingModel: defaults.defaultEmbeddingModel,
    defaultRerankModel: defaults.defaultRerankModel,
    timeoutMs: defaults.stepTimeoutMs,
  };

  return {
    /** Folder that relative paths resolve against and that stored paths are made relative to. */
    projectRoot: cwd,
    port: envInteger(env, MACHINE_ENV.port, 3010, (value) => value > 0 && value < 65536, "a port number"),
    registryPath: path.resolve(cwd, envValue(env, MACHINE_ENV.registryPath) ?? "data/registry.sqlite"),
    chromaUrl,
    /** The vector database of this server (one per server; RAG_VECTOR_STORE, default chroma). */
    vectorStore,
    /**
     * The database the server is switching away from (RAG_VECTOR_STORE_PREVIOUS), or null. Only read: collections
     * whose active index is still there are searched there until they are rebuilt in `vectorStore`.
     */
    previousVectorStore,
    /** PostgreSQL connection string of the pgvector store (RAG_PGVECTOR_URL); null unless vectorStore or previousVectorStore is pgvector. */
    pgvectorUrl,
    /** Address of the Qdrant store (RAG_QDRANT_URL, its REST API); null unless vectorStore or previousVectorStore is qdrant. */
    qdrantUrl,
    /** Address of the Weaviate store (RAG_WEAVIATE_URL, its REST API); null unless vectorStore or previousVectorStore is weaviate. */
    weaviateUrl,
    /** Address of Weaviate's gRPC API (RAG_WEAVIATE_GRPC_URL, default: the REST host on port 50051); null unless one of the two is weaviate. */
    weaviateGrpcUrl,
    /** Address of the OpenSearch store (RAG_OPENSEARCH_URL); null unless vectorStore or previousVectorStore is opensearch. */
    opensearchUrl,
    embedding: {
      /** Where built-in models are downloaded and cached. */
      cacheDir: path.resolve(cwd, envValue(env, MACHINE_ENV.embeddingCacheDir) ?? "models"),
      /** onnxruntime intra-op threads of the built-in model (0 = automatic: half of the CPUs, 1 to 8). */
      builtinThreads: resolveBuiltinThreads(
        envInteger(env, MACHINE_ENV.builtinThreads, 0, (value) => value >= 0 && value <= 256, "a whole number from 0 (automatic) to 256"),
        availableCpus(),
      ),
    },
    sampleCollectionEnabled: envBoolean(env, MACHINE_ENV.sampleCollection, true),
    /** Every collection's uploaded documents live in `<uploadsDir>/<collection id>`. */
    uploadsDir: path.resolve(cwd, UPLOADS_DIR),
    /**
     * Root of the server folders a collection may read instead of uploads (admins pick a subfolder); null = off.
     * In Docker it is a read-only bind mount.
     */
    sourceFoldersDir: sourceFoldersDir(env, cwd),
    /** Express "trust proxy": which proxies' X-Forwarded-For gives the client address (audit log, login lockout). */
    trustProxy: parseTrustProxy(envValue(env, MACHINE_ENV.trustProxy)),
    readyTimeoutMs: READY_TIMEOUT_MS,

    // ---- Panel settings (src/settings.ts applies the saved values onto these fields, at start and on every save) ----
    /** "" or the server's public address without a trailing slash. */
    publicBaseUrl: defaults.publicBaseUrl,
    requireAccessKey: defaults.requireAccessKey,
    /** The most documents one search request (`files`, a folder counting every document under it) may read: /retrieve, /query and the MCP search tool. */
    maxSearchFiles: defaults.maxSearchFiles,
    /** Model parameters of answer generation; null/undefined = the provider's default (not sent). */
    chat: {
      temperature: undefined as number | undefined,
      maxTokens: undefined as number | undefined,
      maxContextTokens: undefined as number | undefined,
    },
    collectionDefaults,
    chunkSize: collectionDefaults.chunkSize,
    chunkOverlap: collectionDefaults.chunkOverlap,
    retrievalK: collectionDefaults.retrievalK,
    retrievalDistanceThreshold: collectionDefaults.retrievalDistanceThreshold,
    chromaDistanceMetric: collectionDefaults.distanceMetric,
    /** How long each retrieve/query step may take. */
    ragTimeoutMs: collectionDefaults.timeoutMs,
    cleanupRetentionMs: defaults.retiredIndexRetentionMinutes * 60_000,
    /** Longest wait of a retrieve/query in a queue (an embedding model's or a chat service's) before 503. */
    queueTimeoutMs: defaults.queueTimeoutMs,
    maxConcurrentIndexJobs: defaults.maxConcurrentIndexJobs,
    /** rateLimitPerMinute: 0 turns the limiter off; the window is always one minute. */
    rateLimitEnabled: defaults.rateLimitPerMinute > 0,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequestsPerWindow: defaults.rateLimitPerMinute,
    /** null: operational logs (and the audit log) are kept forever. */
    logRetentionDays: defaults.logRetentionDays,
    /** How often collections that read a server folder are checked for changes, in minutes; 0 = never. */
    folderScanIntervalMinutes: defaults.folderScanIntervalMinutes,
    /** Whether admins see a notice in the panel when a newer release exists (the admin's browser asks GitHub). */
    checkForUpdates: defaults.checkForUpdates,
    /** Whether public query/retrieve audit rows keep the question (personal data; off by default). */
    auditQuestionText: defaults.auditQuestionText,
    /** Whether public audit rows keep the end user's address and user agent (personal data; off by default). */
    auditClientDetails: defaults.auditClientDetails,
    uploadMaxFileSizeBytes: defaults.maxUploadFileSizeMb * 1024 * 1024,
  };
}

export type ResolvedConfig = ReturnType<typeof loadConfig>;

/**
 * Settings that moved out of .env and the removed config file, with where they are now. The server and the CLI stop
 * with this list instead of silently ignoring a value someone still relies on (for example requireAccessKey).
 */
const REMOVED_ENV: ReadonlyArray<{ env: string; now: string }> = [
  { env: "RAG_CONFIG_PATH", now: "nothing: there is no config file; settings are in the admin panel (Settings)" },
  { env: "RAG_PUBLIC_BASE_URL", now: "admin panel → Settings → Apps & websites → Public address" },
  { env: "RAG_REQUIRE_ACCESS_KEY", now: "admin panel → Settings → Apps & websites → Public API needs an access key" },
  { env: "RAG_QUEUE_TIMEOUT_MS", now: "admin panel → Settings → Load" },
  { env: "RAG_MAX_CONCURRENT_INDEX_JOBS", now: "admin panel → Settings → Load" },
  { env: "RAG_RATE_LIMIT_PER_MINUTE", now: "admin panel → Settings → Load" },
  { env: "RAG_EMBEDDING_PROVIDER", now: "nothing: new collections use the built-in model unless they name an embedding service" },
  { env: "RAG_EMBEDDING_MODEL", now: "nothing: new collections use the built-in model unless they name an embedding service" },
  { env: "RAG_EMBEDDING_BASE_URL", now: "admin panel → Embedding services" },
  { env: "RAG_EMBEDDING_API_KEY", now: "admin panel → Embedding services" },
  { env: "RAG_EMBEDDING_MAX_PARALLEL_REQUESTS", now: "admin panel → Embedding services (each service's limit)" },
  { env: "RAG_CHAT_BASE_URL", now: "admin panel → Chat services" },
  { env: "RAG_CHAT_MODEL", now: "admin panel → Chat services (choose a service and a model)" },
  { env: "RAG_CHAT_API_KEY", now: "admin panel → Chat services" },
  { env: "RAG_CHAT_MAX_PARALLEL_REQUESTS", now: "admin panel → Chat services (each service's limit)" },
  { env: "RAG_ADMIN_SESSION_SECRET", now: "nothing: the session secret is made at every start" },
];

/** The config file of earlier versions. */
export const REMOVED_CONFIG_FILE = "config/rag.config.yaml";

/**
 * Stops the server or CLI when a removed setting is still set (an empty value counts as unset) or the old config
 * file still exists, naming where each went. Called by main() only, so importing this module never throws for it.
 */
export function assertNoRemovedSettings(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): void {
  const found = REMOVED_ENV.filter((entry) => envValue(env, entry.env) !== undefined)
    .map((entry) => `- ${entry.env}: ${entry.now}`);
  if (existsSync(path.resolve(cwd, REMOVED_CONFIG_FILE))) {
    found.push(`- ${REMOVED_CONFIG_FILE}: settings are in the admin panel (Settings) now; set them there, then delete the file`
      + " (with Docker: the ./config folder and its mount).");
  }
  if (found.length > 0) {
    throw new Error(
      "These settings moved (.env keeps only the machine settings: port, the vector database and its address, "
        + "data and model folders, "
        + `CPU threads, the sample collection):\n${found.join("\n")}`,
    );
  }
}

export const config = loadConfig();
