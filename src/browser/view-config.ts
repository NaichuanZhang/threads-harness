// Where the live view listens, and the address its links use.

const DEFAULT_PORT = 3000;
/** Only this machine can connect unless the operator says otherwise. */
const DEFAULT_HOST = "127.0.0.1";

type Env = Record<string, string | undefined>;

/**
 * What these settings were called while the web dashboard served the live view.
 * An install that was updated still has the old name in its `.env`, so it counts
 * until the new one is set.
 */
export const OLD_VIEW_SETTINGS = {
  BROWSER_VIEW_PORT: "GATEWAY_PORT",
  BROWSER_VIEW_HOST: "GATEWAY_HOST",
  BROWSER_VIEW_URL: "GATEWAY_PUBLIC_URL",
} as const;

function setting(env: Env, name: keyof typeof OLD_VIEW_SETTINGS): string | undefined {
  return env[name]?.trim() || env[OLD_VIEW_SETTINGS[name]]?.trim() || undefined;
}

export function viewPort(env: Env = process.env): number {
  const port = Number(setting(env, "BROWSER_VIEW_PORT"));
  return Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT;
}

export function viewHost(env: Env = process.env): string {
  return setting(env, "BROWSER_VIEW_HOST") ?? DEFAULT_HOST;
}

/** Base of every live-view link, without a trailing slash. */
export function viewBaseUrl(env: Env = process.env): string {
  return (setting(env, "BROWSER_VIEW_URL") ?? `http://localhost:${viewPort(env)}`).replace(/\/+$/, "");
}
