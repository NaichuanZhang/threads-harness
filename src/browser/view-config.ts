// Where the live view listens, and the address its links use.

const DEFAULT_PORT = 3000;
/** Only this machine can connect unless the operator says otherwise. */
const DEFAULT_HOST = "127.0.0.1";

type Env = Record<string, string | undefined>;

export function viewPort(env: Env = process.env): number {
  const port = Number(env.BROWSER_VIEW_PORT);
  return Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT;
}

export function viewHost(env: Env = process.env): string {
  return env.BROWSER_VIEW_HOST?.trim() || DEFAULT_HOST;
}

/** Base of every live-view link, without a trailing slash. */
export function viewBaseUrl(env: Env = process.env): string {
  return (env.BROWSER_VIEW_URL?.trim() || `http://localhost:${viewPort(env)}`).replace(/\/+$/, "");
}
