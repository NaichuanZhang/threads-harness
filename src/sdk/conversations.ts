// ---------------------------------------------------------------------------
// The agents' conversations in one thread
//
// Every agent keeps its own record of a conversation, and cannot read another's.
// So a thread that moves between agents has several: the current one, whose fields
// are on the thread's settings row, and those put aside, in a list on the same row.
// One that was put aside is taken up again when the thread returns to its agent,
// and is told what it missed (handover.ts).
//
// Pure: settings in, settings out.
// ---------------------------------------------------------------------------

import { z } from "zod";
import { getProvider } from "../providers/registry.js";
import type { AgentProvider } from "../providers/types.js";

const ASIDE_SETTING = "otherConversations";
/** Since when the thread has the profile it has, or none. */
const LIMITS_SETTING = "limitsSince";
/** What all of them cost together, where that is billed. */
const SPENT_SETTING = "spentUsd";
/**
 * Who goes on instead of the current conversation's agent, when the thread's own choice
 * does not say so. Settled when somebody asks for the defaults, because those can change
 * before that agent begins.
 */
const NEXT_SETTING = "nextAgent";

/** Enough for every agent and one with a small window. The one unused longest goes first. */
const MAX_ASIDE = 4;

/**
 * Assumed for a conversation that was never measured: more than a small server
 * takes, and what any cloud model does.
 */
const UNMEASURED_TOKENS = 140_000;

/** Above this share of its window an agent would have to shrink the conversation at once, where it does not say when. */
const USABLE_SHARE = 0.8;

type Settings = Record<string, unknown>;

/** A setting that somebody broke by hand counts as not there. It must not cost the thread its conversation. */
const lenient = <T extends z.ZodTypeAny>(type: T) => type.optional().catch(undefined);

/** What belongs to one conversation, and goes when it does. */
const conversationSchema = z.object({
  sdkSessionId: z.string().min(1),
  /** Whose it is. Absent: from before there were several agents. */
  provider: lenient(z.string()),
  /** The model server it last ran on, false for the provider's own connection. Absent: from before this was kept. */
  server: lenient(z.union([z.string(), z.literal(false)])),
  /** The model it was last started with. */
  model: lenient(z.string()),
  /** Fingerprint of the instructions it was given. */
  instructionsHash: lenient(z.string()),
  /** The running total its agent reported last. */
  sdkCostUsd: lenient(z.number()),
  contextTokens: lenient(z.number()),
  /** The profile its agent has. Absent: none, so it could do everything. */
  profile: lenient(z.string()),
  /** Set by `/fork`, see fork.ts. */
  forkedFrom: z.unknown().optional(),
  /** It began in the middle of the thread, so it has only a summary of what came before. */
  partial: lenient(z.boolean()),
  /** What was said since this time (ms) has not reached it. */
  behindSince: lenient(z.number()),
});

export type Conversation = z.infer<typeof conversationSchema>;

/** Who has a thread: an agent, and the model server it runs on. */
export type Holder = Pick<Conversation, "provider" | "server">;

const holderSchema = conversationSchema.pick({ provider: true, server: true });

const FIELDS = Object.keys(conversationSchema.shape) as (keyof Conversation)[];

/** The one the thread is having now. */
export function currentConversation(settings: Settings | undefined): Conversation | undefined {
  return conversationSchema.safeParse(settings ?? {}).data;
}

/**
 * Who has the thread now: the agent of its current conversation, or of the one that is
 * about to begin. It stays theirs when that one is lost or fails to start, because
 * anybody else would get to read what was said.
 */
export function currentAgent(settings: Settings | undefined): Holder | undefined {
  const { provider, server } = holderSchema.parse(settings ?? {});
  if (!currentConversation(settings) && provider === undefined) return undefined;
  return { provider: agentOf({ provider }).id, server };
}

/** Did an agent work here before, whichever it was? */
export function hasConversation(settings: Settings | undefined): boolean {
  return currentConversation(settings) !== undefined || conversationsAside(settings).length > 0;
}

/** Those put aside, the latest first. */
export function conversationsAside(settings: Settings | undefined): Conversation[] {
  const stored = settings?.[ASIDE_SETTING];
  return Array.isArray(stored) ? stored.flatMap((entry) => conversationSchema.safeParse(entry).data ?? []) : [];
}

/** Without the current conversation. Those put aside stay. */
export function dropCurrent(settings: Settings | undefined): Settings {
  const gone = new Set<string>([...FIELDS, NEXT_SETTING]);
  return Object.fromEntries(Object.entries(settings ?? {}).filter(([name]) => !gone.has(name)));
}

/** With the current conversation only, and nothing spent yet. */
export function withoutAside(settings: Settings | undefined): Settings {
  const { [ASIDE_SETTING]: _aside, [SPENT_SETTING]: _spent, ...others } = settings ?? {};
  return others;
}

/** Without any conversation, as after `/clear`. */
export function dropConversations(settings: Settings | undefined): Settings {
  return withoutAside(dropCurrent(settings));
}

/** With the server the current conversation runs on, when that was not kept yet. */
export function withServer(settings: Settings | undefined, server: string | false): Settings {
  const isUnknown = currentConversation(settings) !== undefined && currentAgent(settings)?.server === undefined;
  return isUnknown ? { ...settings, server } : (settings ?? {});
}

/** Who answers next, unless the thread's own choice says otherwise. */
export function nextAgent(settings: Settings | undefined): Holder | undefined {
  const next = holderSchema.safeParse(settings?.[NEXT_SETTING]).data;
  return next?.provider === undefined ? currentAgent(settings) : next;
}

/** This agent goes on here. Nothing to keep when it has the thread already, or nobody does. */
export function giveTo(settings: Settings | undefined, agent: Holder): Settings {
  const having = currentAgent(settings);
  const others = settled(settings);
  const isTheirs = having?.provider === agent.provider && having?.server === agent.server;
  return !having || isTheirs ? others : { ...others, [NEXT_SETTING]: agent };
}

/** The agent that was to go on has the thread, or somebody chose another one. */
export function settled(settings: Settings | undefined): Settings {
  const { [NEXT_SETTING]: _next, ...others } = settings ?? {};
  return others;
}

/** With what `before` said about who goes on. */
export function withNextOf(settings: Settings | undefined, before: Settings | undefined): Settings {
  const next = before?.[NEXT_SETTING];
  return next === undefined ? settled(settings) : { ...settings, [NEXT_SETTING]: next };
}

/** A new conversation is about to begin with this agent, and has to be told what was said before it. */
export function beginLate(settings: Settings | undefined, agent: Holder | undefined, profile?: string): Settings {
  const { provider, server } = agent ?? {};
  return { ...dropCurrent(settings), provider, server, profile, partial: true, behindSince: 0 } satisfies Settings & Partial<Conversation>;
}

/**
 * The agent does not have the current conversation any more, which ran on `server`. The
 * thread stays with it all the same, unless somebody has given it to another one.
 */
export function lose(settings: Settings | undefined, server: string | false): Settings {
  return withNextOf(beginLate(settings, currentAgent(withServer(settings, server)), profileOf(settings)), settings);
}

/** Since when (ms) the current conversation missed what was said. Undefined: it missed nothing. */
export function behindSince(settings: Settings | undefined): number | undefined {
  return conversationSchema.shape.behindSince.parse(settings?.behindSince);
}

const profileOf = (settings: Settings | undefined): string | undefined => conversationSchema.shape.profile.parse(settings?.profile);

/** Was the thread last with an agent of the same profile, or like now without one? */
export function hasProfile(settings: Settings | undefined, profile: string | undefined): boolean {
  return (!hasConversation(settings) && behindSince(settings) === undefined) || profileOf(settings) === profile;
}

/** Everything before `now` is from an agent with other limits, and stays with that one, also when this conversation is lost. */
export const beginAnew = (settings: Settings | undefined, now: number): Settings => ({ ...caughtUp(settings), [LIMITS_SETTING]: now });

/** From when on (ms) the thread is with an agent of its present limits. */
export function limitsSince(settings: Settings | undefined): number {
  const since = settings?.[LIMITS_SETTING];
  return typeof since === "number" ? since : 0;
}

/** From when on (ms) an agent is told what was said that it has not seen. Never what was said under other limits. */
export const handoverSince = (settings: Settings | undefined, behindSince: number): number => Math.max(behindSince, limitsSince(settings));

/** Did an agent without a profile work here before? */
export const hasUnlimitedConversation = (settings: Settings | undefined): boolean =>
  [currentConversation(settings), ...conversationsAside(settings)].some((one) => one !== undefined && one.profile === undefined);

/** Whether somebody may have written here who may not use the bot. Their words can be in the name of the thread. */
export const wasLimited = (settings: Settings | undefined): boolean => profileOf(settings) !== undefined || limitsSince(settings) > 0;

/** The current conversation is up to date. */
export function caughtUp(settings: Settings | undefined): Settings {
  const { behindSince: _missed, ...others } = settings ?? {};
  return others;
}

/** What the thread cost so far, over all its conversations. */
export function spentUsd(settings: Settings | undefined): number {
  const spent = settings?.[SPENT_SETTING] ?? settings?.sdkCostUsd;
  return typeof spent === "number" && spent > 0 ? spent : 0;
}

/** After a turn: the agent's running total, and what this turn was billed. Nothing on a model server or a plan. */
export function withTurn(
  settings: Settings | undefined,
  { totalUsd, billedUsd, contextTokens }: { totalUsd?: number; billedUsd?: number; contextTokens?: number },
): Settings {
  const spent = billedUsd === undefined ? (settings?.[SPENT_SETTING] ?? 0) : spentUsd(settings) + billedUsd;
  return {
    ...(settings ?? {}),
    ...(totalUsd ? { sdkCostUsd: totalUsd, [SPENT_SETTING]: spent } : {}),
    ...(contextTokens ? { contextTokens } : {}),
  };
}

/** With what a side question cost. It counts for the thread, and for none of its conversations. */
export function withSpent(settings: Settings | undefined, usd: number): Settings {
  return { ...settings, [SPENT_SETTING]: spentUsd(settings) + usd };
}

function withAside(settings: Settings, aside: Conversation[]): Settings {
  const { [ASIDE_SETTING]: _before, ...others } = settings;
  return aside.length > 0 ? { ...others, [ASIDE_SETTING]: aside.slice(0, MAX_ASIDE) } : others;
}

/** Put the current conversation aside. It has not seen what was said since `behindSince`. */
export function putAside(settings: Settings | undefined, behindSince: number): Settings {
  const current = currentConversation(settings);
  const rest = dropCurrent(settings);
  if (!current) return rest;
  // One that never got its last handover still waits for all of that.
  const parked = { ...current, behindSince: Math.min(behindSince, current.behindSince ?? Infinity) };
  // From before the sum was kept: then it is what this one cost.
  const spent = current.server ? 0 : spentUsd(settings);
  return withAside({ ...(spent > 0 ? { [SPENT_SETTING]: spent } : {}), ...rest }, [parked, ...conversationsAside(settings)]);
}

/** Go on with one that was put aside. The current one takes its place. */
export function takeUp(settings: Settings | undefined, wanted: Conversation, behindSince: number): Settings {
  const without = conversationsAside(settings).filter(({ sdkSessionId }) => sdkSessionId !== wanted.sdkSessionId);
  return { ...putAside(withAside(settings ?? {}, without), behindSince), ...wanted };
}

export const agentOf = ({ provider }: Pick<Conversation, "provider">): AgentProvider => getProvider(provider);

/** Where the thread's next answer comes from. */
export interface Destination {
  provider: AgentProvider;
  /** A model server instead of the provider's own connection. */
  server?: string;
  model?: string;
  /** How many tokens the model takes, when that is known. */
  window?: number;
  /**
   * The largest conversation the model can go on with before its own window makes the
   * agent shrink it. Not what people set, which counts for every model alike.
   */
  takesUpTo?: number;
  /** The profile of the place. */
  profile?: string;
}

/**
 * Can this conversation go on there? Not on another server: what one API puts into a
 * conversation (signed thinking, references to tools), another one refuses, and then
 * refuses every message after it. With the model it had, yes, however full it is: its
 * agent shrinks it by itself. Another model has to have room for it.
 */
export function fits(one: Conversation, { server, model, window, takesUpTo }: Destination): boolean {
  if (one.server === undefined) return true;
  if (one.server !== (server ?? false)) return false;
  if (server !== undefined || one.model === model || window === undefined) return true;
  return (one.contextTokens ?? UNMEASURED_TOKENS) <= (takesUpTo ?? window * USABLE_SHARE);
}

/**
 * The conversation to go on with. One that was there from the beginning comes before one
 * that only has a summary, and the current one before those put aside. Undefined: it
 * takes a new one.
 */
export function conversationFor(settings: Settings | undefined, to: Destination): Conversation | undefined {
  // What an agent without limits has read is not for one with a profile, and what strangers wrote not for one without.
  const isUsable = (one: Conversation) => one.profile === to.profile && agentOf(one) === to.provider && fits(one, to);
  const current = [currentConversation(settings)].flatMap((one) => (one && isUsable(one) ? [one] : []));
  // With the model it has there is no reason to change.
  if (current[0]?.model !== undefined && current[0].model === to.model) return current[0];

  const usable = [...current, ...conversationsAside(settings).filter(isUsable)];
  // The whole one was left because it was too long, and may still be.
  const isSafe = (one: Conversation) => one === current[0] || to.window !== undefined || one.model === to.model;
  return usable.find((one) => !one.partial && isSafe(one)) ?? usable[0];
}
