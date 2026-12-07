import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  classifyDockerError, composeFiles, createDockerRunner, daemonPath, DockerCommandError, findComposeProject, type DockerRunner,
} from "../src/installer/compose.js";
import { readEnvValue, setEnvValues, writeEnvFile } from "../src/installer/envFile.js";
import type { InstallEvent } from "../src/installer/protocol.js";
import { createPullProgress } from "../src/installer/pullProgress.js";
import { createInstallerServer } from "../src/installer/server.js";

/** The installer helper: what it writes to .env, which docker commands it runs, and what it refuses. No Docker is used. */

let folder: string;
const envPath = () => path.join(folder, ".env");
const envText = () => readFileSync(envPath(), "utf8");
const project = () => ({ name: "ragstation", hostDir: "/home/me/ragstation", startedWith: ["docker-compose.yml"] });

beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), "rs-installer-"));
  writeFileSync(path.join(folder, "docker-compose.yml"), "services: {}\n");
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("the .env file", () => {
  it("reads a value as Docker Compose does", () => {
    const text = "A=1\n#A=2\nexport B = 'x # y'\nC=val # comment\nD=\nA=3\r\nE=#none\n";
    assert.deepEqual(["A", "B", "C", "D", "E", "F"].map((name) => readEnvValue(text, name)), ["3", "x # y", "val", "", "", undefined]);
  });

  it("changes only the named lines, and keeps comments, order and line endings", () => {
    const text = "# mine\r\nBACKEND_HOST_PORT=4000\r\nRAG_VECTOR_STORES=\r\n# COMPOSE_PROFILES=x\r\n";
    assert.equal(
      setEnvValues(text, { RAG_VECTOR_STORES: "qdrant", COMPOSE_PROFILES: "qdrant" }),
      "# mine\r\nBACKEND_HOST_PORT=4000\r\nRAG_VECTOR_STORES=qdrant\r\n# COMPOSE_PROFILES=x\r\nCOMPOSE_PROFILES=qdrant\r\n",
    );
    assert.equal(setEnvValues("", { A: "1" }), "A=1\n");
    assert.throws(() => setEnvValues("", { A: "1\nB=2" }), /characters/);
  });

  it("keeps the mode of an existing file and makes a new one private", async () => {
    await writeEnvFile(envPath(), "A=1\n");
    assert.equal(statSync(envPath()).mode & 0o777, 0o600);
    chmodSync(envPath(), 0o640);
    await writeEnvFile(envPath(), "A=2\n");
    assert.equal(statSync(envPath()).mode & 0o777, 0o640);
    assert.equal(envText(), "A=2\n");
  });
});

describe("download progress", () => {
  const line = (id: string, text: string, current?: number, total?: number) =>
    JSON.stringify({ id, parent_id: "Image x", status: "Working", text, current, total });

  it("never goes back and does not reach 100 before the image is there", () => {
    const progress = createPullProgress(1000);
    assert.equal(progress.read(line("a", "Downloading", 100, 100))?.percent, 10);
    assert.equal(progress.read(line("b", "Downloading", 450, 900))?.percent, 55);
    // A layer the catalog's size did not count makes the total larger: the bar waits instead of going back.
    assert.equal(progress.read(line("c", "Downloading", 0, 1000))?.percent, 55);
    progress.read(line("b", "Pull complete"));
    assert.equal(progress.read(line("c", "Extracting"))?.percent, 99);
    assert.equal(progress.read("not json"), null);
    assert.equal(progress.read(JSON.stringify({ id: "Image x", status: "Working" })), null);
  });
});

describe("the compose project", () => {
  it("is read from the container's own labels and mounts", async () => {
    const docker: DockerRunner = async (args) => {
      assert.deepEqual(args, ["inspect", "--type", "container", "abc"]);
      return JSON.stringify([{
        Config: { Labels: {
          "com.docker.compose.project": "rag",
          "com.docker.compose.project.working_dir": "C:\\Users\\me\\rag",
          "com.docker.compose.project.config_files": "C:\\Users\\me\\rag\\docker-compose.yml,C:\\Users\\me\\rag\\docker-compose.ca.yml",
        } },
        Mounts: [{ Source: "C:\\Users\\me\\rag", Destination: "/project" }],
      }]);
    };
    assert.deepEqual(await findComposeProject(docker, "abc", "/project"), {
      name: "rag", hostDir: "/run/desktop/mnt/host/c/Users/me/rag", startedWith: ["docker-compose.yml", "docker-compose.ca.yml"],
    });
    assert.equal(daemonPath("/home/me/rag"), "/home/me/rag");
    await assert.rejects(findComposeProject(async () => "[{}]", "abc", "/project"), DockerCommandError);
  });

  it("uses the files COMPOSE_FILE names, else those of the start with a new override file", () => {
    const at = (file: string) => path.join(folder, file);
    assert.deepEqual(composeFiles(project(), folder, ""), [at("docker-compose.yml")]);
    writeFileSync(at("docker-compose.override.yml"), "");
    writeFileSync(at("docker-compose.ca.yml"), "");
    assert.deepEqual(composeFiles(project(), folder, ""), [at("docker-compose.yml"), at("docker-compose.override.yml")]);
    for (const value of ["docker-compose.yml:docker-compose.ca.yml", "docker-compose.yml;docker-compose.ca.yml"]) {
      assert.deepEqual(composeFiles(project(), folder, `COMPOSE_FILE=${value}\n`), [at("docker-compose.yml"), at("docker-compose.ca.yml")]);
    }
    assert.throws(() => composeFiles(project(), folder, "COMPOSE_FILE=../other.yml\n"), /not in the project folder/);
  });
});

describe("running docker", () => {
  it("sorts failures and says what Docker said", async () => {
    assert.equal(classifyDockerError("write /var/lib: no space left on device"), "no_space");
    assert.equal(classifyDockerError("Get https://registry-1.docker.io/v2/: dial tcp: lookup: no such host"), "network");
    assert.equal(classifyDockerError("Cannot connect to the Docker daemon at unix:///var/run/docker.sock"), "docker");
    const run = createDockerRunner({ command: process.execPath });
    const lines: string[] = [];
    assert.equal(await run(["-e", "console.log('one'); console.log('two')"], { onLine: (line) => lines.push(line) }), "one\ntwo");
    assert.deepEqual(lines, ["one", "two"]);
    const script = "console.error(JSON.stringify({ error: true, message: 'pull access denied' })); process.exit(1)";
    await assert.rejects(run(["-e", script]), (error: DockerCommandError) => error.code === "failed" && error.message === "pull access denied");
    await assert.rejects(createDockerRunner({ command: "/no/docker" })([]), (error: DockerCommandError) => error.code === "docker");
  });

  it("gives up when docker says nothing for too long, and passes no variable of its own", async () => {
    const run = createDockerRunner({ command: process.execPath, silenceLimitMs: 300 });
    await assert.rejects(run(["-e", "setTimeout(() => {}, 20000)"]), (error: DockerCommandError) => error.code === "network");
    process.env.COMPOSE_PROFILES = "milvus";
    try {
      const printed = await createDockerRunner({ command: process.execPath })(["-e", "console.log(String(process.env.COMPOSE_PROFILES))"]);
      assert.equal(printed, "undefined");
    } finally {
      delete process.env.COMPOSE_PROFILES;
    }
  });
});

describe("installing a target", () => {
  let commands: string[][];
  let existing: string;
  let fail: { command: string; error: DockerCommandError } | null;
  let socket: string;
  let server: http.Server;
  let whilePulling: () => Promise<void>;

  const docker: DockerRunner = async (args, options) => {
    commands.push(args);
    const command = args.find((arg) => ["ps", "pull", "up", "start"].includes(arg))!;
    if (fail?.command === command) throw fail.error;
    if (command === "pull") {
      options?.onLine?.(JSON.stringify({ id: "l1", parent_id: "Image q", status: "Working", text: "Downloading", current: 37, total: 74 }));
      await whilePulling();
    }
    return command === "ps" ? existing : "";
  };
  const commandNames = () => commands.map((args) => args.find((arg) => ["ps", "pull", "up", "start"].includes(arg)));

  function request(method: string, url: string, body?: unknown): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: socket, method, path: url }, (res) => {
        let text = "";
        res.on("data", (part) => { text += part; }).on("end", () => resolve({ status: res.statusCode!, text }));
      });
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  async function install(target: string): Promise<InstallEvent[]> {
    const { status, text } = await request("POST", "/install", { target });
    assert.equal(status, 200, text);
    return text.trim().split("\n").map((line) => JSON.parse(line) as InstallEvent);
  }

  beforeEach(async () => {
    commands = [];
    existing = "";
    fail = null;
    whilePulling = async () => {};
    socket = path.join(folder, "i.sock");
    server = createInstallerServer({ docker, project: project(), projectMount: folder, log: () => {} });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
  });
  afterEach(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));

  it("downloads, names the database in .env and starts only its container", async () => {
    writeFileSync(envPath(), "# mine\nRAG_VECTOR_STORES=none\nCOMPOSE_PROFILES=tools\n");
    whilePulling = async () => assert.match(envText(), /RAG_VECTOR_STORES=none/, ".env is untouched until the image is there");
    const events = await install("qdrant");
    assert.deepEqual(events.at(-1), { type: "done", env: {} });
    assert.ok(events.some((event) => event.type === "progress" && event.phase === "downloading" && event.percent === 50));
    assert.ok(events.some((event) => event.type === "progress" && event.phase === "starting"));
    assert.equal(envText(), "# mine\nRAG_VECTOR_STORES=qdrant\nCOMPOSE_PROFILES=tools,qdrant\n");
    assert.deepEqual(commandNames(), ["ps", "pull", "up"]);
    assert.deepEqual(commands[2], [
      "compose", "--progress", "json", "--project-name", "ragstation", "--project-directory", "/home/me/ragstation",
      "--file", path.join(folder, "docker-compose.yml"), "--env-file", envPath(), "up", "--detach", "--no-deps", "--no-build", "qdrant",
    ]);
  });

  it("makes the pgvector password once and hands it to the backend", async () => {
    const first = (await install("pgvector")).at(-1);
    assert.ok(first?.type === "done" && /^[0-9a-f]{32}$/.test(first.env.PGVECTOR_PASSWORD ?? ""));
    assert.deepEqual((await install("pgvector")).at(-1), first);
  });

  it("only starts a container that exists, and never replaces it", async () => {
    existing = "0123abc\n";
    mkdirSync(path.join(folder, "chroma_data"));
    writeFileSync(path.join(folder, "chroma_data", "chroma.sqlite3"), "");
    await install("chroma");
    assert.deepEqual(commandNames(), ["ps", "start"]);
    assert.deepEqual(commands[1], ["start", "0123abc"]);
    assert.equal(readEnvValue(envText(), "CHROMA_DATA"), undefined, "data in ./chroma_data stays there");
    assert.equal(readEnvValue(envText(), "COMPOSE_PROFILES"), "chroma");
  });

  it("gives a new Chroma a Docker volume", async () => {
    await install("chroma");
    assert.equal(readEnvValue(envText(), "CHROMA_DATA"), "chroma_data");
  });

  it("only writes .env for LanceDB and for an Ollama on this computer", async () => {
    await install("lancedb");
    assert.deepEqual((await install("ollama-host")).at(-1), { type: "done", env: { RAG_OLLAMA_URL: "http://host.docker.internal:11434/v1" } });
    assert.equal(envText(), "RAG_VECTOR_STORES=lancedb\nRAG_OLLAMA_URL=http://host.docker.internal:11434/v1\n");
    assert.deepEqual(commands, []);
    assert.deepEqual((await install("ollama")).at(-1), { type: "done", env: { RAG_OLLAMA_URL: "http://ollama:11434/v1" } });
  });

  it("leaves .env as it was when the download fails, and takes the names out when the start fails", async () => {
    writeFileSync(envPath(), "RAG_VECTOR_STORES=lancedb\n");
    fail = { command: "pull", error: new DockerCommandError("no_space", "no space left on device") };
    assert.deepEqual((await install("milvus")).at(-1), { type: "error", code: "no_space", message: "no space left on device" });
    assert.equal(envText(), "RAG_VECTOR_STORES=lancedb\n");
    fail = { command: "up", error: new DockerCommandError("failed", "port is already allocated") };
    assert.equal((await install("pgvector")).at(-1)?.type, "error");
    assert.equal(readEnvValue(envText(), "RAG_VECTOR_STORES"), "lancedb");
    assert.equal(readEnvValue(envText(), "COMPOSE_PROFILES"), "");
    assert.ok(readEnvValue(envText(), "PGVECTOR_PASSWORD"), "the database may have been created with it");
  });

  it("refuses unknown targets, a second install at once, and every other route", async () => {
    for (const body of [{ target: "backend" }, { target: "--help" }, { target: ["qdrant"] }, {}, null]) {
      assert.equal((await request("POST", "/install", body)).status, 400);
    }
    for (const [method, url] of [["GET", "/install"], ["DELETE", "/install"], ["POST", "/remove"], ["GET", "/"]] as const) {
      assert.equal((await request(method, url)).status, 404);
    }
    assert.deepEqual(commands, []);
    let second: { status: number } | null = null;
    whilePulling = async () => {
      second = await request("POST", "/install", { target: "weaviate" });
      assert.equal((JSON.parse((await request("GET", "/status")).text) as { running: string }).running, "qdrant");
    };
    await install("qdrant");
    assert.equal((second as { status: number } | null)?.status, 409);
    assert.deepEqual(JSON.parse((await request("GET", "/status")).text), {
      ok: true, project: "ragstation", running: null, composeProfiles: ["qdrant"], vectorStores: ["qdrant"],
    });
  });

  it("works before there is an .env", async () => {
    assert.equal(existsSync(envPath()), false);
    await install("weaviate");
    assert.ok(!commands[1]!.includes("--env-file"), "compose refuses a file that does not exist");
    assert.equal(envText(), "RAG_VECTOR_STORES=weaviate\nCOMPOSE_PROFILES=weaviate\n");
  });
});
