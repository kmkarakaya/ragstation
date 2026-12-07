import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDockerRunner, findComposeProject } from "./compose.js";
import type { InstallTarget } from "./protocol.js";
import { createInstallerServer } from "./server.js";

/**
 * The installer helper (service `installer` in docker-compose.yml): the only container with Docker's socket. It has no
 * network; the backend reaches it through a unix socket in a volume the two share. See protocol.ts for what it can do.
 */
const SOCKET_PATH = process.env.RAG_INSTALLER_SOCKET?.trim() || "/run/ragstation/installer.sock";
const PROJECT_MOUNT = "/project";

/** The image sizes of the catalog, for the percentage; a missing file only makes it less exact. */
function loadExpectedBytes(): (target: InstallTarget) => number {
  const megabytes = new Map<string, number>();
  try {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "catalog", "vector-stores.json");
    const catalog = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    for (const entry of Object.values(catalog).filter(Array.isArray).flat() as Array<{ id?: unknown; downloadMb?: unknown }>) {
      if (typeof entry.id === "string" && typeof entry.downloadMb === "number") megabytes.set(entry.id, entry.downloadMb);
    }
    if (typeof catalog.imageDownloadMb === "number") megabytes.set("ollama", catalog.imageDownloadMb);
  } catch {
    // Sizes are then known only from the running download.
  }
  return (target) => (megabytes.get(target) ?? 0) * 1_000_000;
}

async function main(): Promise<void> {
  const docker = createDockerRunner();
  const project = await findComposeProject(docker, os.hostname(), PROJECT_MOUNT);
  const server = createInstallerServer({ docker, project, projectMount: PROJECT_MOUNT, expectedBytes: loadExpectedBytes() });
  mkdirSync(path.dirname(SOCKET_PATH), { recursive: true });
  // Left over from a container that was killed.
  if (existsSync(SOCKET_PATH)) unlinkSync(SOCKET_PATH);
  server.listen(SOCKET_PATH, () => {
    chmodSync(SOCKET_PATH, 0o600);
    console.log(`Installer ready for project "${project.name}" (${project.hostDir}).`);
  });
  const stop = () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((error: unknown) => {
  console.error(`The installer cannot start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
