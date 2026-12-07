import { errorText } from "../observability/errorText.js";
import { InstallerError } from "./installerClient.js";
import { StreamTimeoutError } from "./ndjson.js";
import type { InstallationError, InstallationErrorCode } from "./types.js";

/** An error of a step that knows its code and what to do already. */
export class InstallationStepError extends Error {
  constructor(readonly code: InstallationErrorCode, message: string, readonly hint?: string) {
    super(message);
    this.name = "InstallationStepError";
  }
}

const CERTIFICATE = new RegExp([
  "SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "x509",
  "self[- ]signed certificate", "unable to get (local )?issuer certificate", "unable to verify the first certificate",
].join("|"), "i");
const NO_SPACE = /ENOSPC|no space left|not enough free disk space/i;
const NETWORK = new RegExp([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH", "EPIPE", "CONNECT_TIMEOUT",
  "fetch failed", "socket hang up", "no such host", "dial tcp", "i/o timeout", "connection (refused|reset)", "network is unreachable",
].join("|"), "i");

const CERTIFICATE_HINT = "A proxy of your network re-signs the connection (TLS inspection) and the containers do not trust its certificate yet. "
  + "Add this line to .env: EXTRA_CA_CERTS=<path of this computer's CA bundle>, for example "
  + "EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt. Then run `docker compose up -d` and try again.";
/** Docker downloads images itself, with the certificates of the computer and not of a container. */
const DOCKER_CERTIFICATE_HINT = "A proxy of your network re-signs the connection (TLS inspection) and Docker does not trust its certificate. "
  + "Add the certificate to this computer's trusted certificates, restart Docker and try again.";

const HINTS: Partial<Record<InstallationErrorCode, string>> = {
  no_space: "Free up disk space on this computer, then try again.",
  network: "Check this computer's internet connection (and its proxy or VPN), then try again. A download goes on where it stopped when it can.",
  timeout: "Try again: what is downloaded already is kept.",
  installer: "Look at `docker compose logs installer` and try again.",
};

function codeOf(error: unknown, text: string): InstallationErrorCode {
  // The reason first: the helper calls a certificate Docker does not trust a network error.
  if (CERTIFICATE.test(text)) return "tls_inspection";
  if (NO_SPACE.test(text)) return "no_space";
  if (error instanceof InstallerError) {
    if (error.code === "no_space" || error.code === "network" || error.code === "failed") return error.code;
    return "installer";
  }
  if (error instanceof StreamTimeoutError) return "timeout";
  return NETWORK.test(text) ? "network" : "failed";
}

/** Whether a connection failed because a certificate is not trusted (a proxy that re-signs it). */
export function isCertificateError(error: unknown): boolean {
  return CERTIFICATE.test(errorText(error));
}

/** What an item shows about a failed step: the code of the API, a message and what to do. */
export function describeInstallationError(error: unknown): InstallationError {
  if (error instanceof InstallationStepError) {
    const hint = error.hint ?? HINTS[error.code];
    return { code: error.code, message: error.message, ...(hint ? { hint } : {}) };
  }
  const message = errorText(error) || "It failed.";
  const code = codeOf(error, message);
  const hint = code === "tls_inspection"
    ? error instanceof InstallerError ? DOCKER_CERTIFICATE_HINT : CERTIFICATE_HINT
    : HINTS[code];
  return { code, message, ...(hint ? { hint } : {}) };
}
