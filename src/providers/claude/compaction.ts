// When Claude's CLI summarises a conversation to make room, and what to change when
// it has to do that too often.
//
// The CLI takes the smaller of the model's window and the one it is given, keeps up to
// 20,000 tokens of it free for a reply, and summarises at a percentage of the rest, but
// at least 13,000 tokens before its end. compaction-cli.test.ts checks this with the
// real CLI. Its getContextUsage() shows the window but not the percentage, so do not
// check the limit with that.
//
// The percentage counts for every model in the process, those of subagents included,
// while each model can have a window of its own. So a share of a model's real window
// (`CompactAt`) goes in as a window: the one that has its limit there. The percentage
// stays high, or a small model that nobody told us of would be summarised far too early.

import type { Settings } from "@anthropic-ai/claude-agent-sdk";
import { compactAtPercent, DEFAULT_COMPACT_PCT } from "../../sdk/env.js";
import type { ModelServer } from "../../shared/local-model.js";
import { bareName } from "../../shared/model-id.js";
import { canGoHigher, leastFor, RAISE_IT, wantedTokens, type CompactAt } from "../compact-at.js";
import type { Compaction, ModelRoom, RunsOn, StartOptions } from "../types.js";

/**
 * The window in the operator's own terms (`"env"`), unless they set one. With 80%, a 1M
 * model is summarised at 304,000 tokens and a 200K one at 144,000.
 *
 * The CLI needs both. A percentage alone makes it drop the 400,000 window it uses by
 * itself behind a proxy, so it summarises later than without one, and it does nothing
 * on a 200K model. The CLI ignores "0" for both.
 */
export const DEFAULT_AUTO_COMPACT_WINDOW = "400000";

const REPLY_TOKENS = 20_000;
const LAST_TOKENS = 13_000;
/** The CLI raises a smaller setting to this. */
const SMALLEST_WINDOW = 100_000;
/** What every Claude model takes. A setting below it is what limits a conversation, not the model. */
const EVERY_MODEL_TAKES = 200_000;
/** The CLI takes a model it does not know for one of this size. */
const ASSUMED_WINDOW = 1_000_000;
/** With this, a 200K model that nobody told us of is summarised where it usually would be. */
const USUAL_CLI_PERCENT = 78;
/** The least while a CLI runs: a 200K model of a subagent still gets 90,000 tokens then. */
const LEAST_CLI_PERCENT = 50;

/**
 * Measured, with a CLAUDE.md of 42,000 characters: 28,600 tokens before the first
 * word, 8,400 of summary and 17,300 of the last tool result, which stays. A lean
 * session starts at some 4,000.
 */
const LEFT_AFTER = 60_000;
const LEFT_AFTER_LEAN = 6_000;

const windowSetting = (env: NodeJS.ProcessEnv): string => env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || DEFAULT_AUTO_COMPACT_WINDOW;

const SIZES: Readonly<Record<string, number>> = { k: 1_000, m: 1_000_000 };

/** A number of tokens as the CLI reads it: 200000, 200k or 1M. */
function readSize(text: string): number {
  const size = text.trim().toLowerCase();
  const unit = SIZES[size.slice(-1)];
  return Math.round(unit ? parseFloat(size) * unit : Number(size));
}

/** The operator's window as the CLI reads it. Undefined for "0" and for what is no size. */
function windowCap(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const tokens = readSize(windowSetting(env));
  return tokens > 0 ? Math.max(tokens, SMALLEST_WINDOW) : undefined;
}

/**
 * One window per model that the CLI can tell apart: ids that differ in their provider,
 * date or size only are one for it. Of two sizes, the one that starts.
 * When neither does, the smaller: too early is better than past the end.
 */
function windowPerModel(windows: Readonly<Record<string, number>>, starting: string): [string, number][] {
  const own = new Map<string, [string, number]>();
  for (const [id, tokens] of Object.entries(windows)) {
    const known = own.get(bareName(id));
    if (id === starting || !known || (known[0] !== starting && tokens < known[1])) own.set(bareName(id), [id, tokens]);
  }
  return [...own.values()];
}

/** What is left of a window for the conversation. */
const usableOf = ({ window, maxOutput = REPLY_TOKENS }: ModelRoom & { window: number }): number =>
  Math.max(0, window - Math.min(maxOutput, REPLY_TOKENS));

/** The highest limit there is, whatever the percentage. */
const mostOf = (usable: number): number => Math.max(0, usable - LAST_TOKENS);

/** The percentage of `usable` that gives this limit. The CLI takes 0 as not set. */
const cliPercent = (usable: number, limit: number): number =>
  limit >= mostOf(usable) ? 100 : Math.max(1, Math.round((limit / usable) * 10_000) / 100);

type Env = Record<string, string>;
type Windows = Readonly<Record<string, number>>;

export const percentSetting = (percent: number): Env => ({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(percent) });

/** How the CLI is told when to summarise. */
export interface CliLimits {
  percent: number;
  env: Env;
  settings?: Pick<Settings, "autoCompactWindow" | "modelSettings">;
  /**
   * The percentage with which this model has its limit in the CLI that was started so.
   * Undefined when none does: it takes no other windows while it runs.
   */
  percentFor(model: string, at: CompactAt): number | undefined;
  /** Below this percentage, start the CLI again instead: it counts for its other models too. */
  leastPercent: number;
}

const limitOf = (takes: number, at: CompactAt): number | undefined =>
  claudeCompaction.limit(claudeCompaction.cloudRoom(takes, at), at);

/** The window that has its limit where this model is to be summarised. */
function windowWithLimit(takes: number, at: CompactAt, percent: number): number {
  const limit = limitOf(takes, at) ?? takes;
  return Math.min(takes, REPLY_TOKENS + Math.max(limit + LAST_TOKENS, Math.ceil((limit / percent) * 100)));
}

/**
 * `other` counts for each model without a window of its own. For every model at the
 * start, because a CLI that runs takes a new model but no new windows.
 */
function withWindows(percent: number, other: number, perModel: Windows, { model, takes }: { model: string; takes: Windows }): CliLimits {
  const own = Object.entries(perModel).filter(([, tokens]) => tokens !== other);
  const givenTo = new Map(own.map(([id, tokens]) => [bareName(id), Math.max(tokens, SMALLEST_WINDOW)]));
  return {
    percent,
    leastPercent: LEAST_CLI_PERCENT,
    settings: {
      autoCompactWindow: other,
      modelSettings: Object.fromEntries(own.map(([id]) => [id, { autoCompactWindow: givenTo.get(bareName(id)) }])),
    },
    env: {
      ...percentSetting(percent),
      // It would win over the settings, where each model can have its own.
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: "",
      // The settings take no less than 100,000. This does, but counts for every model the CLI does not know.
      ...(takes[model] < SMALLEST_WINDOW ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(takes[model]) } : {}),
    },
    percentFor(id, at) {
      const window = takes[id] ?? ASSUMED_WINDOW;
      const usable = usableOf({ window: Math.min(window, givenTo.get(bareName(id)) ?? other) });
      const limit = limitOf(window, at);
      return limit === undefined || limit > mostOf(usable) ? undefined : cliPercent(usable, limit);
    },
  };
}

/** By the operator's variables. The CLI decides what they leave to it. */
function operatorLimits(model: string, takes: Windows): CliLimits {
  // The CLI takes "0" as not set.
  const percent = compactAtPercent() ?? 0;
  const cap = windowCap();
  if (cap === undefined) return { percent, leastPercent: 0, env: percentSetting(percent), percentFor: () => undefined };
  const smaller = windowPerModel(takes, model).filter(([, tokens]) => tokens < cap);
  return withWindows(percent, cap, Object.fromEntries(smaller), { model, takes });
}

/** By a share of each model's own window. */
function shareLimits(model: string, takes: Windows, at: number | "usual"): CliLimits {
  const starting = takes[model] ?? ASSUMED_WINDOW;
  // Higher only where the model that starts has no window large enough for its limit.
  const percent = Math.max(USUAL_CLI_PERCENT, cliPercent(usableOf({ window: starting }), limitOf(starting, at) ?? starting));
  const perModel = windowPerModel(takes, model).map(([id, tokens]) => [id, windowWithLimit(tokens, at, percent)]);
  return withWindows(percent, windowWithLimit(ASSUMED_WINDOW, at, percent), Object.fromEntries(perModel), { model, takes });
}

/** A server has one model, and local.ts tells the CLI its window. So the percentage does it alone. */
function serverLimits(server: ModelServer, at: CompactAt): CliLimits {
  const room = claudeCompaction.serverRoom(server);
  const percentFor = (_: string, wanted: CompactAt) => {
    const limit = claudeCompaction.limit(room, wanted);
    return limit === undefined ? undefined : cliPercent(usableOf({ ...room, window: server.contextTokens }), limit);
  };
  const percent = (at === "env" ? compactAtPercent() : percentFor(server.model, at)) ?? 0;
  return { percent, leastPercent: 0, env: percentSetting(percent), percentFor };
}

export function cliLimits({ model, modelWindows = {}, local, tuning }: Pick<StartOptions, "model" | "modelWindows" | "local" | "tuning">): CliLimits {
  const at = tuning.compactAt ?? "usual";
  if (local) return serverLimits(local, at);
  return at === "env" ? operatorLimits(model, modelWindows) : shareLimits(model, modelWindows, at);
}

/** The settings that make the limit lower than it has to be, with their values. */
function lowSettings({ server, window = EVERY_MODEL_TAKES }: RunsOn, env: NodeJS.ProcessEnv): string[] {
  const cap = server ? undefined : windowCap(env);
  const percent = compactAtPercent(env);
  return [
    ...(cap !== undefined && cap < Math.min(window, EVERY_MODEL_TAKES) ? [`\`CLAUDE_CODE_AUTO_COMPACT_WINDOW\` (now ${windowSetting(env)})`] : []),
    ...(percent !== undefined && percent < DEFAULT_COMPACT_PCT ? [`\`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE\` (now ${percent})`] : []),
  ];
}

function serverAdvice({ name, lean }: ModelServer): string {
  // The one server that is set in .env. LOCAL_SERVER itself cannot be imported here, see registry.ts.
  const isLocal = name === "local";
  const size = isLocal ? "`LOCAL_LLM_CONTEXT` in .env" : `\`contextTokens\` of \`${name}\` in data/config.json`;
  const less = isLocal ? "`LOCAL_LLM_LEAN=on`" : "`lean: true`";
  return `Raise ${size} if the server takes more${lean ? "" : `, or set ${less} to load less`}.`;
}

function advice(on: RunsOn): string {
  const notes = "Shorter CLAUDE.md files help too.";
  const low = on.compactAt === "env" ? lowSettings(on, process.env) : [];
  if (low.length > 0) return `Raise ${low.join(" and ")} in .env and restart the bot, or set a share with \`/autocompact\`. ${notes}`;
  const { cloudRoom, serverRoom, limit } = claudeCompaction;
  const roomFor = (at: CompactAt) => (on.server ? serverRoom(on.server) : cloudRoom(on.window, at));
  const at = on.compactAt ?? "usual";
  const tips = [
    ...(canGoHigher(limit(roomFor(at), at), limit(roomFor(100), 100)) ? [RAISE_IT] : []),
    ...(on.server ? [serverAdvice(on.server)] : []),
  ];
  return tips.length > 0 ? [...tips, notes].join(" ") : "Shorten the CLAUDE.md files, or use a model with a larger context window.";
}

const leftAfter = (server?: Pick<ModelServer, "lean">): number => (server?.lean ? LEFT_AFTER_LEAN : LEFT_AFTER);

export const claudeCompaction: Compaction = {
  limit({ window, maxOutput, least = leastFor(LEFT_AFTER) }, at) {
    if (window === undefined) return undefined;
    const usable = usableOf({ window, maxOutput });
    if (at !== "env") return Math.min(Math.max(wantedTokens(window, at), least), mostOf(usable));
    const percent = compactAtPercent();
    return percent === undefined ? undefined : Math.min(Math.floor((usable * percent) / 100), mostOf(usable));
  },
  cloudRoom(window, at) {
    const cap = at === "env" ? windowCap() : ASSUMED_WINDOW;
    if (window === undefined || at !== "env") return { window: window ?? cap };
    return { window: Math.min(window, cap ?? window) };
  },
  serverRoom: ({ contextTokens, maxOutputTokens, lean }) => ({ window: contextTokens, maxOutput: maxOutputTokens, least: leastFor(leftAfter({ lean })) }),
  leftAfter,
  advice,
};

/** The CLI's own hint is for a person at a terminal: smaller reads, or /clear. */
const THRASHING = /^Autocompact is thrashing\b/;

export const isThrashing = (said: string): boolean => THRASHING.test(said);

/** What the channel reads when the CLI gives up: three summaries in a row with hardly a request in between. */
export function thrashingText(on: RunsOn): string {
  return (
    "I stopped, because this conversation has to be summarised again and again: what is always loaded " +
    "(instructions, tools, CLAUDE.md files), the summary and the last tool result leave too little room to work. " +
    `${advice(on)} Asking for large files in smaller parts can get this one going again.`
  );
}
