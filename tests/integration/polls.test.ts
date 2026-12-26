// create_poll and poll_results, against a channel that answers as discord.js does.
import { MessagePayload } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { createPoll, pollAnswer, pollResults } from "../../src/agent/polls.js";
import type { CronJob, CronJobCreate } from "../../src/cron/types.js";

const SERVER = "100000000000000001";
const CHANNEL = "100000000000000002";
const THREAD = "100000000000000003";
const BOT = "100000000000000004";
const MESSAGE = "100000000000000005";
const PLACE = { channelId: THREAD, guildId: SERVER };
const HOUR = 3_600_000;

/** Counts are [answer, votes]. No votes at all is how Discord reports a new poll. */
function discordWith({ counts = [["Pizza", undefined], ["Sushi", undefined]] as [string, number | undefined][], author = BOT, endsIn = HOUR, refuse = false } = {}) {
  const voters = vi.fn(async (_options: unknown) => new Map([["7", { id: "7", username: "ada" }]]));
  const poll = (expiresTimestamp: number) => ({
    question: { text: "Lunch?" }, resultsFinalized: false, expiresTimestamp,
    answers: new Map(counts.map(([text, voteCount], i) => [i + 1, { text, voteCount, voters: { fetch: voters } }])),
    end: vi.fn(async () => ({ id: MESSAGE, poll: poll(Date.now() - 1) })),
  });
  const message = { id: MESSAGE, author: { id: author }, poll: poll(Date.now() + endsIn) as ReturnType<typeof poll> | null };
  const send = vi.fn(async (_payload: any) => {
    if (refuse) throw Object.assign(new Error("Missing Permissions"), { code: 50013 });
    return { id: MESSAGE, url: "https://discord.com/x", poll: null };
  });
  const fetch = vi.fn(async (_options: unknown) => message);
  const cache = new Map([[MESSAGE, message]]);
  const channel = { id: CHANNEL, guildId: SERVER, send, messages: { fetch, cache } };
  return { client: { user: { id: BOT }, channels: { fetch: async () => channel } }, send, message, fetch, voters, cache };
}

function scheduler() {
  let jobs: CronJob[] = [];
  return {
    add: (job: CronJobCreate) => { const saved = { ...job, id: `job-${jobs.length}` } as CronJob; jobs = [...jobs, saved]; return saved; },
    list: () => jobs,
    remove: (id: string) => { const before = jobs.length; jobs = jobs.filter((job) => job.id !== id); return jobs.length < before; },
  };
}

const lunch = { question: "Lunch?", answers: ["🍕 Pizza", "Sushi"], channel_id: CHANNEL, asked_from: THREAD, user_id: "9" };

describe("create_poll", () => {
  it("posts a poll that Discord takes, in the channel itself", async () => {
    const { client, send } = discordWith();
    const result = await createPoll(client, null, { ...lunch, duration_hours: 48, multiple: true }, PLACE);
    expect(result).toMatchObject({ success: true, message_id: MESSAGE, channel_id: CHANNEL });
    // What discord.js makes of it for the API.
    const body = new MessagePayload({ client: { options: {} } } as never, send.mock.calls[0][0]).resolveBody().body as { poll: unknown };
    expect(body.poll).toMatchObject({
      question: { text: "Lunch?" }, duration: 48, allow_multiselect: true,
      answers: [{ poll_media: { text: "Pizza", emoji: { name: "🍕" } } }, { poll_media: { text: "Sushi" } }],
    });
  });

  it.each([
    ["🍕 Pizza", { text: "Pizza", emoji: "🍕" }],
    ["🇫🇷 France", { text: "France", emoji: "🇫🇷" }],
    ["👩‍🍳 Cook", { text: "Cook", emoji: "👩‍🍳" }],
    ["❤️ Love it", { text: "Love it", emoji: "❤️" }],
    ["9 am", { text: "9 am" }],
    ["#1 choice", { text: "#1 choice" }],
    ["🍕", { text: "🍕" }],
    ["Pizza 🍕", { text: "Pizza 🍕" }],
  ])("reads the answer %s", (text, expected) => expect(pollAnswer(text)).toEqual(expected));

  it.each([
    ["one answer", { answers: ["Yes"] }],
    ["eleven answers", { answers: Array.from({ length: 11 }, (_, i) => `${i}`) }],
    ["an answer that is too long", { answers: ["x".repeat(56), "y"] }],
    ["a poll of 33 days", { duration_hours: 33 * 24 }],
  ])("refuses %s before anything is posted", async (_name, wrong) => {
    const { client, send } = discordWith();
    expect(await createPoll(client, null, { ...lunch, ...wrong }, PLACE)).toHaveProperty("error");
    expect(send).not.toHaveBeenCalled();
  });

  it("says which permission is missing", async () => {
    const { client } = discordWith({ refuse: true });
    await expect(createPoll(client, null, lunch, PLACE)).rejects.toThrow(/"Create Polls" permission/);
  });

  it("plans a turn where it was asked, once the votes are counted", async () => {
    const jobs = scheduler();
    const before = Date.now();
    await createPoll(discordWith().client, jobs, { ...lunch, duration_hours: 2, when_done: "book a table" }, PLACE);
    const [job] = jobs.list();
    expect(job).toMatchObject({ enabled: true, deleteAfterRun: true, delivery: { channelId: THREAD, mentionUser: "9" } });
    expect((job.schedule as { timestamp: number }).timestamp).toBeGreaterThan(before + 2 * HOUR);
    expect((job.payload as { message: string }).message).toMatch(new RegExp(`${MESSAGE}.*${CHANNEL}.*poll_results.*book a table`));
  });

  it("still reports the poll when that turn cannot be planned", async () => {
    const result = await createPoll(discordWith().client, null, { ...lunch, when_done: "book a table" }, PLACE);
    expect(result).toMatchObject({ success: true, when_done: expect.stringMatching(/^Not planned/) });
  });

  it("plans none that could not read the poll, as from a direct message", async () => {
    const jobs = scheduler();
    const dm = { channelId: "100000000000000009", dmUserId: "9" };
    const result = await createPoll(discordWith().client, jobs, { ...lunch, when_done: "book a table" }, dm);
    expect(result).toMatchObject({ success: true, when_done: expect.stringMatching(/^Not planned: .*outside this conversation/) });
    expect(jobs.list()).toEqual([]);
  });
});

describe("poll_results", () => {
  const read = (discord: ReturnType<typeof discordWith>, extra = {}, jobs: ReturnType<typeof scheduler> | null = null, place: Parameters<typeof pollResults>[3] = PLACE) =>
    pollResults(discord.client, jobs, { channel_id: CHANNEL, message_id: MESSAGE, ...extra }, place);

  it("counts, and does not use an old copy of the message", async () => {
    const discord = discordWith({ counts: [["Pizza", 3], ["Sushi", 1], ["Soup", 3]] });
    expect(await read(discord)).toMatchObject({ question: "Lunch?", ended: false, votes: 7, leading: ["Pizza", "Soup"], answers: [{ text: "Pizza", votes: 3 }, { votes: 1 }, { votes: 3 }] });
    expect(discord.fetch).toHaveBeenCalledWith({ message: MESSAGE, force: true });
    // discord.js would write the new counts into it, and Discord does not send those that are zero now.
    expect(discord.cache.has(MESSAGE)).toBe(false);
    expect(discord.voters).not.toHaveBeenCalled();
  });

  it("has nobody in the lead when nobody voted", async () => {
    expect(await read(discordWith())).toMatchObject({ votes: 0, leading: [], answers: [{ votes: 0 }, { votes: 0 }] });
  });

  it("lists voters when asked", async () => {
    const result = await read(discordWith({ counts: [["Pizza", 1], ["Sushi", 0]] }), { voters: true });
    expect(result.answers).toEqual([{ text: "Pizza", votes: 1, voters: ["<@7> (ada)"] }, { text: "Sushi", votes: 0 }]);
  });

  it("ends the bot's own poll and cancels the turn planned for its end", async () => {
    const jobs = scheduler();
    await createPoll(discordWith().client, jobs, { ...lunch, when_done: "book a table" }, PLACE);
    const discord = discordWith({ counts: [["Pizza", 2], ["Sushi", 0]] });
    expect(await read(discord, { end: true }, jobs)).toMatchObject({ ended: true, leading: ["Pizza"], when_done: expect.stringContaining("book a table") });
    expect(jobs.list()).toEqual([]);
  });

  it("does not end one that is over, or somebody else's", async () => {
    const over = discordWith({ endsIn: -1 });
    expect(await read(over, { end: true })).toMatchObject({ ended: true });
    expect(over.message.poll!.end).not.toHaveBeenCalled();
    const theirs = discordWith({ author: "8" });
    expect(await read(theirs, { end: true })).toHaveProperty("error");
    expect(theirs.message.poll!.end).not.toHaveBeenCalled();
  });

  it("cannot be used to read another server", async () => {
    const discord = discordWith();
    expect(await read(discord, {}, null, { channelId: THREAD, guildId: "100000000000000099" })).toHaveProperty("error");
    expect(discord.fetch).not.toHaveBeenCalled();
  });

  it("says so when the message has no poll", async () => {
    const discord = discordWith();
    discord.message.poll = null;
    expect(await read(discord)).toHaveProperty("error");
  });
});
