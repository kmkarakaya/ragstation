import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { DockerCommandError } from "./compose.js";
import { readEnvFile, readEnvValue, splitList } from "./envFile.js";
import { envVectorStores, installTarget, type InstallerDeps } from "./install.js";
import { INSTALL_TARGETS, isInstallTarget, type InstallerStatus, type InstallEvent, type InstallTarget } from "./protocol.js";

const MAX_BODY_BYTES = 4096;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const part of req) {
    body += String(part);
    if (body.length > MAX_BODY_BYTES) throw new Error("The request is too large.");
  }
  return body;
}

/** The installer's two routes (see protocol.ts). One install at a time; one whose caller went away still finishes. */
export function createInstallerServer(deps: InstallerDeps & { log?: (message: string) => void }): Server {
  const log = deps.log ?? console.log;
  let running: InstallTarget | null = null;

  async function status(): Promise<InstallerStatus> {
    const text = await readEnvFile(path.join(deps.projectMount, ".env")) ?? "";
    return {
      ok: true,
      project: deps.project.name,
      running,
      composeProfiles: splitList(readEnvValue(text, "COMPOSE_PROFILES")),
      vectorStores: envVectorStores(text),
    };
  }

  async function install(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let target: unknown;
    try {
      target = (JSON.parse(await readBody(req)) as { target?: unknown } | null)?.target;
    } catch {
      target = undefined;
    }
    if (!isInstallTarget(target)) {
      sendJson(res, 400, { error: `Send { "target": ... } with one of: ${INSTALL_TARGETS.join(", ")}.` });
      return;
    }
    if (running) {
      sendJson(res, 409, { error: `${running} is being installed.` });
      return;
    }
    running = target;
    log(`Installing ${target}`);
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    const report = (event: InstallEvent) => {
      if (!res.destroyed) res.write(`${JSON.stringify(event)}\n`);
    };
    let last: InstallEvent | null = null;
    try {
      // The final event is sent after `running` is cleared, so the caller can start the next target at once.
      await installTarget(deps, target, (event) => {
        if (event.type === "progress") report(event);
        else last = event;
      });
      log(`Installed ${target}`);
    } catch (error) {
      const code = error instanceof DockerCommandError ? error.code : isFileError(error) ? "env_file" : "failed";
      const message = error instanceof Error ? error.message : String(error);
      last = { type: "error", code, message };
      log(`Installing ${target} failed (${code}): ${message}`);
    } finally {
      running = null;
    }
    if (last) report(last);
    res.end();
  }

  return createServer((req, res) => {
    const handled = req.method === "GET" && req.url === "/status" ? status().then((body) => sendJson(res, 200, body))
      : req.method === "POST" && req.url === "/install" ? install(req, res)
      : Promise.resolve(sendJson(res, 404, { error: "Not found." }));
    handled.catch((error: unknown) => {
      log(`Request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (res.headersSent) res.end();
      else sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });
}

/** A failed read or write of .env (docker's own failures are DockerCommandErrors). */
function isFileError(error: unknown): boolean {
  return typeof (error as NodeJS.ErrnoException | null)?.syscall === "string";
}
