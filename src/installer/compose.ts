import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { readEnvValue } from "./envFile.js";
import type { InstallErrorCode } from "./protocol.js";

/** A docker command that failed, with the code the setup page shows a hint for. */
export class DockerCommandError extends Error {
  constructor(readonly code: InstallErrorCode, message: string) {
    super(message);
    this.name = "DockerCommandError";
  }
}

/** Runs `docker <args>` (no shell) and resolves with its output; rejects with a DockerCommandError. */
export type DockerRunner = (args: string[], options?: { onLine?: (line: string) => void }) => Promise<string>;

/** A download that says nothing for this long is given up. */
const SILENCE_LIMIT_MS = 10 * 60_000;
const MAX_MESSAGE_LENGTH = 500;

export function classifyDockerError(output: string): InstallErrorCode {
  if (/no space left on device/i.test(output)) return "no_space";
  if (/cannot connect to the docker daemon|docker\.sock|docker daemon/i.test(output)) return "docker";
  if (/x509|tls|dial tcp|no such host|i\/o timeout|connection (refused|reset)|unexpected eof|proxyconnect|timeout exceeded/i.test(output)) return "network";
  return "failed";
}

/** What went wrong, from the last lines of a failed command (plain text, or Compose's JSON lines). */
function failureMessage(lines: string[]): string {
  const messages = lines.map((line) => {
    try {
      const event = JSON.parse(line) as { error?: unknown; message?: unknown; status?: unknown; text?: unknown; details?: unknown };
      if (typeof event.message === "string") return event.message;
      if (event.status === "Error") return [event.text, event.details].filter((part) => typeof part === "string" && part).join(": ");
      return "";
    } catch {
      return line;
    }
  }).map((message) => message.trim()).filter(Boolean);
  return (messages.at(-1) ?? "Docker gave no reason.").slice(0, MAX_MESSAGE_LENGTH);
}

export function createDockerRunner(options: { command?: string; silenceLimitMs?: number } = {}): DockerRunner {
  return (args, { onLine } = {}) => new Promise((resolve, reject) => {
    // Only what docker needs: a variable of this process must not win over the one in .env.
    const child = spawn(options.command ?? "docker", args, {
      env: { PATH: process.env.PATH, HOME: "/tmp" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output: string[] = [];
    const recent: string[] = [];
    let silent = false;
    let timer: NodeJS.Timeout;
    const heard = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        silent = true;
        child.kill("SIGTERM");
      }, options.silenceLimitMs ?? SILENCE_LIMIT_MS);
    };
    heard();
    const listen = (stream: NodeJS.ReadableStream, keep: boolean) => createInterface({ input: stream }).on("line", (line) => {
      heard();
      if (keep) output.push(line);
      recent.push(line);
      if (recent.length > 40) recent.shift();
      onLine?.(line);
    });
    listen(child.stdout, true);
    listen(child.stderr, false);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new DockerCommandError("docker", `The docker command could not be started: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (silent) reject(new DockerCommandError("network", "Docker reported no progress for a long time, so the download was stopped."));
      else if (code === 0) resolve(output.join("\n"));
      else reject(new DockerCommandError(classifyDockerError(recent.join("\n")), failureMessage(recent)));
    });
  });
}

/** The compose project this helper belongs to, as Docker sees it. */
export type ComposeProject = {
  name: string;
  /** The project folder as the Docker daemon names it: relative folders in the compose file are resolved against it. */
  hostDir: string;
  /** The compose files the project was started with, relative to the project folder. */
  startedWith: string[];
};

const DEFAULT_COMPOSE_FILES = ["docker-compose.yml", "docker-compose.override.yml"];

/** A Windows path as Docker Desktop's Linux machine has it; other paths stay. */
export function daemonPath(hostPath: string): string {
  const windows = /^([A-Za-z]):[\\/](.*)$/.exec(hostPath);
  return windows ? `/run/desktop/mnt/host/${windows[1]!.toLowerCase()}/${windows[2]!.replaceAll("\\", "/")}`.replace(/\/$/, "") : hostPath;
}

/** Reads the project from this container's own labels and mounts. */
export async function findComposeProject(docker: DockerRunner, containerId: string, projectMount: string): Promise<ComposeProject> {
  const inspected = JSON.parse(await docker(["inspect", "--type", "container", containerId])) as Array<{
    Config?: { Labels?: Record<string, string> };
    Mounts?: Array<{ Source?: string; Destination?: string }>;
  }>;
  const labels = inspected[0]?.Config?.Labels ?? {};
  const name = labels["com.docker.compose.project"];
  const source = inspected[0]?.Mounts?.find((mount) => mount.Destination === projectMount)?.Source;
  if (!name || !source) {
    throw new DockerCommandError("docker", "The installer was not started by docker compose with the project folder mounted.");
  }
  const workingDir = labels["com.docker.compose.project.working_dir"] ?? source;
  const startedWith = (labels["com.docker.compose.project.config_files"] ?? "").split(",").filter(Boolean)
    .map((file) => relativeTo(workingDir, file));
  return { name, hostDir: daemonPath(source), startedWith };
}

/** Path of a file below a folder; both may be Windows paths. A file elsewhere keeps its path (and is refused later). */
function relativeTo(folder: string, file: string): string {
  const normalizedFolder = folder.replaceAll("\\", "/").replace(/\/$/, "");
  const normalizedFile = file.replaceAll("\\", "/");
  return normalizedFile.startsWith(`${normalizedFolder}/`) ? normalizedFile.slice(normalizedFolder.length + 1) : normalizedFile;
}

/**
 * The compose files to use, as paths in this container: COMPOSE_FILE in .env (what `docker compose` itself would read),
 * else the files the project was started with. A default start is looked up again, because an override file may have
 * been added since.
 */
export function composeFiles(project: ComposeProject, projectMount: string, envText: string): string[] {
  const fromEnv = readEnvValue(envText, "COMPOSE_FILE");
  const separator = readEnvValue(envText, "COMPOSE_PATH_SEPARATOR") || (fromEnv?.includes(";") ? ";" : ":");
  let files = fromEnv ? fromEnv.split(separator).map((file) => file.trim()).filter(Boolean) : project.startedWith;
  if (!fromEnv && files.every((file) => DEFAULT_COMPOSE_FILES.includes(file))) {
    files = DEFAULT_COMPOSE_FILES.filter((file) => existsSync(path.join(projectMount, file)));
  }
  return files.map((file) => {
    const resolved = path.resolve(projectMount, file);
    if (path.relative(projectMount, resolved).startsWith("..") || !existsSync(resolved)) {
      throw new DockerCommandError("docker", `The compose file "${file}" is not in the project folder, so the installer cannot read it.`);
    }
    return resolved;
  });
}

/** The arguments before the compose command (`pull`, `up`). */
export function composeArgs(project: ComposeProject, files: string[], envFile: string | null): string[] {
  return [
    "compose", "--progress", "json",
    "--project-name", project.name,
    "--project-directory", project.hostDir,
    ...files.flatMap((file) => ["--file", file]),
    ...(envFile ? ["--env-file", envFile] : []),
  ];
}
