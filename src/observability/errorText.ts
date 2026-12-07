/** The message of an error with what is behind it (Node's fetch says "fetch failed" and keeps the reason in `cause`). */
export function errorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current !== undefined && current !== null && depth < 5; depth += 1) {
    const { message, code, cause } = (current instanceof Error ? current : { message: String(current) }) as {
      message: string;
      code?: unknown;
      cause?: unknown;
    };
    // Codes of Node and its libraries (ENOTFOUND, SELF_SIGNED_CERT_IN_CHAIN); our own are for programs.
    const part = typeof code === "string" && /^[A-Z][A-Z0-9_]+$/.test(code) && !message.includes(code) ? `${message} (${code})`.trim() : message;
    if (part && !parts.some((known) => known.includes(part))) parts.push(part);
    current = cause;
  }
  return parts.join(": ");
}
