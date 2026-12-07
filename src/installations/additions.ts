import { INSTALLED_ADDITIONS_KEY, isServerStateStore } from "../collections/types.js";
import { MACHINE_ENV, type ResolvedConfig } from "../config.js";
import {
  isInstallableVectorStoreKind,
  vectorStoreSettingsFor,
  withPgvectorPassword,
  type InstallableVectorStoreKind,
  type VectorStoreSettings,
} from "../vectorstores/settings.js";

/**
 * What was installed while the server ran. The installer writes it to .env, but a process only sees .env again when its
 * container is made anew (`docker compose up -d`); until then, and after a plain restart, the registry remembers it.
 *
 * The entry holds the environment values the process had. The same values at a later start: the container is the same one,
 * so the additions still count. Other values: .env was read again and is the truth, so the additions are dropped.
 */

type InstalledAdditions = {
  env: { vectorStores: string | null; ollamaUrl: string | null };
  vectorStores: InstallableVectorStoreKind[];
  ollamaUrl: string | null;
  pgvectorPassword: string | null;
};

type Log = (message: string) => void;
type AdditionsConfig = Pick<ResolvedConfig, "projectRoot" | "chromaUrl" | "vectorStores" | "ollamaUrl">;

function startedWith(env: NodeJS.ProcessEnv): InstalledAdditions["env"] {
  const value = (name: string) => env[name]?.trim() || null;
  return { vectorStores: value(MACHINE_ENV.vectorStores), ollamaUrl: value(MACHINE_ENV.ollamaUrl) };
}

/** The stored additions; null when there are none (or the entry cannot be read). */
async function readAdditions(registry: unknown): Promise<InstalledAdditions | null> {
  if (!isServerStateStore(registry)) return null;
  const entry = await registry.getServerState(INSTALLED_ADDITIONS_KEY);
  if (!entry) return null;
  try {
    const value = JSON.parse(entry.value) as Partial<InstalledAdditions> | null;
    if (!value || typeof value !== "object" || !value.env) return null;
    const text = (item: unknown) => (typeof item === "string" && item ? item : null);
    return {
      env: { vectorStores: text(value.env.vectorStores), ollamaUrl: text(value.env.ollamaUrl) },
      vectorStores: (Array.isArray(value.vectorStores) ? value.vectorStores : []).filter(isInstallableVectorStoreKind),
      ollamaUrl: text(value.ollamaUrl),
      pgvectorPassword: text(value.pgvectorPassword),
    };
  } catch {
    return null;
  }
}

function sameEnv(left: InstalledAdditions["env"], right: InstalledAdditions["env"]): boolean {
  return left.vectorStores === right.vectorStores && left.ollamaUrl === right.ollamaUrl;
}

/** Remembers something installed now, next to what this environment had added before. */
export async function rememberInstalled(
  registry: unknown,
  env: NodeJS.ProcessEnv,
  added: { vectorStore?: InstallableVectorStoreKind; pgvectorPassword?: string; ollamaUrl?: string },
): Promise<void> {
  if (!isServerStateStore(registry)) return;
  const current = startedWith(env);
  const stored = await readAdditions(registry);
  const base = stored && sameEnv(stored.env, current) ? stored : { env: current, vectorStores: [], ollamaUrl: null, pgvectorPassword: null };
  const next: InstalledAdditions = {
    env: current,
    vectorStores: [...new Set([...base.vectorStores, ...(added.vectorStore ? [added.vectorStore] : [])])],
    ollamaUrl: added.ollamaUrl ?? base.ollamaUrl,
    pgvectorPassword: added.pgvectorPassword ?? base.pgvectorPassword,
  };
  await registry.setServerState(INSTALLED_ADDITIONS_KEY, JSON.stringify(next), "system");
}

/**
 * Completes the config of a starting process (the server, `npm run index`) before its vector store resolver is made:
 * - the additions, when this is still the environment they were installed in (`keepOutdated`: the CLI may run with another
 *   environment than the server, so only the server drops outdated ones);
 * - an update of an old install: no database is named (RAG_VECTOR_STORES=none, the new docker-compose.yml's default), but
 *   collections or indexes are in some. Those are used at once; the server also has them written to .env
 *   (InstallationService.reconcile).
 */
export async function applyInstalledAdditions(input: {
  registry: unknown;
  runtimeConfig: AdditionsConfig;
  env?: NodeJS.ProcessEnv;
  keepOutdated?: boolean;
  log?: Log;
}): Promise<void> {
  const { registry, runtimeConfig } = input;
  const env = input.env ?? process.env;
  const log = input.log ?? (() => {});
  const noneNamed = runtimeConfig.vectorStores.length === 0;
  const stored = await readAdditions(registry);
  const additions = stored && sameEnv(stored.env, startedWith(env)) ? stored : null;

  const use = (kinds: readonly string[], why: string) => {
    for (const kind of kinds) {
      if (!isInstallableVectorStoreKind(kind) || runtimeConfig.vectorStores.some((store) => store.id === kind)) continue;
      let settings: VectorStoreSettings;
      try {
        settings = withPgvectorPassword(
          vectorStoreSettingsFor(kind, env, runtimeConfig.projectRoot, runtimeConfig.chromaUrl),
          additions?.pgvectorPassword,
        );
      } catch (error) {
        // An address that is missing must not stop the start: the store is then reported as not installed.
        log(`The vector store "${kind}" cannot be used: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      runtimeConfig.vectorStores = [...runtimeConfig.vectorStores, settings];
      log(`Using the vector store "${kind}": ${why}.`);
    }
  };

  if (additions) {
    use(additions.vectorStores, "installed from the admin panel");
    if (additions.ollamaUrl) runtimeConfig.ollamaUrl = additions.ollamaUrl;
  } else if (stored && !input.keepOutdated && isServerStateStore(registry)) {
    await registry.setServerState(INSTALLED_ADDITIONS_KEY, "null", "system");
  }

  if (noneNamed) {
    const inUse = (registry as { listVectorStoresInUse?(): string[] } | undefined)?.listVectorStoresInUse?.() ?? [];
    use(inUse, "collections are in it, but RAG_VECTOR_STORES names no database");
  }
}
