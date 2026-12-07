import { randomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { composeArgs, composeFiles, type ComposeProject, type DockerRunner } from "./compose.js";
import { readEnvFile, readEnvValue, setEnvValues, splitList, writeEnvFile } from "./envFile.js";
import { CONTAINER_VECTOR_STORES, OLLAMA_DOCKER_URL, OLLAMA_HOST_URL, type InstallEvent, type InstallTarget } from "./protocol.js";
import { createPullProgress } from "./pullProgress.js";

const PROGRESS_INTERVAL_MS = 500;

export type InstallerDeps = {
  docker: DockerRunner;
  project: ComposeProject;
  /** The project folder in this container. */
  projectMount: string;
  /** Download size of a target's image in bytes (0 = not known). */
  expectedBytes?: (target: InstallTarget) => number;
  now?: () => number;
};

type ContainerTarget = (typeof CONTAINER_VECTOR_STORES)[number] | "ollama";

function isContainerTarget(target: InstallTarget): target is ContainerTarget {
  return target === "ollama" || (CONTAINER_VECTOR_STORES as readonly string[]).includes(target);
}

/** The installed databases in an .env; "none" is docker-compose.yml's word for an empty list. */
export function envVectorStores(text: string): string[] {
  return splitList(readEnvValue(text, "RAG_VECTOR_STORES")).filter((store) => store !== "none");
}

/** The lines of .env that turn a target on. */
async function envChanges(text: string, target: InstallTarget, projectMount: string): Promise<Record<string, string>> {
  const changes: Record<string, string> = {};
  if (target === "ollama" || target === "ollama-host") {
    changes.RAG_OLLAMA_URL = target === "ollama" ? OLLAMA_DOCKER_URL : OLLAMA_HOST_URL;
  } else {
    changes.RAG_VECTOR_STORES = [...new Set([...envVectorStores(text), target])].join(",");
  }
  if (isContainerTarget(target)) {
    changes.COMPOSE_PROFILES = [...new Set([...splitList(readEnvValue(text, "COMPOSE_PROFILES")), target])].join(",");
  }
  if (target === "pgvector" && !readEnvValue(text, "PGVECTOR_PASSWORD")) {
    changes.PGVECTOR_PASSWORD = randomBytes(16).toString("hex");
  }
  // Chroma's data was always in ./chroma_data: only a Chroma without data there gets a Docker volume.
  if (target === "chroma" && readEnvValue(text, "CHROMA_DATA") === undefined) {
    const existing = await readdir(path.join(projectMount, "chroma_data")).catch(() => []);
    if (existing.length === 0) changes.CHROMA_DATA = "chroma_data";
  }
  return changes;
}

/**
 * Installs one target: downloads its image, names it in .env and starts its container. .env is written after the
 * download, so a failed download leaves nothing that the next `docker compose up -d` would try to start; a failed start
 * takes the names out again. A container that exists is never replaced, only started.
 */
export async function installTarget(deps: InstallerDeps, target: InstallTarget, report: (event: InstallEvent) => void): Promise<void> {
  const envFile = path.join(deps.projectMount, ".env");
  const now = deps.now ?? Date.now;
  const before = await readEnvFile(envFile);
  const doneEvent = (text: string): InstallEvent => {
    const password = target === "pgvector" ? readEnvValue(text, "PGVECTOR_PASSWORD") : undefined;
    const ollamaUrl = target === "ollama" || target === "ollama-host" ? readEnvValue(text, "RAG_OLLAMA_URL") : undefined;
    return { type: "done", env: { ...(password ? { PGVECTOR_PASSWORD: password } : {}), ...(ollamaUrl ? { RAG_OLLAMA_URL: ollamaUrl } : {}) } };
  };

  if (!isContainerTarget(target)) {
    const text = setEnvValues(before ?? "", await envChanges(before ?? "", target, deps.projectMount));
    await writeEnvFile(envFile, text);
    report(doneEvent(text));
    return;
  }

  const container = (await deps.docker([
    "ps", "--all", "--quiet", "--no-trunc",
    "--filter", `label=com.docker.compose.project=${deps.project.name}`,
    "--filter", `label=com.docker.compose.service=${target}`,
    "--filter", "label=com.docker.compose.oneoff=False",
  ])).split("\n").map((line) => line.trim()).filter(Boolean)[0];

  const files = composeFiles(deps.project, deps.projectMount, before ?? "");
  if (!container) {
    const progress = createPullProgress(deps.expectedBytes?.(target) ?? 0);
    report({ type: "progress", phase: "downloading", percent: null });
    let reportedAt = 0;
    await deps.docker([...composeArgs(deps.project, files, before === null ? null : envFile), "pull", "--policy", "missing", target], {
      onLine(line) {
        const state = progress.read(line);
        if (!state || now() - reportedAt < PROGRESS_INTERVAL_MS) return;
        reportedAt = now();
        report({ type: "progress", phase: "downloading", ...state });
      },
    });
  }

  report({ type: "progress", phase: "starting", percent: null });
  // Read again: the download took a while, and the owner may have edited the file.
  const current = await readEnvFile(envFile) ?? "";
  const changes = await envChanges(current, target, deps.projectMount);
  const text = setEnvValues(current, changes);
  if (text !== current) await writeEnvFile(envFile, text);
  try {
    if (container) await deps.docker(["start", container]);
    else await deps.docker([...composeArgs(deps.project, files, envFile), "up", "--detach", "--no-deps", "--no-build", target]);
  } catch (error) {
    // The password stays: the database may have been created with it.
    const restored: Record<string, string> = {};
    for (const name of Object.keys(changes)) {
      if (name !== "PGVECTOR_PASSWORD" && name !== "CHROMA_DATA") restored[name] = readEnvValue(current, name) ?? "";
    }
    await writeEnvFile(envFile, setEnvValues(await readEnvFile(envFile) ?? "", restored)).catch(() => {});
    throw error;
  }
  report(doneEvent(text));
}
