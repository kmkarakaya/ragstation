import { randomBytes } from "node:crypto";
import { chown, lstat, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * The `.env` next to docker-compose.yml, changed line by line: comments, order, other variables and the line endings
 * stay as the owner of the file wrote them.
 */

const ASSIGNMENT = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

/** The value of a variable as Docker Compose reads it (the last assignment wins); undefined when it is not set. */
export function readEnvValue(text: string, name: string): string | undefined {
  let found: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const match = ASSIGNMENT.exec(line);
    if (!match || match[1] !== name) continue;
    const raw = match[2]!.trim();
    const quoted = /^(["'])(.*?)\1/.exec(raw);
    // An unquoted value ends at " #" (a comment).
    found = quoted ? quoted[2]! : raw.replace(/(^|\s+)#.*$/, "").trim();
  }
  return found;
}

/** The text with the variables set: an existing assignment is changed in place, a new one is added at the end. */
export function setEnvValues(text: string, values: Record<string, string>): string {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text === "" ? [] : text.split(/\r?\n/);
  for (const [name, value] of Object.entries(values)) {
    if (!/^[A-Za-z0-9_.,:/@-]*$/.test(value)) throw new Error(`The value for ${name} has characters .env cannot hold unquoted.`);
    const last = lines.map((line) => ASSIGNMENT.exec(line)?.[1]).lastIndexOf(name);
    if (last >= 0) {
      lines[last] = `${name}=${value}`;
      continue;
    }
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    lines.push(`${name}=${value}`, "");
  }
  return lines.join(newline);
}

/** A comma list without empty entries and repeats. */
export function splitList(value: string | undefined): string[] {
  return [...new Set((value ?? "").split(",").map((part) => part.trim()).filter(Boolean))];
}

export async function readEnvFile(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Replaces the file in one step, so a crash never leaves half of it. This process is root in a container: the file
 * keeps its owner and mode (a new one gets the folder's owner), or its owner could not edit it any more.
 */
export async function writeEnvFile(file: string, text: string): Promise<void> {
  const existing = await lstat(file).catch(() => null);
  if (existing?.isSymbolicLink()) {
    await writeFile(file, text);
    return;
  }
  const owner = existing ?? await stat(path.dirname(file));
  const temporary = path.join(path.dirname(file), `.env.${randomBytes(4).toString("hex")}.tmp`);
  try {
    // New files hold a database password: readable by their owner only.
    await writeFile(temporary, text, { mode: existing ? existing.mode & 0o777 : 0o600, flag: "wx" });
    // Docker Desktop's shared folders have no owners to set.
    await chown(temporary, owner.uid, owner.gid).catch(() => {});
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}
