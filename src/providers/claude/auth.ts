// What Claude runs on: an API key or a proxy, a cloud account, or nothing.
// Nothing here returns or logs a credential.

import type { TuningKind } from "../../sdk/tuning.js";
import type { ProviderAuth, ProviderStatus, TuningDefault } from "../types.js";

type Env = NodeJS.ProcessEnv;
/** Never "plan": see types.ts. */
type ClaudeAuth = Exclude<ProviderAuth, "plan">;

/** The switches that send the CLI to a cloud provider, whatever key or proxy is set. */
export const CLOUD_SWITCHES: readonly string[] = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
];

/** As the CLI reads a switch. Any other value, such as `0`, is off. */
export const isOn = (value: string | undefined) => /^(1|true|yes|on)$/i.test(value?.trim() ?? "");

const cloudSwitchesOn = (env: Env): string[] => CLOUD_SWITCHES.filter((name) => isOn(env[name]));

/** Can the bot call the Messages API itself, without going through the CLI? */
export function hasDirectApi(env: Env = process.env): boolean {
  return Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN);
}

const hasKey = (env: Env): boolean => Boolean(env.SDK_ANTHROPIC_API_KEY || hasDirectApi(env));

/**
 * A proxy's URL without its token is "none": the CLI needs the token too. With
 * "none" the CLI can still find somebody's own login on the machine. That is not
 * a setup for a bot, so it counts as nothing.
 */
export function claudeAuth(env: Env = process.env): ClaudeAuth {
  if (cloudSwitchesOn(env).length > 0) return "cloud";
  return hasKey(env) ? "api" : "none";
}

const SUMMARY: Record<ClaudeAuth, string> = {
  api: "API key or proxy",
  cloud: "cloud account",
  none: "no API key, proxy or cloud account",
};

const NEEDS_ACCESS =
  "Claude needs an API key, a proxy with its token, or a cloud account. " +
  'See "What Claude runs on" in docs/configuration.md.';

/** Do the agents use the connection that the bot itself does? Not with a cloud account, or an address of their own. */
export const isSameConnection = (env: Env = process.env): boolean =>
  claudeAuth(env) !== "cloud" && (!env.SDK_ANTHROPIC_BASE_URL || env.SDK_ANTHROPIC_BASE_URL === env.ANTHROPIC_BASE_URL);

/** People who use Claude Code at work often have a cloud switch in their shell, and the bot inherits it. */
function passedByWarnings(env: Env): string[] {
  const switches = cloudSwitchesOn(env);
  if (switches.length === 0 || !hasKey(env)) return [];
  return [
    `With ${switches.join(" and ")} on, Claude conversations go to that provider, not to your Anthropic key or proxy. ` +
      "If you do not want that, unset it in your shell, or remove it from .env. Then stop the bot and start it again.",
  ];
}

export function claudeStatus(env: Env = process.env): ProviderStatus {
  const auth = claudeAuth(env);
  return { summary: SUMMARY[auth], warnings: passedByWarnings(env), ...(auth === "none" ? { missing: NEEDS_ACCESS } : {}) };
}

/** For the CLI's "Please run /login" and the like: the bot has no such command, and a login is not what it needs. */
export function signInProblem(env: Env = process.env): string {
  if (claudeAuth(env) === "none") return NEEDS_ACCESS;
  return "The key or token for Claude was refused. Use another one, or a cloud account.";
}

/**
 * What applies while `/cache` and `/effort` are not set. An hour: people often
 * answer after more than five minutes, and then the whole conversation is written
 * to the cache again, which costs more than the higher price of the longer time.
 * Nobody answers most scheduled jobs, so they get the five minutes.
 */
export function claudeTuningDefault(kind: TuningKind, env: Env = process.env, scheduled = false): TuningDefault {
  if (kind === "effort") return {};
  // In the order the CLI looks at them.
  if (isOn(env.FORCE_PROMPT_CACHING_5M)) return { value: "5m", source: "`FORCE_PROMPT_CACHING_5M` env" };
  const hour = env.ENABLE_PROMPT_CACHING_1H?.trim();
  if (hour) return { value: isOn(hour) ? "1h" : "5m", source: "`ENABLE_PROMPT_CACHING_1H` env" };
  return scheduled ? { value: "5m", source: "started by a scheduled job" } : { value: "1h" };
}
