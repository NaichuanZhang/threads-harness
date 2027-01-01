// What a voice call can do with the threads, and when the bot joins by itself.

import { ChannelType, Collection } from "discord.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const OPERATOR = "100000000000000001";
const GUILD = "100000000000000020";

const dispatch = vi.fn(async (_input: any) => {});
const openThread = vi.fn();
const startCall = vi.fn();
const callIn = vi.fn();
const settings = vi.hoisted(() => ({ shareThreadsAcrossModels: false, modelServers: {} as Record<string, unknown> }));
const running = vi.hoisted(() => ({ sessions: [] as object[] }));
vi.mock("../../src/bot/messages.js", () => ({ dispatchToSdkSession: dispatch }));
vi.mock("../../src/bot/open-thread.js", () => ({ openThread }));
vi.mock("../../src/voice/call.js", () => ({ startCall, callIn, isJoining: () => false }));
vi.mock("../../src/shared/config.js", async (original) => {
  const real = await original<typeof import("../../src/shared/config.js")>();
  const config = real.parseAppConfig({ discord: { operatorUserId: OPERATOR } });
  return { ...real, getAppConfig: () => ({ ...config, ...settings }) };
});
vi.mock("../../src/sdk/index.js", async (original) => ({
  ...(await original<object>()), isSdkSessionBusy: () => false, interruptSdkSession: vi.fn(), refusedProvider: () => undefined,
  activeSdkSessions: () => running.sessions,
}));

const { initDb, setChannelConfig } = await import("../../src/db/index.js");
const { AT_WORK, Secretary } = await import("../../src/bot/voice-secretary.js");
const { setWakeService } = await import("../../src/bot/wakes.js");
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

  it("keeps threads on a model server out of the call, unless they are shared across models", async () => {
    const { secretary, stop } = await withThread();
    await secretary.run("start_thread", { task: "Fix it", channel: "code" });
    setChannelConfig("50", { settings: { localModel: true } });
    setChannelConfig("2", { settings: { localModel: true } });
    openThread.mockClear();
    try {
      expect(await secretary.run("send_to_thread", { thread: 1, message: "hello" })).toHaveProperty("error");
      expect(await secretary.run("start_thread", { task: "at home", channel: "code" })).toMatchObject({ error: expect.stringContaining("model server") });
      expect(openThread).not.toHaveBeenCalled();

      settings.shareThreadsAcrossModels = true;
      expect(await secretary.run("send_to_thread", { thread: 1, message: "hello" })).toMatchObject({ sent: true });
      expect(await secretary.run("start_thread", { task: "at home", channel: "code" })).toMatchObject({ started: true, channel: "code" });
    } finally {
      settings.shareThreadsAcrossModels = false;
      for (const id of ["50", "2"]) setChannelConfig(id, { settings: {} });
      stop();
    }
  });

  it("starts in a channel on a model server by itself only when threads are shared across models", async () => {
    const w = world();
    openThread.mockResolvedValue(w.thread("50"));
    setChannelConfig("1", { settings: { localModel: true } });
    try {
      const start = async () => {
        await new Secretary({ channel: w.channel, member: w.member }).run("start_thread", { task: "look" });
        return openThread.mock.lastCall![0].channel.name;
      };
      expect(await start()).toBe("code");
      settings.shareThreadsAcrossModels = true;
      expect(await start()).toBe("general");
    } finally {
      settings.shareThreadsAcrossModels = false;
      setChannelConfig("1", { settings: {} });
    }
  });

  describe("with threads shared across models", () => {
    const server = (over = {}) => ({ baseUrl: "http://box:3001", protocol: "anthropic", model: "vendor/big", contextTokens: 200_000, maxOutputTokens: 8192, emoji: "🔌", description: "", ...over });
    beforeEach(() => {
      settings.shareThreadsAcrossModels = true;
      settings.modelServers = { box: server(), broken: server({ apiKey: "${NOT_SET_ANYWHERE}" }) };
    });
    afterEach(() => {
      settings.shareThreadsAcrossModels = false;
      settings.modelServers = {};
      running.sessions = [];
      for (const id of ["1", "2", "50"]) setChannelConfig(id, { settings: {} });
    });
    const modelRule = async (w = world()) => {
      const { tools } = await new Secretary({ channel: w.channel, member: w.member }).prepare();
      return (tools.find(({ name }) => name === "start_thread") as any).parameters.properties.model.description as string;
    };

    it("does not let the voice model pick another one for a channel that has its own", async () => {
      expect(await modelRule()).toContain("choose by the task");
      expect(await modelRule()).not.toContain("Leave it out");
      setChannelConfig("2", { settings: { localModel: "box" } });
      expect(await modelRule()).toMatch(/choose by the task.*Leave it out for code/);
      setChannelConfig("1", { settings: { localModel: "box" } });
      expect(await modelRule()).toMatch(/Only when the person names one.*vendor\/big · box/);
    });

    it("says why a server cannot be used, instead of promising news", async () => {
      const { secretary, stop } = await withThread();
      await secretary.run("start_thread", { task: "Fix it" });
      openThread.mockClear();
      for (const id of ["2", "50"]) setChannelConfig(id, { settings: { localModel: "broken" } });
      const problem = { error: expect.stringContaining("NOT_SET_ANYWHERE") };
      expect(await secretary.run("start_thread", { task: "look", channel: "code" })).toMatchObject(problem);
      expect(openThread).not.toHaveBeenCalled();
      expect(await secretary.run("send_to_thread", { thread: 1, message: "hello" })).toMatchObject(problem);
      expect(dispatch).not.toHaveBeenCalled();
      stop();
    });

    it("names the server a thread runs on, also while its agent is up", async () => {
      const { secretary, stop } = await withThread();
      setChannelConfig("50", { settings: { localModel: "box" } });
      expect(await secretary.run("start_thread", { task: "Fix it" })).toMatchObject({ model: "vendor/big · box" });
      running.sessions = [{ channelId: "50", model: "vendor/big", server: "box" }];
      expect(await secretary.run("start_thread", { task: "Fix it" })).toMatchObject({ model: "vendor/big · box" });
      stop();
    });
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

  it("holds what apps want from a thread it is told to stop, also when nothing runs there, and says so", async () => {
    const { secretary, stop } = await withThread();
    await secretary.run("start_thread", { task: "fix it" });
    const hold = vi.fn(() => 2);
    setWakeService({ hold } as never);
    try {
      expect(await secretary.run("stop_thread", { thread: 1 })).toEqual({ error: "Nothing is running there", note: expect.stringContaining("Go on in /wakes") });
      expect(hold).toHaveBeenCalledWith("50");
      hold.mockReturnValue(0);
      expect(await secretary.run("stop_thread", { thread: 1 })).toEqual({ error: "Nothing is running there" });
    } finally {
      setWakeService(undefined);
      stop();
    }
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
