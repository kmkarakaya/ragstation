import type { InstallErrorCode, InstallerStatus, InstallEvent, InstallTarget } from "../installer/protocol.js";
import { HttpStatusError, requestJson, streamJsonLines } from "./ndjson.js";

/** The backend's side of the installer helper's protocol (src/installer/protocol.ts). */
export interface InstallerClient {
  /** Rejects when the helper does not answer. */
  status(): Promise<InstallerStatus>;
  /** Installs one target; `onProgress` sees every progress event. Rejects with an InstallerError. */
  install(target: InstallTarget, onProgress: (event: Extract<InstallEvent, { type: "progress" }>) => void, signal?: AbortSignal): Promise<InstalledEnv>;
}

export type InstalledEnv = Extract<InstallEvent, { type: "done" }>["env"];

/** `helper`: the helper itself did not answer or broke off; the other codes are its own. */
export class InstallerError extends Error {
  constructor(readonly code: InstallErrorCode | "helper", message: string) {
    super(message);
    this.name = "InstallerError";
  }
}

const STATUS_TIMEOUT_MS = 3_000;
/** Docker is silent while it unpacks a large image on a slow disk. */
const INSTALL_IDLE_TIMEOUT_MS = 15 * 60_000;

export function createInstallerClient(socketPath: string, options: { statusTimeoutMs?: number; idleTimeoutMs?: number } = {}): InstallerClient {
  return {
    async status() {
      const status = await requestJson({ method: "GET", url: "/status", socketPath, idleTimeoutMs: options.statusTimeoutMs ?? STATUS_TIMEOUT_MS });
      if ((status as InstallerStatus | null)?.ok !== true) throw new Error("The installer helper gave an unexpected answer.");
      return status as InstallerStatus;
    },

    async install(target, onProgress, signal) {
      const lines = streamJsonLines({
        method: "POST",
        url: "/install",
        socketPath,
        body: { target },
        idleTimeoutMs: options.idleTimeoutMs ?? INSTALL_IDLE_TIMEOUT_MS,
        signal,
      });
      try {
        for await (const line of lines) {
          const event = line as InstallEvent;
          if (event.type === "progress") onProgress(event);
          else if (event.type === "done") return event.env ?? {};
          else if (event.type === "error") throw new InstallerError(event.code, event.message);
        }
      } catch (error) {
        if (error instanceof InstallerError) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        throw new InstallerError("helper", error instanceof HttpStatusError ? reason : `The installer helper stopped answering: ${reason}`);
      }
      throw new InstallerError("helper", "The installer helper stopped before it was done.");
    },
  };
}
