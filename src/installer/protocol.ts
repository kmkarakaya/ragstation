/**
 * The contract between the backend and the installer helper (src/installer/main.ts), the small container that may talk
 * to Docker. They speak HTTP over a unix socket in a volume only the two of them mount; the helper has no network.
 * It can do one thing: install a target of this fixed list. It removes nothing and runs no other command.
 */

/** Databases that run in a container of their own; each is a service and a profile of the same name in docker-compose.yml. */
export const CONTAINER_VECTOR_STORES = ["chroma", "qdrant", "pgvector", "weaviate", "milvus"] as const;

/** `lancedb` runs inside the backend and `ollama-host` is an Ollama on this computer: both only write .env. */
export const INSTALL_TARGETS = [...CONTAINER_VECTOR_STORES, "lancedb", "ollama", "ollama-host"] as const;
export type InstallTarget = (typeof INSTALL_TARGETS)[number];

export function isInstallTarget(value: unknown): value is InstallTarget {
  return typeof value === "string" && (INSTALL_TARGETS as readonly string[]).includes(value);
}

export type InstallErrorCode = "no_space" | "network" | "docker" | "env_file" | "failed";

/** One line (NDJSON) of the answer to POST /install; the last one is `done` or `error`. */
export type InstallEvent =
  | { type: "progress"; phase: "downloading" | "starting"; percent: number | null; doneBytes?: number; totalBytes?: number }
  /** `env`: the values the backend needs now and would otherwise only read from .env at its next start. */
  | { type: "done"; env: { PGVECTOR_PASSWORD?: string; RAG_OLLAMA_URL?: string } }
  | { type: "error"; code: InstallErrorCode; message: string };

/** GET /status */
export type InstallerStatus = {
  ok: true;
  /** The compose project the helper installs into. */
  project: string;
  /** The target being installed now. */
  running: InstallTarget | null;
  /** COMPOSE_PROFILES and RAG_VECTOR_STORES as .env has them now. */
  composeProfiles: string[];
  vectorStores: string[];
};

/** The addresses the helper writes to RAG_OLLAMA_URL: the `ollama` service, or an Ollama on this computer. */
export const OLLAMA_DOCKER_URL = "http://ollama:11434/v1";
export const OLLAMA_HOST_URL = "http://host.docker.internal:11434/v1";
