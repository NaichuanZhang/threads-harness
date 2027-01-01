// ---------------------------------------------------------------------------
// `/model set` for one place: a thread or DM, or a channel and its new threads
//
// The choice is saved on the settings of that place. In a thread or DM it counts at
// once: a running agent goes on with the new model when it can, and otherwise the
// agent that was chosen takes over, now or when the running reply is done
// (sdk/session.ts). The answer says which of these it is, and who gets to read the
// conversation when that changes.
//
// The bot-wide choice is in commands.ts.
// ---------------------------------------------------------------------------

import { getChannelConfig, getThreadIds, setChannelConfig } from "../db/index.js";
import { applySdkModel, applySdkTuning, isSdkSessionBusy, type ModelSwitch } from "../sdk/index.js";
import {
  conversationFor,
  currentConversation,
  giveTo,
  hasConversation,
  settled,
  withNextOf,
  withServer,
} from "../sdk/conversations.js";
import { destinationOf, planFrom, routerDecides, type PlannedAgent } from "../sdk/destination.js";
import { candidatesFor } from "../sdk/try-model.js";
import { resolveTuning, setTuning } from "../sdk/tuning.js";
import { getAppConfig, profileAt } from "../shared/config.js";
import { mayUse, refusalNote } from "../shared/access.js";
import { isSameServer, resolveServerName } from "../shared/local-model.js";
import { providerLabel } from "../shared/model-label.js";
import { applyThreadModelChoice, resolveThreadModel, restoreThreadModelChoice, type ThreadModelChoice } from "../shared/thread-model.js";
import { effortAbove, effortIn, inOrder, openUnder, whyNotChange, whyNotEffort, type Change } from "./model-check.js";
import { readChoice } from "./model-choices.js";
import { resolveStartModel, routerTierSummary, startLabel } from "./model-show.js";

type Settings = Record<string, unknown> | undefined;

export interface Here {
  channelId: string;
  /** The channel a thread belongs to. */
  parentId?: string | null;
  guildId?: string | null;
}

const settingsOf = (channelId: string | null | undefined): Settings =>
  channelId ? getChannelConfig(channelId)?.settings : undefined;

function save({ channelId, parentId, guildId }: Here, settings: Record<string, unknown>): void {
  setChannelConfig(channelId, { settings, ...(parentId ? { parentId } : {}), ...(guildId ? { guildId } : {}) });
}

/**
 * Conversations from before servers were kept with them went by the settings, which
 * are about to change. So what they run on is written down first.
 */
const withOwnServer = (own: Settings, channel: Settings) => withServer(own, resolveServerName(own, channel) ?? false);

/**
 * The thread's settings with the choice. `default` and `auto` leave open who answers, so
 * that is settled here, as for a new thread: whoever it is now keeps the conversation
 * when the defaults change later.
 */
function withChoice(before: Settings, choice: ThreadModelChoice, channel: Settings): Record<string, unknown> {
  const after = settled(applyThreadModelChoice(before, choice));
  if (choice.kind !== "auto" && choice.kind !== "default") return after;
  const { provider, server } = planFrom(applyThreadModelChoice({}, choice), channel);
  return giveTo(after, { provider: provider.id, server: server ?? false });
}

/** Undefined when this person may use that agent. */
function refusal(userId: string, { provider, server }: PlannedAgent): string | undefined {
  // Another model server is nobody's subscription.
  return server || mayUse(userId, provider) ? undefined : `❌ ${refusalNote(provider)}`;
}

/** What the next agent knows of the conversation. */
type Continuity = "nothing yet" | "same" | "its own" | "text";

function continuity(settings: Record<string, unknown>, planned: PlannedAgent, from: PlannedAgent): Continuity {
  if (!hasConversation(settings)) return "nothing yet";
  // Which of its models it will be shows with the next message.
  if (routerDecides(planned) && isSameReader(planned, from)) return "same";
  const next = conversationFor(settings, destinationOf(planned));
  if (!next) return "text";
  return next.sdkSessionId === currentConversation(settings)?.sdkSessionId ? "same" : "its own";
}

const isSameReader = (one: PlannedAgent, other: PlannedAgent) =>
  one.provider === other.provider && isSameServer(one.server, other.server);

const KNOWS: Record<Continuity, string> = {
  "nothing yet": "",
  same: " It has the whole conversation.",
  "its own": " It goes on with its own earlier conversation here, and gets what was written since.",
  text: " It gets what was written in this thread, up to a limit, but not what the agent before it read or ran.",
};

function when(outcome: ModelSwitch, isBusy: boolean): string {
  if (outcome === "later") return " once the running reply is done (`/interrupt` for sooner)";
  return isBusy ? " right away, or with the next message at the latest" : " from the next message on";
}

interface Switched {
  outcome: ModelSwitch;
  isBusy: boolean;
  knows: Continuity;
  from: PlannedAgent;
  to: PlannedAgent;
  label: string;
}

const isSameModel = (one: PlannedAgent, other: PlannedAgent) =>
  !routerDecides(one) && !routerDecides(other) && destinationOf(one).model === destinationOf(other).model;

function describe({ outcome, isBusy, knows, from, to, label }: Switched): string {
  if (outcome === null) return `🔀 This conversation is on **${label}** already, and stays on it.`;
  const who = routerDecides(to) ? `The router picks the model here (${routerTierSummary()})` : `**${label}** answers here`;
  const lines = [`🔀 ${who}${when(outcome, isBusy)}.${KNOWS[knows]}`];
  if (knows !== "nothing yet" && !isSameReader(from, to)) {
    lines.push(`-# So this conversation now goes to ${to.server ? `the server \`${to.server}\`` : providerLabel(to.provider)}.`);
  } else if (knows === "same" && !isSameModel(from, to)) {
    lines.push("-# It reads the conversation once without the cache.");
  }
  return lines.join("\n");
}

/** Where a profile says who answers, nobody else does. */
export function profileNote({ channelId, parentId }: Pick<Here, "channelId" | "parentId">): string | undefined {
  const profile = profileAt(channelId, parentId);
  return profile && `This place has the profile \`${profile.name}\`, which also says which model answers. Change it under \`profiles\` in data/config.json.`;
}

/** For the thread or DM it is typed in. */
export async function switchConversation(here: Here, userId: string, typed: string): Promise<string> {
  const note = profileNote(here);
  if (note) return note;
  const change = await inOrder(here.channelId, () => changeConversation(here, userId, typed));
  if ("problem" in change) return change.problem;
  return describe(change);
}

/** `isRefused`: the model does not work there, and everything is as before. `canPass`: it may work later. */
interface NotChanged {
  problem: string;
  isRefused?: boolean;
  canPass?: boolean;
}

/** What the choice makes of the settings of a place, and of who answers there. */
function planned({ channelId, parentId }: Here, choice: ThreadModelChoice) {
  const channel = settingsOf(parentId);
  const before = withOwnServer(settingsOf(channelId), channel);
  const after = withChoice(before, choice, channel);
  return { before, after, from: planFrom(before, channel), to: planFrom(after, channel) };
}

/** `chosen`: the effort, when that changes as well. None in it: that of the channel, or of the bot. */
async function changeConversation(here: Here, userId: string, typed: string, chosen?: { effort: string | undefined }): Promise<Switched | NotChanged> {
  const read = await readChoice(typed);
  if ("error" in read) return { problem: read.error };
  const { choice } = read;
  const refused = refusal(userId, planned(here, choice).to);
  if (refused) return { problem: refused };
  const failed = await whyNotChange(userId, () => {
    const { from, to } = planned(here, choice);
    const effort = effortIn(here);
    return [{ next: candidatesFor(to, chosen ? (chosen.effort ?? effortAbove(here)) : effort), now: candidatesFor(from, effort) }];
  });
  return failed ? { ...failed, isRefused: true } : takeModel(here, choice);
}

/** Reads the settings anew: trying it out took a while, and a turn can have ended meanwhile. */
async function takeModel(here: Here, choice: ThreadModelChoice): Promise<Switched | NotChanged> {
  const { channelId, parentId } = here;
  const { before, after, from, to } = planned(here, choice);
  const knows = continuity(after, to, from);
  const isBusy = isSdkSessionBusy(channelId);
  save(here, after);
  let outcome: ModelSwitch;
  try {
    outcome = await applySdkModel(channelId);
  } catch (err) {
    // The row can have changed meanwhile, so only the choice goes back.
    save(here, withNextOf(restoreThreadModelChoice(settingsOf(channelId), before), before));
    const reason = err instanceof Error ? err.message : String(err);
    return { problem: `❌ Nothing changed: ${from.provider.label} did not take that model. ${reason.slice(0, 500)}`, isRefused: true };
  }
  const label = startLabel(resolveStartModel(channelId, parentId));
  return { outcome, isBusy, knows, from, to, label };
}

/** What was chosen for this very place. The model can be the name of a server. Null: it goes by its channel, or the bot. */
export function chosenIn(channelId: string): { model: string | null; effort: string | null } {
  const settings = settingsOf(channelId);
  const { value, source } = resolveTuning("effort", channelId);
  return {
    model: resolveServerName(settings, undefined) ?? resolveThreadModel(settings, undefined) ?? null,
    effort: source === "here" ? (value ?? null) : null,
  };
}

/** When the next words come from that model: at once, once the running reply is done, with the next message, or it has it already. */
const STATES = { now: "now", later: "later", anew: "next" } as const;
type AppState = (typeof STATES)[keyof typeof STATES] | "same";

type Chosen = { model: string | null; effort: string | null; state: AppState };

/** For an app that keeps the place, in the operator's name. Without markup, because a program reads the answer. */
export async function setModelFor(here: Here, wanted: { model?: string; effort?: string }): Promise<Chosen | NotChanged> {
  const done = await inOrder(here.channelId, () => changeBoth(here, wanted));
  if (!("problem" in done)) return done;
  return { ...done, problem: done.problem.replace(/^(?:❌|⚠️)\s*/u, "").replaceAll("**", "").replace(/\n-# /g, " ") };
}

async function changeBoth(here: Here, { model, effort }: { model?: string; effort?: string }): Promise<Chosen | NotChanged> {
  const value = effort === "default" ? undefined : effort;
  const userId = getAppConfig().discord.operatorUserId;
  // Both are tried together, so that none of them is changed when they do not go together.
  const change = model === undefined ? undefined : await changeConversation(here, userId, model, effort === undefined ? undefined : { effort: value });
  if (change && "problem" in change) return change;
  const failed = model === undefined && effort !== undefined ? await whyNotEffort(userId, here, value) : undefined;
  if (failed) return { ...failed, isRefused: true };
  let isNewEffort = false;
  if (effort !== undefined) {
    const before = chosenIn(here.channelId).effort;
    isNewEffort = before !== (value ?? null);
    if (isNewEffort) {
      setTuning("effort", value, here);
      await applySdkTuning();
    }
  }
  const state = change?.outcome ? STATES[change.outcome] : isNewEffort ? "next" : "same";
  return { ...chosenIn(here.channelId), state };
}

/** For a channel: its new threads, and the open ones of the same agent when that next starts. */
export async function setForChannel(here: Here, userId: string, typed: string): Promise<string> {
  const note = profileNote(here);
  if (note) return note;
  return inOrder(here.channelId, () => changeChannel(here, userId, typed));
}

async function changeChannel(here: Here, userId: string, typed: string): Promise<string> {
  const read = await readChoice(typed);
  if ("error" in read) return read.error;
  const { choice } = read;

  const { channelId } = here;
  const withIt = (settings: Settings) => applyThreadModelChoice(withOwnServer(settings, undefined), choice);
  const refused = refusal(userId, planFrom(undefined, withIt(settingsOf(channelId))));
  if (refused) return refused;
  const failed = await whyNotChange(userId, () => {
    const now = settingsOf(channelId);
    const change = (own: Settings, effort: string | undefined): Change => ({
      next: candidatesFor(planFrom(own, withIt(now)), effort),
      now: candidatesFor(planFrom(own, now), effort),
    });
    return [
      change(undefined, effortIn(here)),
      ...openUnder(channelId).filter((open) => !profileAt(open.channelId, channelId)).map((open) => ({ ...change(withOwnServer(settingsOf(open.channelId), now), effortIn(open)), threadId: open.channelId })),
    ];
  });
  if (failed) return failed.problem;
  // Read again: that took a while.
  const before = settingsOf(channelId);

  for (const threadId of getThreadIds(channelId)) {
    const own = settingsOf(threadId) ?? {};
    const now = withOwnServer(own, before);
    if (now !== own) save({ channelId: threadId }, now);
  }
  save(here, withIt(before));

  return [
    `✅ New threads in this channel start on ${describeChannelStart(channelId, choice)}.`,
    "-# Open threads keep their agent. Those on the same one get this model when it next starts, unless they have a model of their own.",
  ].join("\n");
}

function describeChannelStart(channelId: string, { kind }: ThreadModelChoice): string {
  const start = resolveStartModel(channelId);
  if (!start.model) return `what the router picks: ${routerTierSummary()}`;
  return `**${startLabel(start)}**${kind === "default" || kind === "auto" ? ", as everywhere" : ""}`;
}
