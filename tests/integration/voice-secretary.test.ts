// What a voice call can do with the threads, and when the bot joins by itself.

import { ChannelType, Collection } from "discord.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const OPERATOR = "100000000000000001";
const GUILD = "100000000000000020";

const dispatch = vi.fn(async (_input: any) => {});
const openThread = vi.fn();
const startCall = vi.fn();
const callIn = vi.fn();
vi.mock("../../src/bot/messages.js", () => ({ dispatchToSdkSession: dispatch }));
vi.mock("../../src/bot/open-thread.js", () => ({ openThread }));
vi.mock("../../src/voice/call.js", () => ({ startCall, callIn, isJoining: () => false }));
vi.mock("../../src/shared/config.js", async (original) => {
  const real = await original<typeof import("../../src/shared/config.js")>();
  const config = real.parseAppConfig({ discord: { operatorUserId: OPERATOR } });
  return { ...real, getAppConfig: () => config };
});
vi.mock("../../src/sdk/index.js", async (original) => ({
  ...(await original<object>()), isSdkSessionBusy: () => false, interruptSdkSession: vi.fn(), refusedProvider: () => undefined,
}));

const { initDb } = await import("../../src/db/index.js");
const { AT_WORK, Secretary } = await import("../../src/bot/voice-secretary.js");
const { attendAll, followVoiceState } = await import("../../src/bot/voice.js");
const { threadEvents } = await import("../../src/shared/thread-events.js");
const { createQuestion, waitForAnswer } = await import("../../src/agent/questions.js");

const allow = { has: () => true };
const deny = { has: () => false };

function world() {
  const threads = new Map<string, any>();
  const text = (id: string, name: string, permissions = allow) =>
    ({ id, name, type: ChannelType.GuildText, rawPosition: Number(id), permissionsFor: () => permissions });
  const guild: any = {
    id: GUILD, available: true, afkChannelId: "afk",
    members: { me: {}, fetch: async () => member },
    name: "Workshop",
    channels: { fetchActiveThreads: async () => ({ threads: new Collection() }), cache: new Collection<string, any>([["1", text("1", "general")], ["2", text("2", "code")], ["3", text("3", "secret", deny)]]) },
    voiceStates: { cache: new Map<string, any>() },
  };
  const client = { channels: { fetch: async (id: string) => threads.get(id) ?? null } };
  const channel: any = { id: "voice", guild, client, type: ChannelType.GuildVoice, send: vi.fn(async () => ({})), permissionsFor: () => allow };
  const member: any = { id: OPERATOR, displayName: "Someone" };
  const thread = (id: string, over = {}) => {
    const one = {
      id, name: `Thread ${id}`, guildId: GUILD, parentId: "1", type: ChannelType.PublicThread, isThread: () => true,
      permissionsFor: () => allow, send: vi.fn(async () => ({ id: "echo" })), ...over,
    };
    threads.set(id, one);
    return one;
  };
  return { guild, channel, member, thread };
}

beforeAll(() => initDb());
beforeEach(() => vi.clearAllMocks());

describe("the secretary", () => {
  async function withThread(over = {}) {
    const w = world();
    const thread = w.thread("50", over);
    openThread.mockResolvedValue(thread);
    const secretary = new Secretary({ channel: w.channel, member: w.member });
    const news: string[] = [];
    const stop = secretary.watch((text) => news.push(text));
    return { ...w, one: thread, secretary, news, stop };
  }

  it("offers only channels the person can see", async () => {
    const { secretary, stop } = await withThread();
    const start = (await secretary.prepare()).tools.find((tool) => tool.name === "start_thread") as any;
    expect(start.parameters.properties.channel.enum).toEqual(["general", "code"]);
    expect(await secretary.run("start_thread", { task: "look", channel: "secret" })).toHaveProperty("error");
    expect(openThread).not.toHaveBeenCalled();
    stop();
  });

  it("starts a thread in the named channel and reports when it is done, until the call ends", async () => {
    const { secretary, news, stop } = await withThread();
    expect(await secretary.run("start_thread", { task: "Fix it", channel: "code" })).toMatchObject({ started: true, thread: 1, channel: "code", next: AT_WORK });
    expect(openThread.mock.calls[0][0]).toMatchObject({ prompt: "Fix it", userId: OPERATOR, channel: { id: "2" } });
    threadEvents.emit("answered", { channelId: "77", reply: "somebody else's" });
    threadEvents.emit("answered", { channelId: "50", reply: "It is fixed." });
    await vi.waitFor(() => expect(news).toHaveLength(1));
    expect(news[0]).toContain("It is fixed.");
    stop();
    threadEvents.emit("answered", { channelId: "50", reply: "more" });
    await new Promise((r) => setTimeout(r, 10));
    expect(news).toHaveLength(1);
  });

  it("passes on a question, and answers it instead of starting a turn", async () => {
    const { secretary, news, stop } = await withThread();
    await secretary.run("start_thread", { task: "Fix it" });
    const answer = waitForAnswer(createQuestion({ channelId: "50", userId: OPERATOR, question: "Which one?", options: ["a", "b"] }), 5);
    await vi.waitFor(() => expect(news[0]).toContain("Which one? Choices: a / b"));
    expect(await secretary.run("send_to_thread", { thread: 1, message: "b" })).toMatchObject({ answered_its_question: true });
    expect((await answer)?.answer).toBe("b");
    expect(dispatch).not.toHaveBeenCalled();
    expect(await secretary.run("send_to_thread", { thread: 1, message: "and more" })).toEqual({ sent: true, next: AT_WORK });
    expect(dispatch.mock.calls[0][0]).toMatchObject({ text: "and more", userId: OPERATOR, sessionThreadId: "50" });
    stop();
  });

  it.each([
    ["a private thread", { type: ChannelType.PrivateThread }],
    ["one the person cannot see", { permissionsFor: () => deny }],
    ["one of another server", { guildId: "other" }],
  ])("does not speak about %s", async (_name, over) => {
    const { secretary, news, stop } = await withThread(over);
    await secretary.run("start_thread", { task: "x" });
    expect(await secretary.run("send_to_thread", { thread: 1, message: "hi" })).toHaveProperty("error");
    threadEvents.emit("answered", { channelId: "50", reply: "hidden" });
    await new Promise((r) => setTimeout(r, 10));
    expect(news).toEqual([]);
    stop();
  });

  it("says so when there is no such thread", async () => {
    const { secretary, stop } = await withThread();
    expect(await secretary.run("read_thread", { thread: 9 })).toHaveProperty("error");
    stop();
  });
});

describe("joining by itself", () => {
  beforeEach(() => {
    vi.stubEnv("BOSON_API_KEY", "key");
    startCall.mockResolvedValue({ end: vi.fn(), tell: vi.fn() });
    callIn.mockReturnValue(undefined);
  });
  afterEach(() => vi.unstubAllEnvs());

  function move(userId: string, over = {}) {
    const { guild, channel } = world();
    Object.assign(channel, over);
    guild.voiceStates.cache.set(userId, { channel });
    followVoiceState({ channelId: null } as any, { id: userId, channelId: channel.id, guild } as any);
    return new Promise((r) => setTimeout(r, 10));
  }

  it("follows the operator, and nobody else", async () => {
    await move("100000000000000002");
    expect(startCall).not.toHaveBeenCalled();
    await move(OPERATOR);
    expect(startCall).toHaveBeenCalledOnce();
  });

  it("stays away without a key, and from the channel for people who are away", async () => {
    await move(OPERATOR, { id: "afk" });
    vi.stubEnv("BOSON_API_KEY", "");
    await move(OPERATOR);
    expect(startCall).not.toHaveBeenCalled();
  });

  it("looks for the operator at the start, except on a server that is not available", async () => {
    const { guild, channel } = world();
    guild.voiceStates.cache.set(OPERATOR, { channel });
    attendAll({ guilds: { cache: new Map([["1", { id: "1", available: false }], [GUILD, guild]]) } } as any);
    await vi.waitFor(() => expect(startCall).toHaveBeenCalledOnce());
  });

  it("leaves with the person it listens to", () => {
    const end = vi.fn();
    callIn.mockReturnValue({ userId: OPERATOR, channelId: "voice", end });
    const { guild } = world();
    followVoiceState({ channelId: "voice" } as any, { id: "100000000000000002", channelId: null, guild } as any);
    expect(end).not.toHaveBeenCalled();
    followVoiceState({ channelId: "voice" } as any, { id: OPERATOR, channelId: null, guild } as any);
    expect(end).toHaveBeenCalledOnce();
  });
});
