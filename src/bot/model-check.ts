// What `/model set`, `/effort`, `/cron` and an app ask before they change what answers: does
// it answer at all? The test itself is in sdk/try-model.ts. Nothing is tried that is in use
// already, and nothing is changed while a test fails.

import type { ChatInputCommandInteraction } from "discord.js";
import { getChannelConfig } from "../db/index.js";
import { claude } from "../providers/claude/index.js";
import { providerOf } from "../providers/registry.js";
import { planFrom, plannedAgent } from "../sdk/destination.js";
import { candidatesFor, firstFailure, isSameCandidate, routerCandidates, type Candidate, type Failure } from "../sdk/try-model.js";
import { resolveTuning, type Effort } from "../sdk/tuning.js";
import { mayUse } from "../shared/access.js";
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

const inWords = ({ label, reason, canPass }: Failure): string =>
  `❌ Nothing changed: ${label} did not pass a short test. ${reason}${canPass ? "\n-# This can pass by itself, so it may work later." : ""}`;

/**
 * Undefined: everything in `next` answers, or is what answers `now`. What `userId` may not
 * use is left out: a test would be paid by the operator's own plan.
 */
export async function whyNotChange(userId: string, next: readonly Candidate[], now: readonly Candidate[]): Promise<NotWorking | undefined> {
  const mine = next.filter(({ provider, server }) => server || mayUse(userId, provider));
  const failure = await firstFailure(mine.filter((one) => !now.some((other) => isSameCandidate(one, other))));
  return failure && { problem: inWords(failure), canPass: failure.canPass };
}

const effortIn = ({ channelId, parentId }: Spot): string | undefined => resolveTuning("effort", channelId, parentId).value;
const effortEverywhere = (): string | undefined => resolveTuning("effort", "").value;

/** What counts in a place without an effort of its own. */
export const effortAbove = ({ parentId }: Pick<Spot, "parentId">): string | undefined => (parentId ? effortIn({ channelId: parentId }) : effortEverywhere());

/** Another effort for one place. Undefined as the value: that of its channel, or of the bot. */
export function whyNotEffort(userId: string, here: Spot, value: string | undefined): Promise<NotWorking | undefined> {
  const planned = plannedAgent(here.channelId, here.parentId);
  return whyNotChange(userId, candidatesFor(planned, value ?? effortAbove(here)), candidatesFor(planned, effortIn(here)));
}

/** What a new thread gets in a place where nobody has chosen anything. */
const usual = () => candidatesFor(planFrom(undefined, undefined), effortEverywhere());

/** The same for every place at once: what the bot usually runs on, and what answers where it was typed. */
export async function whyNotEffortEverywhere(userId: string, here: Spot, value: string | undefined): Promise<NotWorking | undefined> {
  const { source } = resolveTuning("effort", here.channelId, here.parentId);
  const counts = source === "everywhere" || source === "default";
  const planned = plannedAgent(here.channelId, here.parentId);
  return whyNotChange(
    userId,
    [...candidatesFor(planFrom(undefined, undefined), value), ...(counts ? candidatesFor(planned, value) : [])],
    [...usual(), ...(counts ? candidatesFor(planned, effortIn(here)) : [])],
  );
}

/** The model for everything that has none of its own. `auto`: the router's. None: back to the default. */
export function whyNotModelEverywhere(userId: string, model: string | undefined, isAuto: boolean): Promise<NotWorking | undefined> {
  const id = model ?? unchosenSessionModel();
  const next = isAuto ? routerCandidates(claude, effortEverywhere()) : [withModel(id, effortEverywhere())];
  return whyNotChange(userId, next, usual());
}

/** The model of a scheduled job, where it posts. Nobody is there to see it fail. */
export function whyNotJobModel(userId: string, model: string, channelId: string | undefined): Promise<NotWorking | undefined> {
  const effort = channelId ? effortIn({ channelId, parentId: getChannelConfig(channelId)?.parentId }) : effortEverywhere();
  return whyNotChange(userId, [withModel(model, effort)], []);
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
