// Replies, silent messages, forum posts, pins, events and voice messages, against a stand-in for discord.js.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelFlags, ChannelType, ChannelFlagsBitField, Collection, MessageFlags, MessagePayload } from "discord.js";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleDiscordTool, setDiscordClient } from "../../src/agent/tools.js";
import { waveform } from "../../src/audio/voice-message.js";
import { initDb } from "../../src/db/index.js";
import { createBridgeMcpServer } from "../../src/sdk/bridge.js";

const SERVER = "100000000000000001", PLACE = "100000000000000002", MESSAGE = "100000000000000003", NEW = "100000000000000004";
const folder = mkdtempSync(join(tmpdir(), "posts-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
beforeEach(() => void initDb());

const TAGS = [{ id: "t1", name: "Bug" }, { id: "t2", name: "Idea" }];
const REFUSED = Object.assign(new Error("Missing Permissions"), { code: 50013 });

function discord({ type = ChannelType.PublicThread, hasThread = false, flags = 0, refuse = false, messages = [] as object[] } = {}) {
  let count = 0;
  const send = vi.fn(async (_payload: any) => { if (refuse) throw REFUSED; return { id: `sent-${++count}` }; });
  const remove = vi.fn(async () => {});
  const thread = { id: hasThread ? MESSAGE : NEW, name: "A thread", type: ChannelType.PublicThread, send, delete: remove };
  const startThread = vi.fn(async (_options: any) => thread);
  const answer = async (_id: string) => { if (refuse) throw REFUSED; };
  const pin = vi.fn(answer), unpin = vi.fn(answer);
  const createThread = vi.fn(async (_options: any) => thread);
  const createEvent = vi.fn(async (_options: any) => { if (refuse) throw REFUSED; return { id: "e1" }; });
  const isForum = type === ChannelType.GuildForum;
  const channel = {
    id: PLACE, type, guildId: SERVER, availableTags: TAGS, flags: new ChannelFlagsBitField(flags), isThread: () => type === ChannelType.PublicThread,
    guild: type === ChannelType.DM ? null : { id: SERVER, premiumTier: 0, scheduledEvents: { create: createEvent } },
    ...(isForum ? {} : { send }),
    messages: { pin, unpin, fetch: async (what: unknown) => (typeof what === "string" ? { id: MESSAGE, startThread } : new Map(messages.map((m, i) => [String(i), m]))) },
    threads: { create: createThread, fetch: async () => { if (!hasThread) throw new Error("Unknown Channel"); return thread; } },
  };
  setDiscordClient({ user: { id: "bot" }, channels: { fetch: async () => channel } });
  return { send, remove, startThread, pin, unpin, createThread, createEvent };
}

const call = async (name: string, input: object) =>
  JSON.parse(await handleDiscordTool(name, { channel_id: PLACE, ...input }, { channelId: PLACE, guildId: SERVER }));

describe("send_message", () => {
  it("replies with its first part only, and notifies nobody when told so", async () => {
    const { send } = discord();
    expect(await call("send_message", { text: `${"x".repeat(1990)}\n${"y".repeat(50)}`, reply_to: MESSAGE, silent: true })).toEqual({ success: true, message_id: "sent-2", channel_id: PLACE });
    const [first, second] = send.mock.calls.map(([payload]) => payload);
    // What discord.js makes of it for the API.
    const body = new MessagePayload({ client: { options: {} }, messages: { resolveId: (id: string) => id } } as never, first).resolveBody().body as Record<string, unknown>;
    expect(body).toMatchObject({ flags: MessageFlags.SuppressNotifications, message_reference: { message_id: MESSAGE, fail_if_not_exists: true } });
    expect(second).toEqual({ content: "y".repeat(50), flags: MessageFlags.SuppressNotifications });
  });

  it("is an ordinary message otherwise", async () => {
    const { send } = discord();
    await call("send_message", { text: "hi" });
    expect(send).toHaveBeenCalledWith({ content: "hi" });
  });

  it("answers a message of a channel in the thread on it, and makes that when there is none", async () => {
    const first = discord({ type: ChannelType.GuildText });
    expect(await call("send_message", { text: "Done", reply_to: MESSAGE })).toMatchObject({ thread_id: NEW, parent_channel_id: PLACE });
    expect(first.startThread).toHaveBeenCalledWith({ name: "Done" });
    expect(first.createThread).not.toHaveBeenCalled();

    const again = discord({ type: ChannelType.GuildText, hasThread: true });
    expect(await call("send_message", { text: "Done", reply_to: MESSAGE })).toMatchObject({ thread_id: MESSAGE });
    expect(again.startThread).not.toHaveBeenCalled();
  });

  it("points to create_thread for a forum", async () => {
    discord({ type: ChannelType.GuildForum });
    expect((await call("send_message", { text: "hi" })).error).toMatch(/forum.*create_thread/);
  });
});

describe("create_thread", () => {
  it("posts in a forum with tags given by name", async () => {
    const { createThread, send } = discord({ type: ChannelType.GuildForum });
    expect(await call("create_thread", { name: "Login fails", message: `${"x".repeat(1990)}\n${"y".repeat(50)}`, tags: ["bug", "Idea", "Bug"] })).toMatchObject({ success: true, thread_id: NEW, parent_channel_id: PLACE });
    expect(createThread).toHaveBeenCalledWith({ name: "Login fails", message: { content: "x".repeat(1990) }, appliedTags: ["t1", "t2"] });
    expect(send).toHaveBeenCalledWith("y".repeat(50));
  });

  it.each([
    ["a post without text", {}, 0, /needs a message/],
    ["a tag the forum does not have", { message: "x", tags: ["Wish"] }, 0, /No such tag here: Wish.*Bug, Idea/],
    ["a post without a tag where one is needed", { message: "x" }, ChannelFlags.RequireTag, /wants a tag.*Bug, Idea/],
  ])("refuses %s", async (_name, input, flags, why) => {
    const { createThread } = discord({ type: ChannelType.GuildForum, flags });
    expect((await call("create_thread", { name: "Post", ...input })).error).toMatch(why);
    expect(createThread).not.toHaveBeenCalled();
  });

  it("still makes a plain thread in a channel, which has no tags", async () => {
    const { createThread, send } = discord({ type: ChannelType.GuildText });
    expect(await call("create_thread", { name: "Plan", message: "Hello" })).toMatchObject({ thread_id: NEW });
    expect(createThread).toHaveBeenCalledWith({ name: "Plan", type: ChannelType.PublicThread, autoArchiveDuration: 10080 });
    expect(send).toHaveBeenCalledWith("Hello");
    expect(await call("create_thread", { name: "Plan", tags: ["Bug"] })).toHaveProperty("error");
  });
});

describe("pin_message", () => {
  it("pins and unpins", async () => {
    const { pin, unpin } = discord();
    expect(await call("pin_message", { message_id: MESSAGE })).toMatchObject({ pinned: true });
    expect(await call("pin_message", { message_id: MESSAGE, unpin: true })).toMatchObject({ pinned: false });
    expect([pin.mock.calls, unpin.mock.calls]).toEqual([[[MESSAGE]], [[MESSAGE]]]);
  });

  it("says which permission is missing", async () => {
    discord({ refuse: true });
    expect((await call("pin_message", { message_id: MESSAGE })).error).toMatch(/"Pin Messages" permission/);
  });
});

describe("create_event", () => {
  const event = { name: "Demo", start: "2090-01-02T18:00:00+01:00", location: "Room 1" };

  it("makes one with a place, an hour long unless told otherwise", async () => {
    const { createEvent } = discord();
    expect(await call("create_event", event)).toEqual({ success: true, event_id: "e1", url: `https://discord.com/events/${SERVER}/e1`, starts_at: "2090-01-02T17:00:00.000Z" });
    expect(createEvent.mock.calls[0][0]).toMatchObject({ name: "Demo", entityType: 3, privacyLevel: 2, entityMetadata: { location: "Room 1" }, scheduledEndTime: new Date("2090-01-02T18:00:00Z") });
    expect(createEvent.mock.calls[0][0]).not.toHaveProperty("recurrenceRule");
  });

  it("makes one in a voice channel, every week on its day", async () => {
    const { createEvent } = discord();
    await call("create_event", { ...event, location: undefined, voice_channel_id: "v1", repeat: "weekly" });
    // 2 January 2090 is a Monday, which Discord counts as 0.
    expect(createEvent.mock.calls[0][0]).toMatchObject({ entityType: 2, channel: "v1", scheduledEndTime: undefined, recurrenceRule: { frequency: 2, interval: 1, byWeekday: [0] } });
  });

  it.each([
    ["no place", { location: undefined }, /either a location or a voice_channel_id/],
    ["a time without its offset", { start: "2090-01-02T18:00:00" }, /start: must be a time like/],
    ["a start in the past", { start: "2020-01-02T18:00:00Z" }, /in the past/],
    ["an end before the start", { end: "2090-01-02T16:00:00Z" }, /after the start/],
  ])("refuses %s", async (_name, wrong, why) => {
    const { createEvent } = discord();
    expect((await call("create_event", { ...event, ...wrong })).error).toMatch(why);
    expect(createEvent).not.toHaveBeenCalled();
  });

  it("is refused in a direct message, and names a missing permission", async () => {
    discord({ type: ChannelType.DM });
    expect((await call("create_event", event)).error).toMatch(/direct message/);
    discord({ refuse: true });
    expect((await call("create_event", event)).error).toMatch(/the "Create Events" permission/);
    expect((await call("create_event", { ...event, location: undefined, voice_channel_id: "v1" })).error).toMatch(/"Create Events", "View Channel", "Connect"/);
  });
});

const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();

describe("send_file as a voice message", () => {
  it("draws the wave from the loudest moments", () => {
    const samples = new Int16Array(8000);
    samples[100] = -16000;
    samples[7999] = 8000;
    expect([...Buffer.from(waveform(samples), "base64")]).toEqual([255, 0, 0, 0, 0, 0, 0, 0, 0, 128]);
    expect(Buffer.from(waveform(new Int16Array(8000 * 600)), "base64")).toHaveLength(256);
  });

  it("has no text", async () => {
    const { send } = discord();
    expect((await call("send_file", { file_path: "/x.wav", voice: true, message: "Listen" })).error).toMatch(/no text/);
    expect(send).not.toHaveBeenCalled();
  });

  it.skipIf(!hasFfmpeg)("turns a recording into what Discord plays", async () => {
    const source = join(folder, "tone.wav");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1.5", source]);
    const { send } = discord();
    let bytes = "";
    send.mockImplementationOnce(async ({ files }: any) => { bytes = readFileSync(files[0].attachment, "latin1"); return { id: "sent-1" }; });
    expect(await call("send_file", { file_path: source, voice: true })).toMatchObject({ success: true, message_id: "sent-1" });
    const [{ flags, files: [file] }] = send.mock.calls[0];
    expect(flags).toBe(MessageFlags.IsVoiceMessage);
    expect(file.duration).toBeCloseTo(1.5, 1);
    expect(Buffer.from(file.waveform, "base64")).toHaveLength(15);
    expect(bytes.slice(0, 4)).toBe("OggS");
    expect(bytes.slice(0, 100)).toContain("OpusHead");
    // The copy is gone once it is sent.
    expect(() => readFileSync(file.attachment)).toThrow(/ENOENT/);
  });

  it.skipIf(!hasFfmpeg)("says why when the file is no sound", async () => {
    const source = join(folder, "notes.txt");
    writeFileSync(source, "not a sound");
    const { createThread } = discord({ type: ChannelType.GuildText });
    expect((await call("send_file", { file_path: source, voice: true })).error).toMatch(/^ffmpeg could not read this file/);
    expect(createThread).not.toHaveBeenCalled();
  });

  it.skipIf(!hasFfmpeg)("goes by the size of what is sent, and leaves no empty thread when that is refused", async () => {
    const source = join(folder, "long.wav");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=120", source]);
    const { send, remove } = discord({ type: ChannelType.GuildText });
    const { success, size_bytes: size } = await call("send_file", { file_path: source, voice: true });
    expect(success).toBe(true);
    expect(size).toBeLessThan(5_000_000);
    expect((await call("send_file", { file_path: source })).error).toMatch(/too large \(22\.0 MB\)/);
    send.mockRejectedValueOnce(Object.assign(new Error("No"), { code: 50173 }));
    expect((await call("send_file", { file_path: source, voice: true })).error).toMatch(/"Send Voice Messages" permission/);
    expect(remove).toHaveBeenCalledOnce();
  });

  it("still sends any other file as it is", async () => {
    const source = join(folder, "report.txt");
    writeFileSync(source, "42 passed");
    const { send } = discord();
    expect(await call("send_file", { file_path: source, message: "The report", filename: "tests.txt" })).toEqual({ success: true, message_id: "sent-1", channel_id: PLACE, filename: "tests.txt", size: "9 B", size_bytes: 9 });
    expect(send).toHaveBeenCalledWith({ files: [{ attachment: source, name: "tests.txt" }], content: "The report" });
  });
});

describe("get_channel_history", () => {
  it("shows cards, polls and reactions, and no preview beside the text it belongs to", async () => {
    const said = (extra: object) => ({ id: "1", content: "", author: { id: "2", tag: "ada" }, createdTimestamp: Date.now(), attachments: new Collection(), embeds: [], ...extra });
    discord({
      messages: [
        said({ content: "See https://example.com", embeds: [{ title: "Example" }], reactions: { cache: new Collection([["👍", { emoji: { name: "👍" }, count: 3 }]]) } }),
        said({ components: [{ type: 17, components: [{ type: 10, content: "## Report" }] }], attachments: new Collection([["1", { name: "a.pdf" }]]) }),
        said({ poll: { question: { text: "Lunch?" }, answers: new Map([[1, { text: "Pizza", voteCount: 2 }]]) } }),
        said({ embeds: [{ title: "Build", description: "failed" }] }),
        said({ embeds: [{ image: { url: "https://example.com/graph.png" } }] }),
      ],
    });
    const { messages } = await call("get_channel_history", {});
    expect(messages.map((m: { content: string }) => m.content)).toEqual([
      "See https://example.com\n\n[Reactions: 👍 3]",
      "## Report\n\n[Attachments: a.pdf]",
      "[Poll: Lunch?]\n- Pizza (2)",
      "[Embed: Build — failed]",
      "[Embed x1]",
    ]);
  });

  it("says who the session is talking to, also when the request itself is not in the channel", async () => {
    discord();
    let speaker = "100000000000000005";
    const { instance } = createBridgeMcpServer({ channelId: PLACE, guildId: SERVER, getUserId: () => speaker });
    const read = async () => JSON.parse((await (instance as any)._registeredTools.get_channel_history.handler({}, {})).content[0].text);
    expect(await read()).toMatchObject({ current_user_id: "100000000000000005", messages: [] });
    speaker = "100000000000000006";
    expect(await read()).toMatchObject({ current_user_id: "100000000000000006" });
  });
});
