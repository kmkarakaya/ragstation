import { ollamaEndpoints } from "../embeddings/ollama.js";
import { CONTAINER_VECTOR_STORES, OLLAMA_DOCKER_URL, OLLAMA_HOST_URL } from "../installer/protocol.js";
import { MACHINE_ENV } from "../config.js";
import { isComposeVectorStore, LEGACY_VECTOR_STORE_ID, type InstallableVectorStoreKind, type VectorStoreSettings } from "../vectorstores/settings.js";
import { ollamaWhere } from "./ollamaPull.js";
import type { OllamaPlace } from "./types.js";

/** What to do by hand when there is no installer helper: the lines of .env and the command. */
export type ManualInstallation = { env: string[]; command: string };

/**
 * The .env lines that keep what is installed and add what is wanted (nothing named and nothing installed: the recommended
 * database). Never a secret: a password is a placeholder to replace.
 */
export function manualInstallation(
  installed: { vectorStores: readonly VectorStoreSettings[]; ollamaUrl: string | null },
  wanted: { vectorStores?: readonly InstallableVectorStoreKind[]; ollama?: OllamaPlace } = {},
): ManualInstallation {
  const nothing = installed.vectorStores.length === 0 && !wanted.vectorStores?.length && !wanted.ollama;
  const stores = wanted.vectorStores?.length ? wanted.vectorStores : nothing ? [LEGACY_VECTOR_STORE_ID] : [];
  const listed = [...new Set([...installed.vectorStores.map((store) => store.id), ...stores])];
  const profiles = [...new Set([
    ...installed.vectorStores.filter(isComposeVectorStore).map((store) => store.id),
    ...stores.filter((store) => (CONTAINER_VECTOR_STORES as readonly string[]).includes(store)),
    ...(wanted.ollama === "docker" || ollamaWhere(installed.ollamaUrl) === "docker" ? ["ollama"] : []),
  ])];
  const env: string[] = [];
  if (listed.length > 0) env.push(`${MACHINE_ENV.vectorStores}=${listed.join(",")}`);
  if (profiles.length > 0) env.push(`COMPOSE_PROFILES=${profiles.join(",")}`);
  if (stores.includes("pgvector")) env.push("PGVECTOR_PASSWORD=<a long password of letters and digits>");
  if (wanted.ollama) env.push(`${MACHINE_ENV.ollamaUrl}=${wanted.ollama === "docker" ? OLLAMA_DOCKER_URL : OLLAMA_HOST_URL}`);
  else if (installed.ollamaUrl) env.push(`${MACHINE_ENV.ollamaUrl}=${ollamaEndpoints(installed.ollamaUrl).baseUrl}`);
  return { env, command: "docker compose up -d" };
}
