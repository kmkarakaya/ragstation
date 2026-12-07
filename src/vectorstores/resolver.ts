import { isVectorStoreError, VectorStoreError } from "./errors.js";
import {
  LEGACY_VECTOR_STORE_ID,
  redactSecretsInText,
  VECTOR_STORE_LABELS,
  vectorStoreLocation,
  type VectorStoreSettings,
} from "./settings.js";
import type {
  CreateIndexSpec,
  VectorStore,
  VectorStoreCallOptions,
  VectorStoreKind,
  VectorStoreLimits,
  VectorStoreListedChunk,
  VectorStoreResolver,
} from "./types.js";

/**
 * The installed vector stores (RAG_VECTOR_STORES, and the ones installed while the server runs): one resolver per
 * process, created by src/server.ts and src/index.ts and injected everywhere (app, job runner, build, cleanup). A store's adapter and its database client are created on
 * its first use and kept; a store that is not installed is never loaded. Client modules are imported one at a time:
 * some (Milvus's CommonJS SDK, Weaviate's gRPC stack) fail when loaded while another one is still loading.
 */

/** What the API and readiness report about an installed store (never a secret). */
export type InstalledVectorStoreInfo = {
  id: string;
  kind: VectorStoreKind;
  label: string;
  /** The store's address with secrets redacted (a folder for LanceDB); null when it has none (in memory). */
  location: string | null;
};

/** The resolver the server uses: lookup by id, the installed list with descriptions, and shutdown. */
export interface InstalledVectorStores extends VectorStoreResolver {
  /** Every installed store's description, in the configured order. */
  describe(): InstalledVectorStoreInfo[];
  /** Closes the clients of the stores that were loaded. */
  close(): Promise<void>;
}

/**
 * The resolver that can take a store installed while the server runs: everyone who holds it sees the store at once (no
 * restart, which would sign everyone out).
 */
export interface ExtendableVectorStores extends InstalledVectorStores {
  /** A store that is not installed (not listed), to try its connection first; the caller closes it. */
  connect(settings: VectorStoreSettings): VectorStore;
  /** Installs a store. One with this id that is there already is kept: false. */
  add(settings: VectorStoreSettings): boolean;
}

export function isExtendableVectorStores(resolver: VectorStoreResolver): resolver is ExtendableVectorStores {
  const candidate = resolver as Partial<ExtendableVectorStores>;
  return typeof candidate.add === "function" && typeof candidate.connect === "function";
}

/** Creates one store's adapter from its settings; may import its client module (called one at a time). */
export type VectorStoreFactory = (settings: VectorStoreSettings) => VectorStore | Promise<VectorStore>;
export type VectorStoreFactories = Partial<Record<VectorStoreKind, VectorStoreFactory>>;

function settingsOf<K extends VectorStoreKind>(settings: VectorStoreSettings, kind: K): Extract<VectorStoreSettings, { kind: K }> {
  if (settings.kind !== kind) throw new Error(`Vector store ${settings.id} is a ${settings.kind} store, not ${kind}.`);
  return settings as Extract<VectorStoreSettings, { kind: K }>;
}

/** The adapters, each imported only when its store is first used. */
export const DEFAULT_VECTOR_STORE_FACTORIES: Record<VectorStoreKind, VectorStoreFactory> = {
  async chroma(settings) {
    const { url, id } = settingsOf(settings, "chroma");
    return (await import("./chroma.js")).createChromaVectorStore({ url, id });
  },
  async qdrant(settings) {
    const { url, apiKey, id } = settingsOf(settings, "qdrant");
    return (await import("./qdrant.js")).createQdrantVectorStore({ url, id, ...(apiKey ? { apiKey } : {}) });
  },
  async pgvector(settings) {
    const { connectionString, id } = settingsOf(settings, "pgvector");
    return (await import("./pgvector.js")).createPgvectorVectorStore({ connectionString, id });
  },
  async weaviate(settings) {
    const { url, grpcUrl, id } = settingsOf(settings, "weaviate");
    return (await import("./weaviate.js")).createWeaviateVectorStore({ url, id, ...(grpcUrl ? { grpcUrl } : {}) });
  },
  async milvus(settings) {
    const { address, token, id } = settingsOf(settings, "milvus");
    const milvus = await import("./milvus.js");
    // The SDK itself loads on first use; load it here, inside the one-at-a-time section.
    await milvus.loadMilvusSdk();
    return milvus.createMilvusVectorStore({ address, id, ...(token ? { token } : {}) });
  },
  async lancedb(settings) {
    const { uri, id } = settingsOf(settings, "lancedb");
    return (await import("./lancedb.js")).createLanceDbVectorStore({ uri, id });
  },
  async memory(settings) {
    return (await import("./memory.js")).createMemoryVectorStore({ id: settings.id });
  },
};

/**
 * Sizes valid for every adapter (the smallest of each), used until a store's adapter is loaded: callers slice their
 * work by `limits`, and smaller slices are always accepted.
 */
const LIMITS_BEFORE_LOAD: VectorStoreLimits = { maxWriteBatch: 128, maxIdsPerGet: 128, maxScanPage: 1000, maxTopK: 1000 };

/** Client modules load one at a time, across every resolver of the process. */
let loadChain: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const run = loadChain.then(task, task);
  loadChain = run.catch(() => undefined);
  return run;
}

/**
 * A store client's error may echo its address (Chroma's "Could not connect to Chroma at <url>", Milvus's address): the
 * message and stack of every error that leaves an adapter are redacted, so job errors, API answers and logs never carry
 * the store's password, key or token.
 */
function withoutSecrets(error: unknown, settings: VectorStoreSettings): unknown {
  if (!(error instanceof Error)) return error;
  const message = redactSecretsInText(error.message, [settings]);
  if (message !== error.message) error.message = message;
  if (typeof error.stack === "string") {
    const stack = redactSecretsInText(error.stack, [settings]);
    if (stack !== error.stack) error.stack = stack;
  }
  return error;
}

/**
 * A store whose adapter is created on its first call. `kind`, `id` and `label` are known from the settings; every
 * call waits for the adapter, then runs on it. A failed load is retried on the next call.
 */
class LazyVectorStore implements VectorStore {
  readonly kind: VectorStoreKind;
  readonly id: string;
  readonly label: string;
  private loaded: VectorStore | null = null;
  private loading: Promise<VectorStore> | null = null;

  constructor(private readonly settings: VectorStoreSettings, private readonly factory: VectorStoreFactory) {
    this.kind = settings.kind;
    this.id = settings.id;
    this.label = settings.label;
  }

  get limits(): VectorStoreLimits {
    return this.loaded?.limits ?? LIMITS_BEFORE_LOAD;
  }

  /** The adapter, once it was created (null before the first call). */
  get adapter(): VectorStore | null {
    return this.loaded;
  }

  load(): Promise<VectorStore> {
    if (this.loaded) return Promise.resolve(this.loaded);
    this.loading ??= oneAtATime(async () => this.factory(this.settings)).then(
      (store) => {
        this.loaded = store;
        return store;
      },
      (error: unknown) => {
        this.loading = null;
        if (isVectorStoreError(error)) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new VectorStoreError("unknown", `The ${this.label} client could not be loaded: ${message}`, { storeId: this.id, cause: error });
      },
    );
    return this.loading;
  }

  /** One call on the adapter (loaded first); a failure leaves with the store's secrets redacted. */
  private async call<T>(run: (store: VectorStore) => Promise<T>): Promise<T> {
    try {
      return await run(await this.load());
    } catch (error) {
      throw withoutSecrets(error, this.settings);
    }
  }

  ping(options?: VectorStoreCallOptions) {
    return this.call((store) => store.ping(options));
  }

  createIndex(spec: CreateIndexSpec, options?: VectorStoreCallOptions) {
    return this.call((store) => store.createIndex(spec, options));
  }

  dropIndex(name: string, options?: VectorStoreCallOptions) {
    return this.call((store) => store.dropIndex(name, options));
  }

  hasIndex(name: string, options?: VectorStoreCallOptions) {
    return this.call((store) => store.hasIndex(name, options));
  }

  count(name: string, options?: VectorStoreCallOptions) {
    return this.call((store) => store.count(name, options));
  }

  upsert(name: string, chunks: Parameters<VectorStore["upsert"]>[1], options?: VectorStoreCallOptions) {
    return this.call((store) => store.upsert(name, chunks, options));
  }

  query(name: string, vector: number[], topK: number, options?: VectorStoreCallOptions) {
    return this.call((store) => store.query(name, vector, topK, options));
  }

  scan(name: string, options?: VectorStoreCallOptions & { pageSize?: number }): AsyncIterable<VectorStoreListedChunk[]> {
    const load = () => this.load();
    const settings = this.settings;
    return {
      async *[Symbol.asyncIterator]() {
        try {
          yield* (await load()).scan(name, options);
        } catch (error) {
          throw withoutSecrets(error, settings);
        }
      },
    };
  }

  getByIds(name: string, ids: string[], options?: VectorStoreCallOptions) {
    return this.call((store) => store.getByIds(name, ids, options));
  }

  deleteWhereEquals(name: string, field: string, value: string, options?: VectorStoreCallOptions) {
    return this.call((store) => store.deleteWhereEquals(name, field, value, options));
  }

  /** Nothing to do for a store without `finalize`. */
  finalize(name: string, options?: VectorStoreCallOptions) {
    return this.call(async (store) => { await store.finalize?.(name, options); });
  }

  async close() {
    const store = this.loaded;
    this.loaded = null;
    this.loading = null;
    await store?.close?.();
  }

  describe(): InstalledVectorStoreInfo {
    return { id: this.id, kind: this.kind, label: this.label, location: vectorStoreLocation(this.settings) };
  }
}

function notInstalled(storeId: string, installed: string[]): VectorStoreError {
  return new VectorStoreError(
    "not_configured",
    `Vector store "${storeId}" is not installed on this server (installed: ${installed.join(", ") || "none"}). An admin installs it in the admin panel (Settings).`,
    { storeId },
  );
}

/**
 * The resolver of the stores in `runtimeConfig.vectorStores`; `factories` replace adapters by kind (tests). A store
 * added later is put into `runtimeConfig.vectorStores` too: its secrets are redacted from there.
 */
export function createVectorStoreResolver(
  runtimeConfig: { vectorStores?: VectorStoreSettings[]; chromaUrl?: string },
  factories: VectorStoreFactories = {},
): ExtendableVectorStores {
  const configured: VectorStoreSettings[] = runtimeConfig.vectorStores
    ?? [{ id: LEGACY_VECTOR_STORE_ID, kind: "chroma", label: VECTOR_STORE_LABELS.chroma, url: runtimeConfig.chromaUrl ?? "http://localhost:8000" }];
  const stores = new Map<string, LazyVectorStore>();
  const create = (entry: VectorStoreSettings): LazyVectorStore => {
    // runtimeConfig.chromaUrl stays the one source of Chroma's address (a copied config may change it).
    const settings: VectorStoreSettings = entry.kind === "chroma" && runtimeConfig.chromaUrl
      ? { ...entry, url: runtimeConfig.chromaUrl }
      : entry;
    return new LazyVectorStore(settings, factories[settings.kind] ?? DEFAULT_VECTOR_STORE_FACTORIES[settings.kind]);
  };
  for (const entry of configured) if (!stores.has(entry.id)) stores.set(entry.id, create(entry));
  return {
    get(storeId) {
      const store = stores.get(storeId);
      if (!store) throw notInstalled(storeId, [...stores.keys()]);
      return store;
    },
    list: () => [...stores.values()],
    describe: () => [...stores.values()].map((store) => store.describe()),
    connect: create,
    add(settings) {
      if (stores.has(settings.id)) return false;
      stores.set(settings.id, create(settings));
      const listed = runtimeConfig.vectorStores ?? configured;
      // A new array: copies of the config made before keep their own list.
      if (!listed.some((entry) => entry.id === settings.id)) runtimeConfig.vectorStores = [...listed, settings];
      return true;
    },
    async close() {
      await Promise.allSettled([...stores.values()].map((store) => store.close()));
    },
  };
}

/**
 * A resolver over stores that already exist (tests, tools): no lazy loading. Labels default to the kind's label,
 * suffixed with the id when several stores share a kind.
 */
export function createStaticVectorStoreResolver(
  input: VectorStore[],
  options: { labels?: Record<string, string> } = {},
): InstalledVectorStores {
  const stores = new Map<string, VectorStore>();
  for (const store of input) if (!stores.has(store.id)) stores.set(store.id, store);
  const sharedKind = (store: VectorStore) => input.filter((other) => other.kind === store.kind).length > 1;
  const labelOf = (store: VectorStore) => options.labels?.[store.id]
    ?? (sharedKind(store) ? `${VECTOR_STORE_LABELS[store.kind]} (${store.id})` : VECTOR_STORE_LABELS[store.kind]);
  return {
    get(storeId) {
      const store = stores.get(storeId);
      if (!store) throw notInstalled(storeId, [...stores.keys()]);
      return store;
    },
    list: () => [...stores.values()],
    describe: () => [...stores.values()].map((store) => ({ id: store.id, kind: store.kind, label: labelOf(store), location: null })),
    async close() {
      await Promise.allSettled([...stores.values()].map((store) => store.close?.()));
    },
  };
}

/** The descriptions of a resolver's stores (a plain VectorStoreResolver gets its kinds' labels and no location). */
export function describeVectorStores(resolver: VectorStoreResolver): InstalledVectorStoreInfo[] {
  const describe = (resolver as Partial<InstalledVectorStores>).describe;
  if (typeof describe === "function") return describe.call(resolver);
  return resolver.list().map((store) => ({ id: store.id, kind: store.kind, label: VECTOR_STORE_LABELS[store.kind], location: null }));
}

/** The description of one installed store, or null when it is not installed. */
export function describeVectorStore(resolver: VectorStoreResolver, storeId: string): InstalledVectorStoreInfo | null {
  return describeVectorStores(resolver).find((store) => store.id === storeId) ?? null;
}

/** Whether the store is installed (no exception). */
export function isVectorStoreInstalled(resolver: VectorStoreResolver, storeId: string): boolean {
  return resolver.list().some((store) => store.id === storeId);
}

/** The store new collections get when they name none: the first installed one; null while there is none. */
export function defaultVectorStoreId(resolver: VectorStoreResolver): string | null {
  return resolver.list()[0]?.id ?? null;
}

/**
 * One resolver per runtime config, for callers that were given none (tests and tools that build an app or a job
 * without one). The server and the CLI create theirs explicitly and inject it.
 */
const fallbackResolvers = new WeakMap<object, InstalledVectorStores>();
export function vectorStoresFor(
  runtimeConfig: { vectorStores?: VectorStoreSettings[]; chromaUrl?: string },
  given?: VectorStoreResolver,
): VectorStoreResolver {
  if (given) return given;
  let resolver = fallbackResolvers.get(runtimeConfig);
  if (!resolver) {
    resolver = createVectorStoreResolver(runtimeConfig);
    fallbackResolvers.set(runtimeConfig, resolver);
  }
  return resolver;
}
