import { randomUUID } from "node:crypto";
import { loadChatCatalog } from "../chatCatalog.js";
import type { RequestContext } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { isBuiltinModelCached, prepareBuiltinModel, type BuiltinModelLoader } from "../embeddings/builtin.js";
import { loadEmbeddingCatalog } from "../embeddings/catalog.js";
import { getBuiltinEmbeddingModelSpec } from "../embeddings/models.js";
import { listOllamaModels, ollamaEndpoints, ollamaModelKey } from "../embeddings/ollama.js";
import { HttpError } from "../http/errors.js";
import { OLLAMA_DOCKER_URL, OLLAMA_HOST_URL, type InstallTarget } from "../installer/protocol.js";
import { errorText } from "../observability/errorText.js";
import { emitOperationalLog, type OperationalLogSink } from "../observability/logger.js";
import { clearProviderStatusCache } from "../providers/openaiCompatible.js";
import { loadVectorStoreCatalog } from "../vectorstores/catalog.js";
import { isVectorStoreError } from "../vectorstores/errors.js";
import { isExtendableVectorStores, isVectorStoreInstalled } from "../vectorstores/resolver.js";
import {
  isComposeVectorStore,
  isInstallableVectorStoreKind,
  redactSecretsInText,
  VECTOR_STORE_LABELS,
  vectorStoreSettingsFor,
  withPgvectorPassword,
  type InstallableVectorStoreKind,
  type VectorStoreSettings,
} from "../vectorstores/settings.js";
import type { VectorStoreResolver } from "../vectorstores/types.js";
import { rememberInstalled } from "./additions.js";
import { describeInstallationError, InstallationStepError, isCertificateError } from "./errors.js";
import { createInstallerClient, type InstalledEnv, type InstallerClient } from "./installerClient.js";
import { manualInstallation, type ManualInstallation } from "./manual.js";
import { ollamaAnswers, ollamaWhere, pullOllamaModel } from "./ollamaPull.js";
import type { Installation, InstallationItem, InstallationRequest } from "./types.js";
import type { LocalModelService } from "../localModels/service.js";
import { isModelCached } from "../embeddings/builtin.js";
import { forgetRerankModel, isRerankModelInstalled, prepareRerankModel, rerankModelState, type RerankModelLoader } from "../reranking/builtinReranker.js";
import { loadRerankerCatalog } from "../reranking/catalog.js";
import { getBuiltinRerankModelSpec, isCatalogRerankModel } from "../reranking/models.js";

/**
 * Installs the databases and models an admin chose, and nothing else: databases and an Ollama container through the
 * installer helper (src/installer/), a built-in embedding model through its own loader, the other models through Ollama's
 * pull. One installation at a time, its items one after the other; its progress is in memory, and what it installed is
 * used at once, without a restart.
 */

export type InstallerAvailability = { available: true } | { available: false; reason: string; manual: ManualInstallation };

export type InstallationTimings = {
  /** How long a database or Ollama may take until it answers after its container started. */
  readyTimeoutMs: number;
  retryIntervalMs: number;
  /** A built-in model's download without any progress for this long has failed. */
  modelIdleTimeoutMs: number;
  /** How long a quick look at an Ollama may take. */
  ollamaCheckTimeoutMs: number;
  /** How long reconcile waits for the helper, which starts at the same time as the server. */
  helperStartTimeoutMs: number;
};

const DEFAULT_TIMINGS: InstallationTimings = {
  readyTimeoutMs: 3 * 60_000,
  retryIntervalMs: 1_000,
  modelIdleTimeoutMs: 10 * 60_000,
  ollamaCheckTimeoutMs: 1_500,
  helperStartTimeoutMs: 60_000,
};

const PING_TIMEOUT_MS = 5_000;
const MB = 1024 * 1024;

export type InstallationServiceDeps = {
  runtimeConfig: ResolvedConfig;
  /** The server's resolver: a database that answers is added to it. */
  vectorStores: VectorStoreResolver;
  /** Remembers what was installed (its server state); without one, only this process knows it. */
  registry?: unknown;
  /** The environment the process started with (the addresses of every database are in it). */
  env?: NodeJS.ProcessEnv;
  /** The installer helper; default: the one at RAG_INSTALLER_SOCKET, null without it. */
  installer?: InstallerClient | null;
  builtinModelLoader?: BuiltinModelLoader;
  /** Adds the rerankers of the catalog that do not come with RAGStation (as Retrieval models does). */
  localModels?: Pick<LocalModelService, "add" | "retry" | "list">;
  /** Loads the reranker that comes with RAGStation (tests replace it). */
  rerankModelLoader?: RerankModelLoader;
  /** An Ollama on this computer. */
  ollamaHostUrl?: string;
  logEvent?: OperationalLogSink;
  log?: (message: string) => void;
  timings?: Partial<InstallationTimings>;
};

/** Makes the Ollama of RAG_OLLAMA_URL a service of the tenant (once), so that a model installed into it can be chosen. */
export type OllamaServiceHook = (kind: "embedding" | "chat", context: RequestContext) => Promise<unknown>;

export type InstallationService = ReturnType<typeof createInstallationService>;

type Step = { item: InstallationItem; needsOllama: boolean; run: () => Promise<void> };

export function createInstallationService(deps: InstallationServiceDeps) {
  const { runtimeConfig, vectorStores } = deps;
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((message: string) => console.log(message));
  const timings = { ...DEFAULT_TIMINGS, ...deps.timings };
  const installer = deps.installer !== undefined
    ? deps.installer
    : runtimeConfig.installerSocket ? createInstallerClient(runtimeConfig.installerSocket) : null;
  const ollamaHostUrl = deps.ollamaHostUrl ?? OLLAMA_HOST_URL;
  const closed = new AbortController();

  let current: Installation | null = null;
  /** A request is being checked: a second one must not start beside it. */
  let checking = false;
  let finished: Promise<void> = Promise.resolve();

  const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
  const redact = (text: string) => redactSecretsInText(text, runtimeConfig.vectorStores);

  // ---- The helper ----

  async function installerAvailability(wanted?: Parameters<typeof manualInstallation>[1]): Promise<InstallerAvailability> {
    let reason: string;
    if (!installer) {
      reason = "This server runs without the installer helper (RAG_INSTALLER_SOCKET is not set), so it cannot start containers.";
    } else {
      try {
        await installer.status();
        return { available: true };
      } catch (error) {
        reason = `The installer helper does not answer (${error instanceof Error ? error.message : String(error)}). Look at \`docker compose logs installer\`.`;
      }
    }
    return { available: false, reason, manual: manualInstallation(runtimeConfig, wanted) };
  }

  // The helper takes one target at a time: an installation waits for the update of an old install, and the other way round.
  let helperQueue: Promise<unknown> = Promise.resolve();
  function installWithHelper(target: InstallTarget, onProgress: Parameters<InstallerClient["install"]>[1]): Promise<InstalledEnv> {
    const run = helperQueue.then(() => {
      if (!installer) throw new InstallationStepError("installer", "This server runs without the installer helper.");
      return installer.install(target, onProgress, closed.signal);
    });
    helperQueue = run.catch(() => undefined);
    return run;
  }

  // ---- The steps ----

  function reportHelperProgress(item: InstallationItem): Parameters<InstallerClient["install"]>[1] {
    return (event) => {
      item.status = event.phase;
      item.percent = event.percent;
      if (event.doneBytes !== undefined) item.doneBytes = event.doneBytes;
      if (event.totalBytes !== undefined) item.totalBytes = event.totalBytes;
    };
  }

  function storeSettings(kind: InstallableVectorStoreKind, installed: InstalledEnv = {}): VectorStoreSettings {
    const settings = vectorStoreSettingsFor(kind, env, runtimeConfig.projectRoot, runtimeConfig.chromaUrl);
    return withPgvectorPassword(settings, installed.PGVECTOR_PASSWORD);
  }

  /** Waits until the database answers, before anyone else sees it. */
  async function waitForStore(settings: VectorStoreSettings): Promise<void> {
    if (!isExtendableVectorStores(vectorStores)) throw new Error("This server cannot take a database while it runs.");
    const deadline = Date.now() + timings.readyTimeoutMs;
    const store = vectorStores.connect(settings);
    try {
      for (;;) {
        try {
          await store.ping({ timeoutMs: PING_TIMEOUT_MS });
          return;
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (isVectorStoreError(error, "unauthorized")) {
            throw new InstallationStepError(
              "failed",
              `${settings.label} refused the password: ${reason}`,
              "Its data is from an earlier install with another password. Put that password into .env, then run `docker compose up -d`.",
            );
          }
          if (closed.signal.aborted || Date.now() >= deadline) {
            throw new InstallationStepError(
              "timeout",
              `${settings.label} was started, but it does not answer: ${reason}`,
              `It may only need more time or memory: look at \`docker compose logs ${settings.kind}\`, then try again.`,
            );
          }
        }
        await sleep(timings.retryIntervalMs);
      }
    } finally {
      await store.close?.().catch(() => {});
    }
  }

  async function installStore(item: InstallationItem, kind: InstallableVectorStoreKind): Promise<void> {
    // Its address first: without one the download would be for nothing.
    let settings = storeSettings(kind);
    let installed: InstalledEnv = {};
    // LanceDB runs inside this server: without a helper it works too, only .env does not name it.
    if (installer || kind !== "lancedb") {
      item.status = "downloading";
      installed = await installWithHelper(kind, reportHelperProgress(item));
      settings = storeSettings(kind, installed);
    }
    item.status = "starting";
    item.percent = null;
    await waitForStore(settings);
    if (isExtendableVectorStores(vectorStores)) vectorStores.add(settings);
    await rememberInstalled(deps.registry, env, { vectorStore: kind, pgvectorPassword: installed.PGVECTOR_PASSWORD });
  }

  async function waitForOllama(url: string, container: boolean): Promise<void> {
    const deadline = Date.now() + (container ? timings.readyTimeoutMs : timings.ollamaCheckTimeoutMs);
    for (;;) {
      if (await ollamaAnswers(url, timings.ollamaCheckTimeoutMs)) return;
      if (closed.signal.aborted || Date.now() >= deadline) break;
      await sleep(timings.retryIntervalMs);
    }
    const { rootUrl } = ollamaEndpoints(url);
    throw container
      ? new InstallationStepError("timeout", `Ollama was started, but it does not answer at ${rootUrl}.`, "Look at `docker compose logs ollama`, then try again.")
      : new InstallationStepError(
        "network",
        `No Ollama answers at ${rootUrl}.`,
        "Start Ollama on that computer and let it accept connections from containers (on Linux: OLLAMA_HOST=0.0.0.0), then try again; "
          + "or choose Ollama in Docker.",
      );
  }

  async function installOllama(item: InstallationItem, place: InstallationRequest["ollama"]): Promise<void> {
    const configured = runtimeConfig.ollamaUrl;
    const where = configured ? ollamaWhere(configured) : place;
    if (configured && await ollamaAnswers(configured, timings.ollamaCheckTimeoutMs)) return;

    if (where === "docker" && (installer || !configured)) {
      item.status = "downloading";
      const installed = await installWithHelper("ollama", reportHelperProgress(item));
      item.status = "starting";
      item.percent = null;
      const url = installed.RAG_OLLAMA_URL ?? OLLAMA_DOCKER_URL;
      await waitForOllama(url, true);
      await useOllama(url);
      return;
    }

    item.status = "starting";
    const url = configured ?? ollamaHostUrl;
    await waitForOllama(url, false);
    if (configured) return;
    const installed: InstalledEnv = installer ? await installWithHelper("ollama-host", () => {}) : {};
    await useOllama(installed.RAG_OLLAMA_URL ?? url);
  }

  async function useOllama(url: string): Promise<void> {
    runtimeConfig.ollamaUrl = url;
    await rememberInstalled(deps.registry, env, { ollamaUrl: url });
  }

  async function pullModel(item: InstallationItem, model: string): Promise<void> {
    const url = runtimeConfig.ollamaUrl!;
    const listing = await listOllamaModels(url, { timeoutMs: PING_TIMEOUT_MS });
    if (listing.models.map(ollamaModelKey).includes(ollamaModelKey(model))) return;
    item.status = "downloading";
    try {
      await pullOllamaModel(url, model, {
        signal: closed.signal,
        onProgress: ({ percent, doneBytes, totalBytes }) => Object.assign(item, { percent, doneBytes, totalBytes }),
      });
    } catch (error) {
      if (ollamaWhere(url) !== "host" || !isCertificateError(error)) throw error;
      throw new InstallationStepError(
        "tls_inspection",
        errorText(error),
        "A proxy of your network re-signs the connection (TLS inspection) and the Ollama on this computer does not trust its certificate. "
          + "Add the certificate to this computer's trusted certificates, restart Ollama and try again.",
      );
    }
    // The model lists of the services are kept for half a minute: the next check must see the new model.
    clearProviderStatusCache();
  }

  async function downloadBuiltinModel(item: InstallationItem, model: string): Promise<void> {
    const { cacheDir, builtinThreads } = runtimeConfig.embedding;
    if (isBuiltinModelCached(model, cacheDir)) return;
    item.status = "downloading";
    const expectedBytes = (getBuiltinEmbeddingModelSpec(model)?.approxDownloadMb ?? 0) * MB;
    const files = new Map<string, { loaded: number; total: number }>();
    const stalled = new AbortController();
    const stop = () => stalled.abort();
    let idle = setTimeout(stop, timings.modelIdleTimeoutMs);
    closed.signal.addEventListener("abort", stop, { once: true });
    try {
      await prepareBuiltinModel(model, cacheDir, {
        loader: deps.builtinModelLoader,
        threads: builtinThreads,
        signal: stalled.signal,
        onProgress: ({ file, loaded, total }) => {
          clearTimeout(idle);
          idle = setTimeout(stop, timings.modelIdleTimeoutMs);
          files.set(file, { loaded, total });
          const sum = (key: "loaded" | "total") => [...files.values()].reduce((bytes, entry) => bytes + entry[key], 0);
          // The small files come first: the model's known size keeps the bar from being full after them.
          const totalBytes = Math.max(sum("total"), expectedBytes);
          Object.assign(item, { doneBytes: sum("loaded"), totalBytes, percent: Math.floor((sum("loaded") / totalBytes) * 100) });
        },
      });
    } catch (error) {
      if (stalled.signal.aborted && !closed.signal.aborted) {
        throw new InstallationStepError("timeout", `The download of ${model} made no progress for ${Math.round(timings.modelIdleTimeoutMs / 60_000)} minutes.`);
      }
      throw error;
    } finally {
      clearTimeout(idle);
      closed.signal.removeEventListener("abort", stop);
    }
  }

  /** The reranker that comes with RAGStation: downloaded and loaded, as its first search would do. */
  async function downloadBuiltinReranker(item: InstallationItem, model: string): Promise<void> {
    const { cacheDir, builtinThreads } = runtimeConfig.embedding;
    const spec = getBuiltinRerankModelSpec(model)!;
    if (isModelCached(spec, cacheDir)) return;
    item.status = "downloading";
    // A failed load is kept for a minute: "Try again" must really try.
    if (rerankModelState(model, cacheDir).state === "failed") await forgetRerankModel(model, cacheDir);
    const files = new Map<string, { loaded: number; total: number }>();
    let heardAt = Date.now();
    prepareRerankModel(model, cacheDir, {
      threads: builtinThreads,
      ...(deps.rerankModelLoader ? { loader: deps.rerankModelLoader } : {}),
      onProgress: ({ file, loaded, total }) => {
        heardAt = Date.now();
        files.set(file, { loaded, total });
        const sum = (key: "loaded" | "total") => [...files.values()].reduce((bytes, entry) => bytes + entry[key], 0);
        const totalBytes = Math.max(sum("total"), spec.approxDownloadMb * MB);
        Object.assign(item, { doneBytes: sum("loaded"), totalBytes, percent: Math.floor((sum("loaded") / totalBytes) * 100) });
      },
    });
    for (;;) {
      const { state, error } = rerankModelState(model, cacheDir);
      if (state === "ready") return;
      if (state === "failed") throw new Error(error ?? `${model} could not be loaded.`);
      if (closed.signal.aborted || Date.now() - heardAt > timings.modelIdleTimeoutMs) {
        throw new InstallationStepError("timeout", `The download of ${model} made no progress for ${Math.round(timings.modelIdleTimeoutMs / 60_000)} minutes.`);
      }
      await sleep(timings.retryIntervalMs);
    }
  }

  /** Any other reranker of the catalog: added as under Retrieval models (checked, downloaded, tested), then ready. */
  async function addReranker(item: InstallationItem, model: string, userId: string): Promise<void> {
    const { localModels } = deps;
    if (!localModels) throw new InstallationStepError("failed", "This server cannot add retrieval models.");
    const find = async () => (await localModels.list([])).find((entry) => entry.id === model);
    const before = await find();
    if (before?.state === "ready") return;
    item.status = "downloading";
    if (!before) await localModels.add({ model, kind: "rerank" }, userId);
    else if (before.state === "failed") await localModels.retry(model);
    for (;;) {
      const entry = await find();
      if (!entry) throw new InstallationStepError("failed", `${model} was removed while it was being installed.`);
      if (entry.state === "ready") return;
      if (entry.state === "failed") throw new Error(entry.error ?? `${model} could not be installed.`);
      if (closed.signal.aborted) throw new InstallationStepError("timeout", "The server is stopping.");
      const { progress } = entry;
      if (progress?.phase === "testing") {
        item.status = "starting";
        item.percent = null;
      } else if (progress && progress.totalMb > 0) {
        Object.assign(item, {
          doneBytes: progress.downloadedMb * MB,
          totalBytes: progress.totalMb * MB,
          percent: Math.min(99, Math.floor((progress.downloadedMb / progress.totalMb) * 100)),
        });
      }
      await sleep(timings.retryIntervalMs);
    }
  }

  // ---- An installation ----

  function newItem(id: string, kind: InstallationItem["kind"], label: string, installed = false): InstallationItem {
    return { id, kind, label, status: installed ? "ready" : "waiting", percent: installed ? 100 : null };
  }

  /** The steps of a request, in their order; refuses what is not in the catalogs or not possible here. */
  async function plan(
    request: InstallationRequest,
    userId: string,
    useOllamaAs: (kind: "embedding" | "chat") => Promise<void>,
  ): Promise<Step[]> {
    const invalid = (message: string) => new HttpError(400, "INVALID_REQUEST_BODY", message);
    const steps: Step[] = [];
    const add = (item: InstallationItem, run: () => Promise<void>, needsOllama = false) => {
      if (!steps.some((step) => step.item.id === item.id)) steps.push({ item, run, needsOllama });
    };

    const storeCatalog = await loadVectorStoreCatalog(runtimeConfig.projectRoot).catch(() => null);
    const missingStores: InstallableVectorStoreKind[] = [];
    for (const kind of request.vectorStores) {
      const label = storeCatalog?.vectorStores.find((store) => store.id === kind)?.label ?? VECTOR_STORE_LABELS[kind];
      const installed = isVectorStoreInstalled(vectorStores, kind);
      if (!installed) missingStores.push(kind);
      const item = newItem(`store:${kind}`, "vector-store", label, installed);
      add(item, () => installStore(item, kind));
    }

    const wantsOllama = request.chatModels.length > 0 || request.embeddingModels.some((model) => model.provider === "ollama");
    if (wantsOllama && !runtimeConfig.ollamaUrl && !request.ollama) {
      throw new HttpError(
        422,
        "OLLAMA_REQUIRED",
        'A model that runs in Ollama was chosen, but this server has no Ollama: send "ollama": "docker" (a container) or "host" (an Ollama on this computer).',
      );
    }
    if (wantsOllama || request.ollama) {
      const item = newItem("ollama", "ollama", "Ollama");
      add(item, () => installOllama(item, request.ollama));
    }

    const embeddingCatalog = request.embeddingModels.length > 0 ? await loadEmbeddingCatalog(runtimeConfig.projectRoot) : [];
    for (const { provider, model } of request.embeddingModels) {
      const entry = embeddingCatalog.find((candidate) => candidate.provider === provider
        && (provider === "ollama" ? ollamaModelKey(candidate.model) === ollamaModelKey(model) : candidate.model === model));
      if (provider === "builtin") {
        if (!getBuiltinEmbeddingModelSpec(model)) throw invalid(`${model} is not a built-in embedding model.`);
        const item = newItem(`embedding:builtin:${model}`, "embedding-model", entry?.label ?? model, isBuiltinModelCached(model, runtimeConfig.embedding.cacheDir));
        add(item, () => downloadBuiltinModel(item, model));
      } else {
        if (!entry) throw invalid(`${model} is not an embedding model of the catalog (GET /v1/admin/installations lists them).`);
        const item = newItem(`embedding:ollama:${entry.model}`, "embedding-model", entry.label);
        add(item, () => pullModel(item, entry.model).then(() => useOllamaAs("embedding")), true);
      }
    }
    const chatCatalog = request.chatModels.length > 0 ? await loadChatCatalog(runtimeConfig.projectRoot) : [];
    for (const model of request.chatModels) {
      const entry = chatCatalog.find((candidate) => ollamaModelKey(candidate.model) === ollamaModelKey(model));
      if (!entry) throw invalid(`${model} is not a chat model of the catalog (GET /v1/admin/installations lists them).`);
      const item = newItem(`chat:${entry.model}`, "chat-model", entry.label);
      add(item, () => pullModel(item, entry.model).then(() => useOllamaAs("chat")), true);
    }

    const rerankerCatalog = request.rerankModels.length > 0 ? await loadRerankerCatalog(runtimeConfig.projectRoot) : [];
    for (const model of request.rerankModels) {
      const entry = rerankerCatalog.find((candidate) => candidate.model === model);
      if (!entry) throw invalid(`${model} is not a reranker of the catalog (GET /v1/admin/installations lists them).`);
      const builtin = isCatalogRerankModel(model);
      const item = newItem(`rerank:${model}`, "rerank-model", entry.label, isRerankModelInstalled(model, runtimeConfig.embedding.cacheDir));
      add(item, () => (builtin ? downloadBuiltinReranker(item, model) : addReranker(item, model, userId)));
    }

    const ollamaContainer = steps.some((step) => step.item.id === "ollama") && !runtimeConfig.ollamaUrl && request.ollama === "docker";
    if (ollamaContainer || missingStores.some((kind) => kind !== "lancedb")) {
      const availability = await installerAvailability({
        vectorStores: missingStores,
        ...(request.ollama && !runtimeConfig.ollamaUrl ? { ollama: request.ollama } : {}),
      });
      if (!availability.available) {
        throw new HttpError(503, "INSTALLER_UNAVAILABLE", `${availability.reason} Add the lines of details.manual to .env and run the command instead.`, {
          reason: availability.reason,
          manual: availability.manual,
        });
      }
    }
    return steps;
  }

  async function runSteps(installation: Installation, steps: Step[], context: RequestContext): Promise<void> {
    const startedAt = Date.now();
    for (const { item, run, needsOllama } of steps) {
      if (item.status === "ready") continue;
      try {
        const ollama = steps.find((step) => step.item.id === "ollama")?.item;
        if (needsOllama && ollama?.status === "failed") {
          throw new InstallationStepError("failed", "Ollama is not ready.", "Fix the problem of Ollama above, then try again.");
        }
        await run();
        item.status = "ready";
        item.percent = 100;
        log(`[installation] ${item.label} is ready.`);
      } catch (error) {
        const described = describeInstallationError(error);
        item.status = "failed";
        item.error = { ...described, message: redact(described.message) };
        log(`[installation] ${item.label} failed (${described.code}): ${item.error.message}`);
      }
    }
    const failed = installation.items.filter((item) => item.status === "failed");
    installation.finishedAt = new Date().toISOString();
    installation.status = failed.length > 0 ? "failed" : "succeeded";
    emitOperationalLog(deps.logEvent, {
      requestId: context.requestId,
      tenantId: context.tenantId,
      userId: context.userId,
      operation: "installation_finish",
      status: failed.length > 0 ? "failed" : "succeeded",
      latencyMs: Date.now() - startedAt,
      ...(failed.length > 0 ? { message: failed.map((item) => `${item.label}: ${item.error?.message ?? "failed"}`).join(" ") } : {}),
      details: { installationId: installation.id, items: installation.items.map((item) => `${item.id}: ${item.status}`) },
    });
  }

  return {
    installerAvailability,

    /** Whether an Ollama on this computer answers. */
    hostOllamaAvailable: () => ollamaAnswers(ollamaHostUrl, timings.ollamaCheckTimeoutMs),

    current: (): Installation | null => (current ? structuredClone(current) : null),

    /**
     * Starts an installation in the background; HttpError when it cannot start. `ensureOllamaService` runs after each
     * model that was installed into Ollama.
     */
    async start(request: InstallationRequest, context: RequestContext, ensureOllamaService?: OllamaServiceHook): Promise<Installation> {
      if (checking || current?.status === "running") {
        throw new HttpError(409, "INSTALLATION_RUNNING", "An installation is running already. Wait until it is done (GET /v1/admin/installations/current).");
      }
      checking = true;
      try {
        const steps = await plan(request, context.userId, async (kind) => {
          await ensureOllamaService?.(kind, context);
        });
        const installation: Installation = {
          id: randomUUID(),
          status: "running",
          startedAt: new Date().toISOString(),
          finishedAt: null,
          choices: request.choices ?? null,
          items: steps.map((step) => step.item),
        };
        current = installation;
        finished = runSteps(installation, steps, context);
        return structuredClone(installation);
      } finally {
        checking = false;
      }
    },

    /** Resolves when no installation is running (tests). */
    whenIdle: () => finished,

    /**
     * After an update, or after an edit of .env by hand: databases of docker-compose.yml that this server uses but that .env
     * does not start (no profile) or does not name. The helper installs them, so the next `docker compose up -d` has them too.
     * A database of one's own (another host) is never touched. Never throws.
     */
    async reconcile(): Promise<void> {
      const used = runtimeConfig.vectorStores.filter((store) => isComposeVectorStore(store) || store.kind === "lancedb");
      if (!installer || used.length === 0) return;
      const deadline = Date.now() + timings.helperStartTimeoutMs;
      let status: Awaited<ReturnType<InstallerClient["status"]>> | null = null;
      while (!status) {
        try {
          status = await installer.status();
        } catch (error) {
          if (closed.signal.aborted) return;
          if (Date.now() >= deadline) {
            const { env: lines, command } = manualInstallation(runtimeConfig);
            log(`The installer helper does not answer (${error instanceof Error ? error.message : String(error)}). Check that .env has ${lines.join(" and ")}; then run: ${command}`);
            return;
          }
          await sleep(timings.retryIntervalMs);
        }
      }
      for (const store of used) {
        const kind = store.kind;
        if (!isInstallableVectorStoreKind(kind)) continue;
        const started = kind === "lancedb" || status.composeProfiles.includes(kind) || status.composeProfiles.includes("*");
        if (started && status.vectorStores.includes(kind)) continue;
        try {
          log(`${store.label} is in use, but .env does not name it: adding it.`);
          const installed = await installWithHelper(kind, () => {});
          await rememberInstalled(deps.registry, env, { vectorStore: kind, pgvectorPassword: installed.PGVECTOR_PASSWORD });
        } catch (error) {
          const { message } = describeInstallationError(error);
          const { env: lines, command } = manualInstallation(runtimeConfig);
          log(`${store.label} could not be added: ${redact(message)} Put ${lines.join(" and ")} into .env, then run: ${command}`);
        }
      }
    },

    /** Ends what is running (shutdown); the helper finishes a target it has started on its own. */
    close: () => closed.abort(),
  };
}
