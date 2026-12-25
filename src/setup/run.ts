// ---------------------------------------------------------------------------
// `npm run setup`: from a fresh clone to a bot that can start.
//
// Asks for what only the user has (a bot token, a model key), checks each with
// the service it belongs to, and finds out the rest: who the operator is and
// the invite link. Every answer is saved once it is checked, so it can be stopped
// and run again at any point, also on a configured install.
// ---------------------------------------------------------------------------

import { parseAppConfig } from "../shared/config.js";
import { checkAnthropicAccess, type AccessCheck } from "./anthropic-access.js";
import {
  appIdFromToken,
  botPageUrl,
  discordApi,
  DiscordTokenRejected,
  inviteUrl,
  type DiscordApi,
  type DiscordApp,
} from "./discord-app.js";
import { isSafeEnvValue } from "./env-file.js";
import { openConfigFile, openEnvFile, type ConfigFile, type EnvFile } from "./files.js";
import type { Prompts } from "./prompts.js";

export type SetupPaths = { env: string; envTemplate: string; config: string; configTemplate: string };

export type SetupOptions = {
  prompts: Prompts;
  fetch: typeof fetch;
  paths: SetupPaths;
  /** The terminal's own environment, before `.env` was loaded into it. */
  shellEnv: NodeJS.ProcessEnv;
};

type Context = SetupOptions & { env: EnvFile; config: ConfigFile };

/** Any of these comes before a subscription, and is billed. */
const KEY_OR_PROXY = ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"];
const PLAN_TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";
const SETTINGS = ["DISCORD_BOT_TOKEN", "OPERATOR_USER_ID", ...KEY_OR_PROXY, PLAN_TOKEN];

/** What shared/config.ts accepts as a Discord id. */
const USER_ID = /^\d{15,22}$/;

export async function runSetup(options: SetupOptions): Promise<void> {
  const { paths, prompts } = options;
  const ctx: Context = {
    ...options,
    env: openEnvFile(paths.env, paths.envTemplate),
    config: openConfigFile(paths.config, paths.configTemplate),
  };
  const configuredBefore = ctx.env.get("DISCORD_BOT_TOKEN") !== undefined && ctx.config.operator() !== undefined;

  prompts.say("Each answer is saved once it is checked. Stop with Ctrl+C and run this again at any time.");
  prompts.say("\n1. Discord bot");
  const { api, app } = await connectBot(ctx);
  const readsMessages = await waitForIntent(ctx, api, app);
  prompts.say("\n2. You");
  await chooseOperator(ctx, app);
  prompts.say("\n3. Claude");
  const hasModel = await chooseModelAccess(ctx);
  prompts.say("\n4. Your server");
  await waitForServer(ctx, api, app);

  finish(ctx, { readsMessages, hasModel, configuredBefore });
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

async function connectBot({ prompts, env, fetch }: Context): Promise<{ api: DiscordApi; app: DiscordApp }> {
  let token = env.get("DISCORD_BOT_TOKEN");
  if (token && !(await prompts.confirm("Keep the bot token that is in .env?"))) token = undefined;
  if (!token) {
    prompts.say(
      [
        "   a. Create an application: https://discord.com/developers/applications",
        "   b. On its Bot page, turn on Message Content Intent and save.",
        "   c. On the same page, choose Reset Token and copy the token.",
      ].join("\n"),
    );
  }
  for (;;) {
    token ??= await prompts.secret("Paste the bot token:");
    if (appIdFromToken(token)) {
      const api = discordApi(token, fetch);
      try {
        const app = await api.app();
        env.set({ DISCORD_BOT_TOKEN: token });
        prompts.say(`Connected to the application "${app.name}".`);
        return { api, app };
      } catch (err) {
        if (!(err instanceof DiscordTokenRejected)) throw err;
        prompts.say("Discord rejected that token. Resetting it on the Bot page gives you a new one.");
      }
    } else {
      prompts.say("That does not look like a bot token: it has three parts with dots between them.");
    }
    token = undefined;
  }
}

/** Repeat a question until the check passes or the user types skip. */
async function waitUntil(prompts: Prompts, first: string, again: string, check: () => Promise<boolean>): Promise<boolean> {
  for (let question = first; ; question = again) {
    const answer = await prompts.ask(question);
    if (answer.toLowerCase() === "skip") return false;
    if (await check()) return true;
  }
}

async function waitForIntent({ prompts }: Context, api: DiscordApi, app: DiscordApp): Promise<boolean> {
  if (app.readsMessages) return true;
  prompts.say(`Message Content Intent is off, and the bot cannot start without it: ${botPageUrl(app.id)}`);
  return waitUntil(
    prompts,
    "Turn on Message Content Intent, save, then press Enter (or type skip):",
    "It is still off. Did you save? Press Enter to check again (or type skip):",
    async () => (await api.app()).readsMessages,
  );
}

async function chooseOperator({ prompts, env, config }: Context, app: DiscordApp): Promise<void> {
  // Read by the bot's own rules. Never copied over a saved operator: that would outlive the variable.
  const fromEnv = parseAppConfig({}, { OPERATOR_USER_ID: env.get("OPERATOR_USER_ID") }).discord.operatorUserId;
  if (fromEnv) {
    prompts.say(`OPERATOR_USER_ID in .env gives control to ${fromEnv}. Remove that line to choose here.`);
    if (!config.operator()) config.setOperator(fromEnv);
    return;
  }
  const current = config.operator();
  if (current && (await prompts.confirm(`Keep ${current} as the Discord user who controls the bot?`))) return;

  prompts.say("Whoever controls the bot has a shell on this machine. The bot ignores everyone else.");
  const { owner } = app;
  if (owner && owner.id !== current) {
    const isUser = await prompts.confirm(`The application belongs to ${owner.name} (${owner.id}). Is that you?`);
    if (isUser) return config.setOperator(owner.id);
  }
  prompts.say("To find your id: turn on Developer Mode in Discord, right-click your name, Copy User ID.");
  for (;;) {
    const id = await prompts.ask("Your Discord user id:");
    if (USER_ID.test(id) && !config.isExampleId(id)) return config.setOperator(id);
    prompts.say("That is not a Discord user id: it is a number of 15 to 22 digits.");
  }
}

/** Offers the subscription whose token is in .env. A key or proxy would come before it, so that has to go. */
async function choosesPlan({ prompts, env }: Context, keyOrProxy: string | undefined): Promise<boolean> {
  if (!env.get(PLAN_TOKEN)) return false;
  if (keyOrProxy) prompts.say(`.env has a Claude subscription's token, but ${keyOrProxy} comes first and is billed.`);
  const chosen = keyOrProxy
    ? await prompts.confirm(`Use the subscription instead, and remove ${keyOrProxy} from .env?`, false)
    : await prompts.confirm("Keep using the Claude subscription whose token is in .env?");
  // Without a key as well: even the example one would come first.
  if (chosen) env.set(Object.fromEntries(KEY_OR_PROXY.map((name) => [name, undefined])));
  return chosen;
}

/** False = skipped, so the bot has no way to reach Claude yet. */
async function chooseModelAccess(ctx: Context): Promise<boolean> {
  const { prompts, env, fetch } = ctx;
  const baseUrl = env.get("ANTHROPIC_BASE_URL");
  const saved = env.get("ANTHROPIC_AUTH_TOKEN") ?? env.get("ANTHROPIC_API_KEY");
  if (await choosesPlan(ctx, baseUrl ? `the proxy ${baseUrl}` : saved && "the Anthropic key")) return true;
  if (saved) {
    const what = baseUrl ? `the proxy ${baseUrl} and its token` : "the Anthropic key that is in .env";
    if (await prompts.confirm(`Keep ${what}?`)) {
      const check = await checkAnthropicAccess({ key: saved, baseUrl }, fetch);
      prompts.say(describe(check, baseUrl));
      if (check.result !== "rejected") return true;
    }
  }
  prompts.say('For your own Claude subscription, type skip and see "Signing in to Claude" in docs/configuration.md.');
  for (;;) {
    const key = await prompts.secret("Paste an Anthropic API key (Enter to use a proxy, or type skip):");
    if (key.toLowerCase() === "skip") {
      // The example key would look like a real one to a session.
      if (!saved) env.set({ ANTHROPIC_API_KEY: undefined });
      return (saved ?? env.get(PLAN_TOKEN)) !== undefined;
    }
    const access = key ? { key, baseUrl: undefined } : await askProxy(prompts);
    if (!isSafeEnvValue(access.key)) {
      prompts.say("That is empty, or has a space or another character that .env cannot hold.");
    } else if (await accepts(prompts, fetch, access)) {
      env.set({
        ANTHROPIC_API_KEY: access.baseUrl ? undefined : access.key,
        ANTHROPIC_BASE_URL: access.baseUrl,
        ANTHROPIC_AUTH_TOKEN: access.baseUrl ? access.key : undefined,
      });
      return true;
    }
  }
}

async function askProxy(prompts: Prompts): Promise<{ key: string; baseUrl: string }> {
  for (;;) {
    // Without /v1 at the end: every client adds it.
    const baseUrl = (await prompts.ask("Proxy URL:")).replace(/\/+$/, "").replace(/\/v1$/, "");
    if (/^https?:\/\/[^/]/.test(baseUrl) && isSafeEnvValue(baseUrl)) {
      return { baseUrl, key: await prompts.secret("Proxy token:") };
    }
    prompts.say("That is not a URL such as https://proxy.example.com");
  }
}

function describe(check: AccessCheck, baseUrl?: string): string {
  const who = baseUrl ? "The proxy" : "Anthropic";
  if (check.result === "ok") return `${who} accepts it.`;
  if (check.result === "rejected") return `${who} rejected that ${baseUrl ? "token" : "key"}.`;
  return `Could not check it: ${check.detail}.`;
}

/** Saving replaces what was there, so an answer that could not be checked needs a yes. */
async function accepts(
  prompts: Prompts,
  fetchFn: typeof fetch,
  access: { key: string; baseUrl?: string },
): Promise<boolean> {
  const check = await checkAnthropicAccess(access, fetchFn);
  const outcome = describe(check, access.baseUrl);
  if (check.result === "unknown") return prompts.confirm(`${outcome} Save it anyway?`, false);
  prompts.say(outcome);
  return check.result === "ok";
}

async function waitForServer({ prompts }: Context, api: DiscordApi, app: DiscordApp): Promise<void> {
  let servers = await api.serverNames();
  if (servers.length === 0) {
    prompts.say(`Open this link and choose a server. A new, private one is best:\n${inviteUrl(app.id)}`);
    await waitUntil(
      prompts,
      "Add the bot there, then press Enter (or type skip):",
      "The bot is not in a server yet. Press Enter to check again (or type skip):",
      async () => (servers = await api.serverNames()).length > 0,
    );
  }
  if (servers.length > 0) prompts.say(`The bot is in: ${servers.join(", ")}`);
}

function finish(
  { prompts, env, config, shellEnv }: Context,
  done: { readsMessages: boolean; hasModel: boolean; configuredBefore: boolean },
): void {
  const saved = (name: string) => env.get(name) ?? (name === "OPERATOR_USER_ID" ? config.operator() : undefined);
  const unused = KEY_OR_PROXY.some((name) => env.get(name)) ? PLAN_TOKEN : undefined;
  const overriding = SETTINGS.filter((name) => shellEnv[name] && shellEnv[name] !== saved(name) && name !== unused);
  if (overriding.length > 0) {
    prompts.say(
      `\nThis terminal also sets ${overriding.join(", ")}, which wins over what is saved.\n` +
        `Before you start the bot from here, run: unset ${overriding.join(" ")}`,
    );
  }
  if (!done.readsMessages) prompts.say("\nThe bot will not start until you turn on Message Content Intent.");
  if (!done.hasModel) {
    prompts.say(
      "\nThe bot cannot answer until .env has an Anthropic key, a proxy and its token, or a Claude\n" +
        "subscription's token, or until you set up Codex with npm run codex:setup.",
    );
  }
  prompts.say(
    [
      "\nDone. Start the bot:\n",
      "  npm run dev\n",
      "Then @mention it in a channel, and it answers in a new thread. Or send it a DM.",
      ...(done.configuredBefore ? ["If it is already running, restart it: .env is only read at the start."] : []),
    ].join("\n"),
  );
}
