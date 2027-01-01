// What `/model set`, `/effort`, `/cron` and an app ask before they change what answers: does
// it answer at all? The test itself is in sdk/try-model.ts. Nothing is tried that is in use
// already, and nothing is changed while a test fails.

import type { ChatInputCommandInteraction } from "discord.js";
import { getChannelConfig } from "../db/index.js";
import { claude } from "../providers/claude/index.js";
import { providerOf } from "../providers/registry.js";
import { planFrom, plannedAgent } from "../sdk/destination.js";
import { activeSdkSessions, type SdkLiveSession } from "../sdk/index.js";
import { candidatesFor, firstFailure, isSameCandidate, routerCandidates, type Candidate, type Failure } from "../sdk/try-model.js";
import { resolveTuning, type Effort } from "../sdk/tuning.js";
import { mayUse, refusalNote } from "../shared/access.js";
import { profileAt } from "../shared/config.js";
import { unchosenSessionModel } from "../shared/models.js";

interface Spot {
  channelId: string;
  /** The channel a thread belongs to. */
  parentId?: string | null;
}

/** Why a change must not be made, in words for people. `canPass`: it may work later. */
export interface NotWorking {
  problem: string;
  canPass: boolean;
}

/** What would answer somewhere, and what does now. */
export interface Change {
  next: readonly Candidate[];
  now: readonly Candidate[];
  /** An open conversation that gets it too, because it goes by its channel or by the bot. */
  threadId?: string;
}

const inPlace = ({ label, reason, canPass }: Failure, threadId: string | undefined): string =>
  `❌ Nothing changed: ${label} did not pass a short test. ${reason}` +
  (threadId ? `\n-# <#${threadId}> is open and would get it too, beside a setting of its own.` : "") +
  (canPass ? "\n-# This can pass by itself, so it may work later." : "");

/**
 * Undefined: everything that `look` says will answer does, or is in use already. It looks
 * again after each test, because somebody can change the other half meanwhile. What
 * `userId` may not use is not tried: a test would be paid by the operator's own plan.
 */
export async function whyNotChange(userId: string, look: () => readonly Change[]): Promise<NotWorking | undefined> {
  const tried: Candidate[] = [];
  const isBarred = ({ provider, server }: Candidate) => !server && !mayUse(userId, provider);
  for (;;) {
    const open = look()
      .map(({ next, now, threadId }) => ({
        threadId,
        left: next.filter((one, at) => ![...now, ...tried, ...next.slice(0, at)].some((other) => isSameCandidate(one, other)) && !(threadId && isBarred(one))),
      }))
      .find(({ left }) => left.length > 0);
    if (!open) return undefined;
    const barred = open.left.find(isBarred);
    if (barred) return { problem: `❌ Nothing changed: ${refusalNote(barred.provider)}`, canPass: false };
    const failure = await firstFailure(open.left);
    if (failure) return { problem: inPlace(failure, open.threadId), canPass: failure.canPass };
    tried.push(...open.left);
  }
}

/** The last change of each place. */
const changes = new Map<string, Promise<unknown>>();

/** One change of a place after another, in the order they were asked for, test and saving together. A slow one would undo the next. */
export function inOrder<T>(place: string, change: () => Promise<T>): Promise<T> {
  const mine = (changes.get(place) ?? Promise.resolve()).then(change);
  const done = mine
    .catch(() => {})
    .then(() => {
      if (changes.get(place) === done) changes.delete(place);
    });
  changes.set(place, done);
  return mine;
}
/** The place of a bot-wide change. */
export const EVERYWHERE = "everywhere";

const planOf = ({ channelId, parentId }: Spot) => plannedAgent(channelId, parentId);
export const effortIn = ({ channelId, parentId }: Spot): string | undefined => resolveTuning("effort", channelId, parentId).value;
const effortEverywhere = (): string | undefined => resolveTuning("effort", "").value;

/** What counts in a place without an effort of its own. */
export const effortAbove = ({ parentId }: Pick<Spot, "parentId">): string | undefined => (parentId ? effortIn({ channelId: parentId }) : effortEverywhere());

/** The conversations that are open in the threads of a channel. */
export const openUnder = (channelId: string): SdkLiveSession[] => activeSdkSessions().filter(({ parentId }) => parentId === channelId);

/** Another effort for an open conversation: what runs there gets it at once, and what was chosen for it since gets it next. */
function retuned(open: SdkLiveSession, effort: string | undefined): Change {
  const { channelId, destination } = open;
  const withEffort = (level: string | undefined): Candidate[] => [
    ...(destination ? [{ provider: destination.provider, server: destination.server, model: destination.model, effort: level as Effort | undefined }] : []),
    ...candidatesFor(planOf(open), level),
  ];
  return { next: withEffort(effort), now: withEffort(effortIn(open)), threadId: channelId };
}

const goesBy = (...sources: string[]) => ({ channelId, parentId }: Spot): boolean => sources.includes(resolveTuning("effort", channelId, parentId).source);

/** Another effort for one place. Undefined as the value: that of its channel, or of the bot. */
export function whyNotEffort(userId: string, here: Spot, value: string | undefined): Promise<NotWorking | undefined> {
  return whyNotChange(userId, () => {
    const effort = value ?? effortAbove(here);
    const planned = planOf(here);
    const running = activeSdkSessions().filter(({ channelId }) => channelId === here.channelId);
    return [
      { next: candidatesFor(planned, effort), now: candidatesFor(planned, effortIn(here)) },
      ...running.map((open) => ({ ...retuned(open, effort), threadId: undefined })),
      ...openUnder(here.channelId).filter(goesBy("channel", "everywhere", "default")).map((open) => retuned(open, effort)),
    ];
  });
}

/** What a new thread gets in a place where nobody has chosen anything. */
const usual = (effort: string | undefined): Candidate[] => candidatesFor(planFrom(undefined, undefined), effort);

/** The same for every place at once: what the bot usually runs on, what answers where it was typed, and what is open. */
export function whyNotEffortEverywhere(userId: string, here: Spot, value: string | undefined): Promise<NotWorking | undefined> {
  const counts = goesBy("everywhere", "default");
  return whyNotChange(userId, () => {
    const planned = planOf(here);
    const isHere = counts(here);
    return [
      {
        next: [...usual(value), ...(isHere ? candidatesFor(planned, value) : [])],
        now: [...usual(effortEverywhere()), ...(isHere ? candidatesFor(planned, effortIn(here)) : [])],
      },
      ...activeSdkSessions().filter(counts).map((open) => retuned(open, value)),
    ];
  });
}

/** The model for everything that has none of its own. `auto`: the router's. None: back to the default. */
export function whyNotModelEverywhere(userId: string, model: string | undefined, isAuto: boolean): Promise<NotWorking | undefined> {
  const id = model ?? unchosenSessionModel();
  const agent = isAuto ? claude : providerOf(id);
  const next = (effort: string | undefined) => (isAuto ? routerCandidates(claude, effort) : [withModel(id, effort)]);
  return whyNotChange(userId, () => [
    { next: next(effortEverywhere()), now: usual(effortEverywhere()) },
    ...activeSdkSessions().flatMap((open): Change[] => {
      const planned = planOf(open);
      const profile = profileAt(open.channelId, open.parentId);
      // One with another agent stays with it.
      if (planned.server || planned.provider !== agent || (profile ? profile.model : planned.pinned)) return [];
      return [{ next: next(effortIn(open)), now: candidatesFor(planned, effortIn(open)), threadId: open.channelId }];
    }),
  ]);
}

/** The model of a scheduled job, where it posts. Nobody is there to see it fail. */
export function whyNotJobModel(userId: string, model: string, channelId: string | undefined): Promise<NotWorking | undefined> {
  const effort = () => (channelId ? effortIn({ channelId, parentId: getChannelConfig(channelId)?.parentId }) : effortEverywhere());
  return whyNotChange(userId, () => [{ next: [withModel(model, effort())], now: [] }]);
}

const withModel = (model: string, effort: string | undefined): Candidate => ({ provider: providerOf(model), model, effort: effort as Effort | undefined });

/** Discord shows "is thinking…" meanwhile. After this, people want to know what for. */
const AFTER_MS = 8_000;
const TRYING = "⏳ Trying it out first, with one short question. Nothing changes until it answers. A model that has to be loaded takes a while.";

/** The reply has to be deferred, and whoever waits for `change` edits it afterwards. */
export async function sayTrying<T>(interaction: Pick<ChatInputCommandInteraction, "editReply">, change: Promise<T>): Promise<T> {
  let shown: Promise<unknown> | undefined;
  const timer = setTimeout(() => (shown = interaction.editReply({ content: TRYING }).catch(() => {})), AFTER_MS);
  try {
    return await change;
  } finally {
    clearTimeout(timer);
    await shown; // or it could come after the answer, and stay
  }
}
