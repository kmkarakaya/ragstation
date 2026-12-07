import http from "node:http";
import https from "node:https";

/**
 * One request whose answer is JSON or a stream of JSON lines (the installer helper, Ollama's pull). Node's own client and
 * not fetch: it speaks to a unix socket, and it waits as long as `idleTimeoutMs` says (a large download or its check can be
 * silent for longer than fetch allows).
 */

export type JsonRequest = {
  method: "GET" | "POST";
  /** An http(s) address, or a path on `socketPath`. */
  url: string;
  socketPath?: string;
  body?: unknown;
  /** No byte for this long ends the request with a StreamTimeoutError. */
  idleTimeoutMs: number;
  signal?: AbortSignal;
};

export class StreamTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`No answer for ${Math.round(timeoutMs / 1000)} seconds.`);
    this.name = "StreamTimeoutError";
  }
}

/** An answer with a status other than 2xx; `detail` is its JSON `error` (or its first characters). */
export class HttpStatusError extends Error {
  constructor(readonly status: number, readonly detail: string) {
    super(detail || `HTTP ${status}`);
    this.name = "HttpStatusError";
  }
}

const MAX_LINE_CHARS = 1_000_000;

function open(request: JsonRequest): Promise<http.IncomingMessage> {
  const body = request.body === undefined ? undefined : JSON.stringify(request.body);
  const options: http.RequestOptions = {
    method: request.method,
    headers: body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    // A connection of its own: nothing is left open after a stream that ended early.
    agent: false,
    signal: request.signal,
  };
  return new Promise((resolve, reject) => {
    let response: http.IncomingMessage | null = null;
    const opened = (incoming: http.IncomingMessage) => {
      response = incoming;
      resolve(incoming);
    };
    const send = request.socketPath
      ? http.request({ ...options, socketPath: request.socketPath, path: request.url, host: "localhost" }, opened)
      : (request.url.startsWith("https:") ? https : http).request(request.url, options, opened);
    // The response, once there is one: its reader then gets this error, and not a broken connection.
    send.setTimeout(request.idleTimeoutMs, () => (response ?? send).destroy(new StreamTimeoutError(request.idleTimeoutMs)));
    send.on("error", reject);
    send.end(body);
  });
}

function errorDetail(text: string): string {
  try {
    const value = JSON.parse(text) as { error?: unknown } | null;
    if (typeof value?.error === "string") return value.error;
  } catch {
    // Not JSON: its text says what went wrong.
  }
  return text.trim().slice(0, 300);
}

async function readText(response: http.IncomingMessage, maxChars = MAX_LINE_CHARS): Promise<string> {
  response.setEncoding("utf8");
  let text = "";
  for await (const part of response) {
    text += String(part);
    if (text.length > maxChars) throw new Error("The answer is too long.");
  }
  return text;
}

async function openOk(request: JsonRequest): Promise<http.IncomingMessage> {
  const response = await open(request);
  const status = response.statusCode ?? 0;
  if (status >= 200 && status < 300) return response;
  throw new HttpStatusError(status, errorDetail(await readText(response).catch(() => "")));
}

/** One JSON answer. */
export async function requestJson(request: JsonRequest): Promise<unknown> {
  return JSON.parse(await readText(await openOk(request)));
}

/** The JSON lines of an answer, as they arrive; rejects when the connection breaks before the end. */
export async function* streamJsonLines(request: JsonRequest): AsyncGenerator<unknown> {
  const response = await openOk(request);
  response.setEncoding("utf8");
  let rest = "";
  for await (const part of response) {
    rest += String(part);
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    if (rest.length > MAX_LINE_CHARS) throw new Error("The answer is too long.");
    for (const line of lines) if (line.trim()) yield JSON.parse(line);
  }
  if (rest.trim()) yield JSON.parse(rest);
}
