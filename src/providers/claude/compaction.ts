// When Claude's CLI summarises a conversation to make room, and what to change when
// it has to do that too often.
//
// The CLI takes the smaller of the model's window and CLAUDE_CODE_AUTO_COMPACT_WINDOW,
// keeps up to 20,000 tokens of it free for a reply, and summarises at a percentage of
// the rest, but at least 13,000 tokens before its end. compaction-cli.test.ts checks
// this with the real CLI. Its getContextUsage() shows the window but not the
// percentage, so do not check the limit with that.

import type { Settings } from "@anthropic-ai/claude-agent-sdk";
import { compactAtPercent, DEFAULT_COMPACT_PCT } from "../../sdk/env.js";
import type { ModelServer } from "../../shared/local-model.js";
import { parseModelFamily } from "../../shared/model-id.js";
import type { Compaction, RunsOn } from "../types.js";

/**
 * The window of a conversation, unless the operator sets one. With 80%, a 1M model is
 * summarised at 304,000 tokens and a 200K one at 144,000.
 *
 * Set the two together. A percentage alone makes the CLI drop the 400,000 window it
 * uses by itself behind a proxy, so it summarises later than without one, and it does
 * nothing on a 200K model. The CLI ignores "0" for both.
 */
export const DEFAULT_AUTO_COMPACT_WINDOW = "400000";

const REPLY_TOKENS = 20_000;
const LAST_TOKENS = 13_000;
/** The CLI raises a smaller setting to this. */
const SMALLEST_WINDOW = 100_000;
/** What every Claude model takes. A setting below it is what limits a conversation, not the model. */
const EVERY_MODEL_TAKES = 200_000;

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

/** The CLI takes ids that differ in their provider, date or size only for one model. */
function bareName(id: string): string {
  const parsed = parseModelFamily(id);
  return parsed && parsed.version[0] > 0 ? `${parsed.family}-${parsed.version.join("-")}` : id;
}

/**
 * One window per model that the CLI can tell apart. Of two sizes, the one that starts.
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

/**
 * The windows the CLI is told to use. It knows Claude's models, but takes any other for
 * a 1M one, and would then run into the end of a smaller one. For every model at the
 * start, because a CLI that runs takes a new model but no new windows. Undefined when
 * the operator left it to the CLI.
 */
export function windowOptions(
  model: string,
  windows: Readonly<Record<string, number>> = {},
): { settings: Pick<Settings, "autoCompactWindow" | "modelSettings">; env: Record<string, string> } | undefined {
  const cap = windowCap();
  if (cap === undefined) return undefined;
  const smaller = windowPerModel(windows, model).filter(([, tokens]) => tokens < cap);
  return {
    settings: {
      autoCompactWindow: cap,
      modelSettings: Object.fromEntries(smaller.map(([id, tokens]) => [id, { autoCompactWindow: Math.max(tokens, SMALLEST_WINDOW) }])),
    },
    env: {
      // It would win over the settings, where each model can have its own.
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: "",
      // The settings take no less than 100,000. This does, but counts for every model the CLI does not know.
      ...(windows[model] < SMALLEST_WINDOW ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(windows[model]) } : {}),
    },
  };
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

function advice(on: RunsOn, env: NodeJS.ProcessEnv = process.env): string {
  const notes = "Shorter CLAUDE.md files help too.";
  const low = lowSettings(on, env);
  if (low.length > 0) return `Raise ${low.join(" and ")} in .env and restart the bot. ${notes}`;
  if (on.server) return `${serverAdvice(on.server)} ${notes}`;
  return "Shorten the CLAUDE.md files, or use a model with a larger context window.";
}

export const claudeCompaction: Compaction = {
  limit({ window, maxOutput = REPLY_TOKENS }, percent) {
    if (window === undefined || percent === undefined) return undefined;
    const usable = window - Math.min(maxOutput, REPLY_TOKENS);
    return Math.max(0, Math.min(Math.floor((usable * percent) / 100), usable - LAST_TOKENS));
  },
  windowCap: () => windowCap(),
  serverRoom: ({ contextTokens, maxOutputTokens }) => ({ window: contextTokens, maxOutput: maxOutputTokens }),
  leftAfter: (server) => (server?.lean ? LEFT_AFTER_LEAN : LEFT_AFTER),
  advice: (on) => advice(on),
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
