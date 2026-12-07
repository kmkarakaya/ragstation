/**
 * Typed vector store failures. Adapters translate their client's errors into these kinds, so callers decide on the
 * kind instead of matching messages (the old checks matched Chroma's English messages, and a connection failure of
 * chromadb 3.x matched none of them and became a 500).
 */
export const VECTOR_STORE_ERROR_KINDS = [
  /** The index (physical collection) does not exist. */
  "not_found",
  /** createIndex on an index that exists. */
  "already_exists",
  /** The database cannot be reached (connection refused, DNS, TLS, reset). */
  "unreachable",
  /** The call's time budget ran out. */
  "timeout",
  /** The caller's signal aborted the call. */
  "aborted",
  /** A vector's length differs from the index's. */
  "dimension_mismatch",
  /** The database refused the credentials. */
  "unauthorized",
  /** The store id names no installed store. */
  "not_configured",
  /** The database rejected the request (bad name, bad filter, too large). */
  "invalid_request",
  "unknown",
] as const;
export type VectorStoreErrorKind = (typeof VECTOR_STORE_ERROR_KINDS)[number];

export type VectorStoreErrorDetails = {
  storeId?: string;
  index?: string;
  expectedDimensions?: number;
  gotDimensions?: number;
  cause?: unknown;
};

export class VectorStoreError extends Error {
  constructor(
    readonly kind: VectorStoreErrorKind,
    message: string,
    readonly details: VectorStoreErrorDetails = {},
  ) {
    super(message);
    this.name = "VectorStoreError";
  }
}

export function isVectorStoreError(error: unknown, kind?: VectorStoreErrorKind): error is VectorStoreError {
  return error instanceof VectorStoreError && (kind === undefined || error.kind === kind);
}

/**
 * Network failure detection shared by adapters: Node's fetch ("fetch failed" with a cause code), sockets and gRPC.
 * Returns true for errors that mean "the database cannot be reached", not for HTTP error responses.
 */
export function looksUnreachable(error: unknown): boolean {
  const codes = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT",
    "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "DEPTH_ZERO_SELF_SIGNED_CERT", "CERT_HAS_EXPIRED"]);
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    const value = current as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
    if (typeof value.code === "string" && codes.has(value.code)) return true;
    if (value.name === "ChromaConnectionError") return true;
    if (typeof value.message === "string" && /fetch failed|ECONNREFUSED|ENOTFOUND|getaddrinfo|socket hang up|14 UNAVAILABLE/i.test(value.message)) return true;
    current = value.cause;
  }
  return false;
}
