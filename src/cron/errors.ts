// Tells a failure that goes away by itself from one that does not.

/** Codes from Node and undici for "there is no working connection right now". */
const CONNECTION_CODES: ReadonlySet<unknown> = new Set([
  "EAI_AGAIN",
  "EADDRNOTAVAIL",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTDOWN",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/**
 * Codes from Node for an answer that is not from the real server. A network that
 * wants a login first, as in a hotel, answers in its place until that is done.
 */
const CERTIFICATE_CODES: ReadonlySet<unknown> = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "EPROTO",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_TLS_HANDSHAKE_TIMEOUT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

function isConnectionCode(code: unknown): boolean {
  if (CONNECTION_CODES.has(code) || CERTIFICATE_CODES.has(code)) return true;
  return typeof code === "string" && code.startsWith("ERR_SSL_");
}

/** True for no network, a lost, timed-out or untrusted connection, and a 5xx answer. */
export function isTemporaryError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { name, code, status, cause, errors } = err as Record<string, unknown>;
  if (typeof status === "number") return status >= 500;
  // discord.js aborts a request that takes too long.
  if (name === "AbortError" || isConnectionCode(code)) return true;
  // fetch() keeps the reason in `cause`. Node lists one error for each address
  // it tried in `errors`.
  return isTemporaryError(cause) || (Array.isArray(errors) && errors.some(isTemporaryError));
}

/**
 * A connection problem while a message was on its way. The message may have
 * arrived, so the run is not tried again.
 */
export class MaybeDeliveredError extends Error {}

/** The message of an error, or its code when it has none (as when every address of a host failed). */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.message || String((err as { code?: unknown }).code ?? err.name);
}
