// ---------------------------------------------------------------------------
// Does this Anthropic key, or proxy and token, work? Lists models: it is free.
// ---------------------------------------------------------------------------

const ANTHROPIC_API = "https://api.anthropic.com";
const REQUEST_TIMEOUT_MS = 10_000;

export type AccessCheck = { result: "ok" } | { result: "rejected" } | { result: "unknown"; detail: string };

/** Never throws. "unknown" = it may still work: a proxy need not have this endpoint. */
export async function checkAnthropicAccess(
  { key, baseUrl = ANTHROPIC_API }: { key: string; baseUrl?: string },
  fetchFn: typeof fetch,
): Promise<AccessCheck> {
  try {
    const response = await fetchFn(`${baseUrl.replace(/\/+$/, "")}/v1/models`, {
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        // Proxies read this one; Anthropic takes it for an OAuth token and refuses.
        ...(baseUrl === ANTHROPIC_API ? {} : { authorization: `Bearer ${key}` }),
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.ok) return { result: "ok" };
    if (response.status === 401 || response.status === 403) return { result: "rejected" };
    return { result: "unknown", detail: `it answered ${response.status}` };
  } catch (err) {
    return { result: "unknown", detail: err instanceof Error ? err.message : String(err) };
  }
}
