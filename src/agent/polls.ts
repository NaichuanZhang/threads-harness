// ---------------------------------------------------------------------------
// Polls (create_poll and poll_results tools)
//
// A poll is Discord's own: people vote in the message, one vote each, and
// everyone can see who voted for what. Unlike ask_user nothing waits for it. It
// runs for hours or days, and a scheduled turn can pick up its result.
// ---------------------------------------------------------------------------

import { z } from "zod";
import type { CronService } from "../cron/service.js";
import { channelRefusal, resolveScope, type ConversationPlace } from "../shared/conversation-history.js";
import { needing } from "./discord-errors.js";

const MAX_QUESTION_CHARS = 300;
const MAX_ANSWER_CHARS = 55;
const MIN_ANSWERS = 2;
const MAX_ANSWERS = 10;
const DEFAULT_HOURS = 24;
const MAX_HOURS = 32 * 24;
const HOUR_MS = 3_600_000;
/** Discord counts the votes once more when a poll ends, so its result is read a little later. */
const COUNTING_MS = 60_000;
/** What Discord returns at most for one answer. */
const MAX_VOTERS = 100;

export const pollSchema = z.object({
  question: z.string().trim().min(1).max(MAX_QUESTION_CHARS).describe(`Max ${MAX_QUESTION_CHARS} characters`),
  answers: z
    .array(z.string().trim().min(1).max(MAX_ANSWER_CHARS))
    .min(MIN_ANSWERS)
    .max(MAX_ANSWERS)
    .describe(`${MIN_ANSWERS}-${MAX_ANSWERS} answers, max ${MAX_ANSWER_CHARS} characters each. An emoji in front ("🍕 Pizza") becomes the answer's icon`),
  duration_hours: z.number().int().min(1).max(MAX_HOURS).optional().describe(`How long people can vote (default ${DEFAULT_HOURS}, max ${MAX_HOURS})`),
  multiple: z.boolean().optional().describe("Let people vote for more than one answer"),
  when_done: z.string().trim().min(1).optional().describe(
    "What to do with the result. Set it to get a turn in this conversation when the poll has ended",
  ),
});

type Poll = {
  question: { text: string | null };
  answers: Map<number, PollAnswer>;
  expiresTimestamp: number | null;
  resultsFinalized: boolean;
  end(): Promise<PollMessage>;
};
type PollAnswer = {
  text: string | null;
  voteCount?: number;
  voters: { fetch(options: { limit: number }): Promise<Map<string, { id: string; username: string }>> };
};
type PollMessage = { id: string; url?: string; author?: { id: string }; poll: Poll | null };
type Channel = {
  id: string;
  guildId?: string | null;
  send?(payload: unknown): Promise<PollMessage>;
  messages?: { cache?: { delete(id: string): boolean }; fetch(options: unknown): Promise<PollMessage> };
};
type Client = { user?: { id: string } | null; channels: { fetch(id: string): Promise<unknown> } };
type Jobs = Pick<CronService, "add" | "list" | "remove">;
type Result = Record<string, unknown>;

const LEADING_EMOJI = /^(\p{RI}{2}|\p{Extended_Pictographic}[\p{Emoji_Modifier}\p{Extended_Pictographic}\u{FE0F}\u{200D}]*)\s+(.+)$/su;

export function pollAnswer(text: string): { text: string; emoji?: string } {
  const [, emoji, rest] = text.match(LEADING_EMOJI) ?? [];
  return emoji && rest ? { text: rest, emoji } : { text };
}

/** `place` is where the calling session lives, and where it gets its turn when the poll has ended. */
export async function createPoll(client: Client, jobs: Jobs | null, input: Record<string, unknown>, place: ConversationPlace): Promise<Result> {
  const parsed = pollSchema.safeParse(input);
  if (!parsed.success) {
    return { error: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ") };
  }
  const { question, answers, duration_hours: hours = DEFAULT_HOURS, multiple = false, when_done: task } = parsed.data;
  const channelId = String(input.channel_id ?? "");
  const channel = (await client.channels.fetch(channelId)) as Channel | null;
  if (!channel?.send) return { error: `Channel ${channelId} not found or not a text channel` };

  const poll = { question: { text: question }, answers: answers.map(pollAnswer), duration: hours, allowMultiselect: multiple };
  const sent = await needing("Create Polls", () => channel.send!({ poll }));
  const endsAt = Date.now() + hours * HOUR_MS;
  // The turn runs where the session lives, and has to be able to read the poll from there.
  const refusal = task ? channelRefusal(resolveScope(undefined, place), channel) : undefined;
  const turn = refusal
    ? { when_done: `Not planned: ${refusal}` }
    : task
      ? planTurn(jobs, { sent, channelId, question, task, at: endsAt + COUNTING_MS, input })
      : {};
  return {
    success: true,
    message_id: sent.id,
    channel_id: channelId,
    ...(sent.url ? { url: sent.url } : {}),
    ends_at: new Date(endsAt).toISOString(),
    ...turn,
  };
}

const pollReference = (messageId: string, channelId: string): string => `message_id ${messageId}, channel_id ${channelId}`;

type Turn = { sent: PollMessage; channelId: string; question: string; task: string; at: number; input: Record<string, unknown> };

/** The poll is out by now, so a turn that cannot be planned is reported and does not fail the call. */
function planTurn(jobs: Jobs | null, { sent, channelId, question, task, at, input }: Turn): Result {
  try {
    if (!jobs) throw new Error("the scheduler is not running");
    jobs.add({
      name: `poll ended: ${question.slice(0, 60)}`,
      enabled: true,
      deleteAfterRun: true,
      schedule: { type: "at", timestamp: at },
      payload: {
        kind: "agentTurn",
        message: `The poll "${question}" has ended (${pollReference(sent.id, channelId)}). Read its result with poll_results, then: ${task}`,
      },
      delivery: { channelId: String(input.asked_from ?? channelId), mentionUser: input.user_id as string | undefined },
    });
    return { when_done: `You get a turn at ${new Date(at).toISOString()}` };
  } catch (err) {
    return { when_done: `Not planned: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** `place` is where the calling session lives: a poll can be read where the channel's messages can. */
export async function pollResults(client: Client, jobs: Jobs | null, input: Record<string, unknown>, place: ConversationPlace): Promise<Result> {
  const channelId = String(input.channel_id ?? "");
  const messageId = String(input.message_id ?? "");
  const scope = resolveScope(input.scope, place);
  const channel = (await client.channels.fetch(channelId)) as Channel | null;
  if (!channel?.messages) return { error: `Channel ${channelId} not found or not a text channel` };
  const refusal = channelRefusal(scope, channel);
  if (refusal) return { error: refusal };

  // Votes do not reach the bot, so what it remembers of the message is old. Discord leaves out answers
  // without votes, and discord.js would keep the count that such an answer had before.
  channel.messages.cache?.delete(messageId);
  const message = await channel.messages.fetch({ message: messageId, force: true });
  if (!message.poll) return { error: `Message ${messageId} has no poll` };
  if (input.end !== true || hasEnded(message.poll)) return describePoll(message.poll, input.voters === true);

  if (message.author?.id !== client.user?.id) return { error: "Only a poll that the bot posted can be ended by it" };
  const ended = (await message.poll.end()).poll ?? message.poll;
  const planned = cancelTurn(jobs, pollReference(messageId, channelId));
  return {
    ...(await describePoll(ended, input.voters === true)),
    ended: true,
    ...(planned ? { when_done: `The turn planned for its end is cancelled. It said: ${planned}` } : {}),
  };
}

function cancelTurn(jobs: Jobs | null, reference: string): string | undefined {
  const job = jobs?.list().find(({ payload }) => payload.kind === "agentTurn" && payload.message.includes(`(${reference})`));
  if (!job || job.payload.kind !== "agentTurn") return undefined;
  jobs?.remove(job.id);
  return job.payload.message;
}

const hasEnded = (poll: Poll): boolean =>
  poll.resultsFinalized || (poll.expiresTimestamp !== null && poll.expiresTimestamp <= Date.now());

async function describePoll(poll: Poll, withVoters: boolean): Promise<Result> {
  const answers = await Promise.all(
    [...poll.answers.values()].map(async (answer) => {
      const votes = answer.voteCount ?? 0;
      return { text: answer.text, votes, ...(withVoters && votes > 0 ? { voters: await votersOf(answer) } : {}) };
    }),
  );
  const most = Math.max(0, ...answers.map((answer) => answer.votes));
  return {
    question: poll.question.text,
    ended: hasEnded(poll),
    ...(poll.expiresTimestamp === null ? {} : { ends_at: new Date(poll.expiresTimestamp).toISOString() }),
    votes: answers.reduce((sum, answer) => sum + answer.votes, 0),
    leading: most > 0 ? answers.filter((answer) => answer.votes === most).map((answer) => answer.text) : [],
    answers,
    ...(withVoters && most > MAX_VOTERS ? { note: `Only the first ${MAX_VOTERS} voters of an answer are listed` } : {}),
  };
}

async function votersOf(answer: PollAnswer): Promise<string[]> {
  const voters = await answer.voters.fetch({ limit: MAX_VOTERS });
  return [...voters.values()].map((user) => `<@${user.id}> (${user.username})`);
}
