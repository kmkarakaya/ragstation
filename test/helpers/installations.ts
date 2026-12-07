import { createServer, type RequestListener, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { InstallerStatus, InstallEvent, InstallTarget } from "../../src/installer/protocol.js";

function stop(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

/** A fake installer helper on a unix socket. `answers`: the lines of a target's POST /install (default: a quick done). */
export async function fakeHelper(answers: Partial<Record<InstallTarget, Array<InstallEvent | "break">>> = {}, status: Partial<InstallerStatus> = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "rag-helper-"));
  const socketPath = path.join(dir, "installer.sock");
  const installed: string[] = [];
  const handler: RequestListener = (req, res) => {
    if (req.method === "GET" && req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, project: "test", running: null, composeProfiles: [], vectorStores: [], ...status }));
      return;
    }
    let body = "";
    req.on("data", (part) => { body += String(part); });
    req.on("end", () => {
      const target = (JSON.parse(body) as { target: InstallTarget }).target;
      installed.push(target);
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      for (const line of answers[target] ?? [{ type: "done", env: {} }]) {
        if (line === "break") {
          res.write("", () => res.destroy());
          return;
        }
        res.write(`${JSON.stringify(line)}\n`);
      }
      res.end();
    });
  };
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
  return {
    socketPath,
    installed,
    answers,
    close: async () => {
      await stop(server);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** A fake Ollama: `models` are pulled; POST /api/pull sends `pulls[model]` (then the model is pulled) or an error line. */
export async function fakeOllamaServer(models: string[] = [], pulls: Record<string, unknown[]> = {}) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const json = (body: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/api/version") return json({ version: "0.1.0" });
    if (req.url === "/api/tags") return json({ models: models.map((name) => ({ name })) });
    if (req.url === "/v1/models") return json({ object: "list", data: models.map((id) => ({ id })) });
    if (req.url !== "/api/pull") return void res.writeHead(404).end();
    let body = "";
    req.on("data", (part) => { body += String(part); });
    req.on("end", () => {
      const { model } = JSON.parse(body) as { model: string };
      const lines = pulls[model] ?? [{ status: "pulling manifest" }, { status: "success" }];
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      for (const line of lines) res.write(`${JSON.stringify(line)}\n`);
      if (lines.some((line) => (line as { status?: string }).status === "success")) models.push(model.includes(":") ? model : `${model}:latest`);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, models, requests, close: () => stop(server) };
}

/** The addresses docker-compose.yml gives the backend. */
export const COMPOSE_ENV = {
  RAG_VECTOR_STORES: "none",
  RAG_CHROMA_URL: "http://chroma:8000",
  RAG_QDRANT_URL: "http://qdrant:6333",
  RAG_PGVECTOR_URL: "postgres://ragstation:@pgvector:5432/ragstation",
  RAG_WEAVIATE_URL: "http://weaviate:8080",
  RAG_WEAVIATE_GRPC_URL: "http://weaviate:50051",
  RAG_MILVUS_ADDRESS: "milvus:19530",
  RAG_LANCEDB_DIR: "data/lancedb",
  RAG_OLLAMA_URL: "",
} as const;
