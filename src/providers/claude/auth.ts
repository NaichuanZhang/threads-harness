// How Claude is signed in, in the CLI's own order of preference.
//
// The bot never runs a sign-in to a subscription itself: Anthropic does not allow
// that. The operator does it with `claude setup-token`, and the bot only passes
// the token on to the CLI. Nothing here returns or logs a credential.

import type { TuningKind } from "../../sdk/tuning.js";
import type { ProviderAuth, ProviderStatus, TuningDefault } from "../types.js";

type Env = NodeJS.ProcessEnv;

export const PLAN_TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";

const CLOUD_FLAGS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_GATEWAY",
] as const;

const isOn = (value: string | undefined) => /^(1|true|yes|on)$/i.test(value?.trim() ?? "");

/** True when requests go to Anthropic's own API rather than a proxy. */
export function isAnthropicApi(baseUrl: string | undefined = process.env.ANTHROPIC_BASE_URL): boolean {
  if (!baseUrl) return true;
  try {
    return new URL(baseUrl).hostname === "api.anthropic.com";
  } catch {
    return false;
  }
}

/** Can the bot call the Messages API itself, without going through the CLI? */
export function hasDirectApi(env: Env = process.env): boolean {
  return Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN);
}

/**
 * "none" can still work: the CLI then uses the login saved on this machine, if there is one.
 * That can be a plan or a Console account billed per token, and there is no telling which.
 */
export function claudeAuth(env: Env = process.env): ProviderAuth {
  if (CLOUD_FLAGS.some((name) => isOn(env[name]))) return "cloud";
  if (env.SDK_ANTHROPIC_API_KEY || hasDirectApi(env)) return "api";
  if (!isAnthropicApi(env.SDK_ANTHROPIC_BASE_URL || env.ANTHROPIC_BASE_URL || "")) return "api";
  return env[PLAN_TOKEN] ? "plan" : "none";
}

const SUMMARY: Record<ProviderAuth, string> = {
  api: "API key or proxy",
  cloud: "cloud provider",
  plan: "your plan",
  none: "no key or token set, so only a Claude login saved on this machine would work",
};

export function claudeStatus(env: Env = process.env): ProviderStatus {
  const auth = claudeAuth(env);
  const unused = env[PLAN_TOKEN] && auth !== "plan";
  return {
    summary: SUMMARY[auth],
    warnings: unused
      ? [`${PLAN_TOKEN} is set but not used: the ${SUMMARY[auth]} comes first and is billed separately. Remove it from .env to use your plan.`]
      : [],
  };
}

/** The CLI keeps the cache for an hour on a plan, and for 5 minutes when tokens are paid for. */
export function claudeTuningDefault(kind: TuningKind, env: Env = process.env): TuningDefault {
  if (kind === "effort") return {};
  if (isOn(env.ENABLE_PROMPT_CACHING_1H)) return { value: "1h", source: "`ENABLE_PROMPT_CACHING_1H` env" };
  return claudeAuth(env) === "plan" ? { value: "1h", source: "automatic on a plan" } : { value: "5m" };
}
