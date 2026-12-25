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

/** True for no network, a lost or timed-out connection, and a 5xx answer. */
export function isTemporaryError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { name, code, status, cause, errors } = err as Record<string, unknown>;
  if (typeof status === "number") return status >= 500;
  // discord.js aborts a request that takes too long.
  if (name === "AbortError" || CONNECTION_CODES.has(code)) return true;
  // fetch() keeps the reason in `cause`. Node lists one error for each address
  // it tried in `errors`.
  return isTemporaryError(cause) || (Array.isArray(errors) && errors.some(isTemporaryError));
}

/** The message of an error, or its code when it has none (as when every address of a host failed). */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.message || String((err as { code?: unknown }).code ?? err.name);
}
