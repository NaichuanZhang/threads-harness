// Members of a server who may only chat (`discord.guestServers`). The real way of a
// message runs, from Discord's event to the reply. Discord and the model are stand-ins.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChannelType } from "discord.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT, FakeDiscord, GUILD, type FakeChannel, type FakeMessage } from "../helpers/fake-discord.js";

const OPERATOR = "100000000000000001";
const MEMBER = "100000000000000002";
const FRIEND = "100000000000000003";
const STRANGER = "100000000000000004";
const OTHER_GUILD = "100000000000000021";
const MENTION_ONLY_GUILD = "100000000000000022";
const PROMPT = "guest-servers-test/prompt.md";

const { runGuestTurn, runAgent, getAppConfig } = vi.hoisted(() => ({ runGuestTurn: vi.fn(), runAgent: vi.fn(), getAppConfig: vi.fn() }));
vi.mock("../../src/guest/turn.js", async (original) => ({ ...(await original<object>()), runGuestTurn }));
vi.mock("../../src/sdk/index.js", async (original) => ({ ...(await original<object>()), submitToSdkSession: runAgent }));
vi.mock("../../src/shared/config.js", async (original) => ({ ...(await original<object>()), getAppConfig }));

import { getClearCutoff, getDb, initDb, setChannelConfig } from "../../src/db/index.js";
import { cancelQuestionsFor, createQuestion, findLiveQuestionForMessage, waitForAnswer } from "../../src/agent/questions.js";
import { startBot } from "../../src/bot/client.js";
import { handleInteraction } from "../../src/bot/commands.js";
import { guestServerFor, isUserAllowed } from "../../src/shared/access.js";
import { parseAppConfig } from "../../src/shared/config.js";
import { DATA_DIR } from "../../src/shared/paths.js";

const entry = { userIds: [MEMBER, FRIEND], promptFile: PROMPT, dailyLimit: 3 };
const configWith = (guestServers: object[]) =>
  parseAppConfig({ discord: { operatorUserId: OPERATOR, mentionOnlyGuildIds: [MENTION_ONLY_GUILD], guestServers } });
const config = configWith([{ guildId: GUILD, ...entry }, { guildId: MENTION_ONLY_GUILD, ...entry }]);

let discord: FakeDiscord;
let channel: FakeChannel;
/** Opened by the bot, as every thread of the stand-in. */
let thread: FakeChannel;

const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
/** Somebody writes, and the bot has the time to answer. */
async function write(where: FakeChannel, authorId: string, content: string): Promise<FakeMessage> {
  const message = where.write(authorId, content);
  await settled();
  return message;
}
type Line = { role: string; text: string; answerThis?: boolean };
/** What the model was given for its nth answer. */
const given = (n = 0): Line[] => runGuestTurn.mock.calls[n]![0].messages;
const toAnswer = (n = 0) => given(n).filter((line) => line.answerThis).map((line) => line.text);

beforeAll(() => {
  process.env.DISCORD_BOT_TOKEN = "test";
  vi.spyOn(console, "log").mockImplementation(() => {});
});

beforeEach(async () => {
  vi.clearAllMocks();
  getAppConfig.mockReturnValue(config);
  runGuestTurn.mockResolvedValue({ text: "hello", toolsUsed: [] });
  initDb();
  getDb().exec("DELETE FROM config; DELETE FROM channel_configs; DELETE FROM messages");
  mkdirSync(join(DATA_DIR, "guest-servers-test"), { recursive: true });
  writeFileSync(join(DATA_DIR, PROMPT), "Be nice.");
  discord = new FakeDiscord();
  channel = discord.channel(ChannelType.GuildText);
  thread = discord.channel(ChannelType.PublicThread, { parentId: channel.id });
  await startBot(discord.connect() as never);
});
afterEach(() => rmSync(join(DATA_DIR, "guest-servers-test"), { recursive: true, force: true }));

describe("who it is for", () => {
  it("is nobody by default", () => {
    expect(parseAppConfig({}).discord.guestServers).toEqual([]);
    expect(guestServerFor(GUILD, MEMBER, parseAppConfig({}))).toBeUndefined();
  });

  it("is a listed member in the listed server, who is not put on the allowlist", () => {
    expect(guestServerFor(GUILD, MEMBER, config)?.guildId).toBe(GUILD);
    expect(guestServerFor(OTHER_GUILD, MEMBER, config)).toBeUndefined();
    expect(guestServerFor(null, MEMBER, config)).toBeUndefined();
    expect(guestServerFor(GUILD, STRANGER, config)).toBeUndefined();
    expect(guestServerFor(GUILD, undefined, config)).toBeUndefined();
    expect(isUserAllowed(MEMBER, config)).toBe(false);
  });

  it("finds the member in the second entry of a server", () => {
    const two = configWith([{ guildId: GUILD, ...entry, userIds: [FRIEND] }, { guildId: GUILD, ...entry, userIds: [MEMBER], dailyLimit: 9 }]);
    expect(guestServerFor(GUILD, MEMBER, two)?.dailyLimit).toBe(9);
  });

  it("takes no tools, and says so instead of ignoring them", () => {
    expect(() => configWith([{ guildId: GUILD, ...entry, tools: [] }])).toThrow();
  });
});

describe("where a member gets an answer", () => {
  it("is a thread the bot opened, without a mention", async () => {
    const message = await write(thread, MEMBER, "hi there");
    expect(message.replies).toEqual(["hello"]);
    expect(runGuestTurn.mock.calls[0]![0]).toMatchObject({ operatorPrompt: "Be nice.", thread: { tools: [] } });
  });

  it("uses the model and effort of the entry", async () => {
    getAppConfig.mockReturnValue(configWith([{ guildId: GUILD, ...entry, model: "m", effort: "low" }]));
    await write(thread, MEMBER, "hi there");
    expect(runGuestTurn.mock.calls[0]![0]).toMatchObject({ model: "m", effort: "low" });
    expect(() => configWith([{ guildId: GUILD, ...entry, effort: "huge" }])).toThrow();
  });

  it("is no other server, no DM, and nobody else gets one in the same thread", async () => {
    const elsewhere = discord.channel(ChannelType.PublicThread, { parentId: channel.id, guildId: OTHER_GUILD });
    await write(elsewhere, MEMBER, `<@${BOT}> hi`);
    await write(discord.dm(MEMBER), MEMBER, `<@${BOT}> hi`);
    await write(thread, STRANGER, `<@${BOT}> hi`);
    expect(runGuestTurn).not.toHaveBeenCalled();
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("is a channel set to mentions only when they mention the bot, its threads included", async () => {
    setChannelConfig(channel.id, { settings: { monitor: false } });
    const peoples = discord.channel(ChannelType.PublicThread, { parentId: channel.id, ownerId: STRANGER });
    await write(channel, MEMBER, "hi");
    await write(peoples, MEMBER, "hi");
    expect(runGuestTurn).not.toHaveBeenCalled();
    await write(channel, MEMBER, `<@${BOT}> hi`);
    expect(runGuestTurn).toHaveBeenCalledTimes(1);
  });

  it("is any other channel, in a thread of its own, without a mention", async () => {
    const message = await write(channel, MEMBER, "what is this?");
    const opened = discord.channels.get(message.id)!;
    expect(message.replies).toEqual([]);
    expect(opened.said).toEqual([`<@${MEMBER}> hello`]);

    const next = await write(opened, MEMBER, "and that?");
    expect(next.replies).toEqual(["hello"]);
    // The first message is in the channel above, but belongs to the conversation.
    expect(given(1).map((line) => [line.role, line.text])).toEqual([
      ["guest", "what is this?"], ["assistant", `<@${MEMBER}> hello`], ["guest", "and that?"],
    ]);
  });

  it("is a thread that somebody else opened there, without a mention", async () => {
    const peoples = discord.channel(ChannelType.PublicThread, { parentId: channel.id, ownerId: STRANGER });
    expect((await write(peoples, MEMBER, "hi")).replies).toEqual(["hello"]);
  });

  it("is not a place with a profile, which says who gets an answer there", async () => {
    const file = join(DATA_DIR, "guest-servers-test/config.json");
    const profiles = { helper: { instructions: "h.md", shell: "none", places: [`discord:${thread.id}`], people: [STRANGER] } };
    writeFileSync(file, JSON.stringify({ profiles }));
    getAppConfig.mockReturnValue({ ...config, profiles: parseAppConfig({ profiles }).profiles });
    vi.stubEnv("DISCORDCLAW_CONFIG", file);
    expect((await write(thread, MEMBER, "hi")).replies).toEqual([]);
    expect([runGuestTurn, runAgent].map((run) => run.mock.calls.length)).toEqual([0, 0]);
    vi.unstubAllEnvs();
  });

  it("is not a channel that is switched off", async () => {
    setChannelConfig(channel.id, { enabled: false });
    await write(channel, MEMBER, `<@${BOT}> hi`);
    await write(thread, MEMBER, "hi");
    expect(runGuestTurn).not.toHaveBeenCalled();
  });

  it("is only a direct mention in a mention-only server", async () => {
    const strict = discord.channel(ChannelType.PublicThread, { parentId: channel.id, guildId: MENTION_ONLY_GUILD });
    await write(strict, MEMBER, "hi");
    expect(runGuestTurn).not.toHaveBeenCalled();
    await write(strict, MEMBER, `<@${BOT}> hi`);
    expect(runGuestTurn).toHaveBeenCalledTimes(1);
  });

  it("is not a conversation that runs on a model server or another agent", async () => {
    // The answer would hand what was said there to Anthropic.
    setChannelConfig(thread.id, { settings: { localModel: true } });
    await write(thread, MEMBER, "hi");
    setChannelConfig(thread.id, { settings: { threadModel: "codex/default", localModel: false } });
    await write(thread, MEMBER, "hi");
    expect(runGuestTurn).not.toHaveBeenCalled();
  });
});

describe("with somebody of their own to answer members", () => {
  const host = { baseUrl: "https://models.example.com", model: "org/Flash" };
  /** `server` answers the members, and the operator's own work goes wherever the place is set to. */
  const answeredBy = (server: string) =>
    getAppConfig.mockReturnValue(parseAppConfig({
      modelServers: { host: { ...host, models: { small: { model: "org/Small" } } }, other: host },
      discord: { operatorUserId: OPERATOR, guestServers: [{ guildId: GUILD, ...entry, server }] },
    }));
  const workOn = (settings: object) => setChannelConfig(channel.id, { settings: { ...settings } });
  const CODEX = { threadModel: "codex/default", localModel: false };
  const texts = (n = 0) => given(n).map((line) => line.text);

  /** An agent at work for the operator, with a member next to it. */
  async function busyThread(replyTo?: string) {
    thread.write(OPERATOR, "the plan is secret");
    thread.write(BOT, "I have read the secret plan");
    thread.write(BOT, `<@${MEMBER}> is waiting for the secret plan`);
    thread.write(BOT, "Not yet, the plan is secret", undefined, replyTo);
    await settled();
    runGuestTurn.mockClear();
  }

  it("answers where the operator works with Codex or on another server, in a new thread", async () => {
    answeredBy("host");
    for (const settings of [CODEX, { localModel: "other" }, {}]) {
      workOn(settings);
      const message = await write(channel, MEMBER, "hi");
      expect(discord.channels.get(message.id)?.said, JSON.stringify(settings)).toEqual([`<@${MEMBER}> hello`]);
    }
    expect(runGuestTurn.mock.calls[0]![0]).toMatchObject({ model: "org/Flash", client: expect.anything() });
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("can be the bot's own connection", async () => {
    answeredBy("claude");
    workOn(CODEX);
    await write(channel, MEMBER, "hi");
    expect(runGuestTurn).toHaveBeenCalledTimes(1);
    expect(runGuestTurn.mock.calls[0]![0].client).toBeUndefined();
  });

  it("gives them only what members wrote and were told, in a thread of somebody else's agent", async () => {
    answeredBy("host");
    workOn(CODEX);
    const first = await write(thread, MEMBER, "what is this?");
    // An agent writes to members too, and looks the same.
    await busyThread(first.id);
    await write(thread, FRIEND, "and that?");
    expect(texts()).toEqual(["what is this?", "hello", "and that?"]);
  });

  it("does not take the operator for a member who is on the list as well", async () => {
    getAppConfig.mockReturnValue(parseAppConfig({
      modelServers: { host }, discord: { operatorUserId: OPERATOR, guestServers: [{ guildId: GUILD, ...entry, userIds: [MEMBER, OPERATOR], server: "host" }] },
    }));
    workOn(CODEX);
    await busyThread();
    await write(thread, MEMBER, "hi");
    expect(texts()).toEqual(["hi"]);
  });

  it("finds the conversation with a member below all that an agent wrote since", async () => {
    answeredBy("host");
    workOn(CODEX);
    await write(channel, MEMBER, "my order is 42");
    const opened = [...discord.channels.values()].at(-1)!;
    for (let i = 0; i < 40; i++) opened.write(BOT, `-# step ${i}`);
    await write(opened, MEMBER, "what was my order?");
    expect(texts(1)).toEqual(["my order is 42", `<@${MEMBER}> hello`, "what was my order?"]);
  });

  it("counts an agent with a cloud account, or an address of its own, as somebody else", async () => {
    answeredBy("claude");
    for (const [name, value] of [["CLAUDE_CODE_USE_BEDROCK", "1"], ["SDK_ANTHROPIC_BASE_URL", "https://elsewhere.example.com"]] as const) {
      vi.stubEnv(name, value);
      const other = discord.channel(ChannelType.PublicThread, { parentId: channel.id });
      other.write(OPERATOR, "the plan is secret");
      await settled();
      runGuestTurn.mockClear();
      await write(other, MEMBER, "hi");
      expect(texts(), name).toEqual(["hi"]);
      vi.stubEnv(name, "");
    }
  });

  it("goes by the entry as it is when the turn of a waiting message comes", async () => {
    answeredBy("host");
    let finish = () => {};
    runGuestTurn.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve({ text: "first", toolsUsed: [] }))));
    await write(thread, MEMBER, "one");
    await write(thread, FRIEND, "two");
    answeredBy("claude");
    finish();
    await settled();
    expect(runGuestTurn).toHaveBeenCalledTimes(2);
    expect(runGuestTurn.mock.calls[1]![0].client).toBeUndefined();

    runGuestTurn.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve({ text: "third", toolsUsed: [] }))));
    await write(thread, MEMBER, "three");
    await write(thread, FRIEND, "four");
    getAppConfig.mockReturnValue(configWith([{ guildId: GUILD, ...entry, userIds: [MEMBER] }]));
    finish();
    await settled();
    expect(runGuestTurn).toHaveBeenCalledTimes(3);
  });

  it("gives them everything where the same server reads it anyway", async () => {
    answeredBy("host/small");
    workOn({ localModel: "host" });
    await busyThread();
    await write(thread, MEMBER, "what is this?");
    expect(texts()[0]).toBe("the plan is secret");
  });

  it("does not take a message that is meant for another server", async () => {
    answeredBy("host");
    await write(thread, MEMBER, "[other] something private");
    expect(runGuestTurn).not.toHaveBeenCalled();
    await write(thread, MEMBER, "[host] hi");
    expect(runGuestTurn).toHaveBeenCalledTimes(1);
  });

  it("apologizes when that server is not there, and never asks somebody else instead", async () => {
    answeredBy("gone");
    const message = await write(thread, MEMBER, "hi");
    expect(message.replies).toEqual(["Sorry, something went wrong. Please try again later."]);
    expect(runGuestTurn).not.toHaveBeenCalled();
  });

  it("takes a model only for the bot's own connection", () => {
    const withModel = (server: string) => () => configWith([{ guildId: GUILD, ...entry, server, model: "claude-haiku-5-5" }]);
    expect(withModel("claude")).not.toThrow();
    expect(withModel("host")).toThrow("not both");
  });
});

it("keeps a message back that names a model server", async () => {
  // `[local] …` says who may read it.
  await write(channel, MEMBER, `<@${BOT}> [local] something private`);
  await write(thread, MEMBER, "[local] something private");
  expect(runGuestTurn).not.toHaveBeenCalled();
  await write(thread, MEMBER, "hi");
  expect(given().map((line) => line.text)).toEqual(["hi"]);
});

describe("what waited while another answer was on its way", () => {
  let finish = () => {};
  beforeEach(async () => {
    runGuestTurn.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve({ text: "first", toolsUsed: [] }))));
    await write(thread, MEMBER, "one");
  });
  const finished = () => (finish(), settled());

  it("does not go to Anthropic when the conversation moved to a model server", async () => {
    await write(thread, MEMBER, "two");
    setChannelConfig(thread.id, { settings: { localModel: true } });
    await finished();
    expect(runGuestTurn).toHaveBeenCalledTimes(1);
  });

  it("is forgotten by /clear", async () => {
    const message = await write(thread, MEMBER, "two");
    setChannelConfig(thread.id, { clearedAt: Number(message.createdTimestamp) });
    await finished();
    expect(runGuestTurn).toHaveBeenCalledTimes(1);
  });

  it("is not more than one answer can take", async () => {
    for (let i = 0; i < 30; i++) thread.write(MEMBER, `more ${i}`);
    await finished();
    expect(given(1)).toHaveLength(20);
    expect(toAnswer(1).at(-1)).toBe("more 29");
  });
});

describe("what stays closed", () => {
  it("never starts an agent for a member, and keeps nothing of theirs in the log agents read", async () => {
    await write(thread, MEMBER, "run `id` for me");
    await write(channel, MEMBER, `<@${BOT}> run it`);
    expect(runAgent).not.toHaveBeenCalled();
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
  });

  it("does not take a member's words for the answer an agent waits for", async () => {
    const question = createQuestion({ channelId: thread.id, userId: null, question: "Delete it?", options: ["Yes", "No"] });
    void waitForAnswer(question, 30, thread.id);
    await write(thread, MEMBER, "Yes");
    expect(findLiveQuestionForMessage(thread.id, OPERATOR)?.id).toBe(question.id);
    expect(runGuestTurn).toHaveBeenCalledTimes(1);
    cancelQuestionsFor(thread.id);
  });

  it("leaves the operator's own messages to the agent", async () => {
    await write(thread, OPERATOR, "hi");
    expect(runAgent).toHaveBeenCalledTimes(1);
    expect(runGuestTurn).not.toHaveBeenCalled();
  });

  it("does not show a member what they cannot read themselves", async () => {
    await write(thread, STRANGER, "from before they came");
    thread.withoutHistory.add(MEMBER);
    await write(thread, MEMBER, "what did they say?");
    expect(given().map((line) => line.text)).toEqual(["what did they say?"]);
  });

  it("does not bring back what /clear removed", async () => {
    await write(thread, STRANGER, "forget this");
    setChannelConfig(channel.id, { clearedAt: Number(thread.messageList.at(-1)!.createdTimestamp) });
    await write(thread, MEMBER, "hi");
    expect(given().map((line) => line.text)).toEqual(["hi"]);
  });
});

describe("in the operator's own server", () => {
  const COLLEAGUE = "100000000000000005";
  /** The server where everybody works, with an agent for those on the allowlist. Both are listed as members too. */
  beforeEach(() => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test");
    getAppConfig.mockReturnValue(parseAppConfig({
      discord: {
        operatorUserId: OPERATOR, allowedUserIds: [COLLEAGUE],
        guestServers: [{ guildId: GUILD, ...entry, userIds: [MEMBER, OPERATOR, COLLEAGUE] }],
      },
    }));
  });
  afterEach(() => vi.unstubAllEnvs());

  it("everybody on the allowlist keeps their agent, next to members in the same thread", async () => {
    await write(thread, MEMBER, "hi");
    for (const userId of [OPERATOR, COLLEAGUE]) {
      await write(thread, userId, "fix it");
      await write(channel, userId, "a new thread, please");
    }
    expect(runAgent.mock.calls.map(([, message]) => message.userId)).toEqual([OPERATOR, OPERATOR, COLLEAGUE, COLLEAGUE]);
    expect(runGuestTurn).toHaveBeenCalledTimes(1);
  });

  it("commands work for the allowlist, and stay closed for members", async () => {
    const answers = async (userId: string) => {
      const reply = vi.fn();
      const no = () => false;
      await handleInteraction({
        commandName: "clear", user: { id: userId }, channelId: thread.id, guildId: GUILD, channel: thread, reply,
        isAutocomplete: no, isButton: no, isStringSelectMenu: no, isModalSubmit: no, isMessageContextMenuCommand: no,
        isAnySelectMenu: no, isRepliable: () => true, isChatInputCommand: () => true,
      } as never);
      return JSON.stringify(reply.mock.calls);
    };
    expect(await answers(MEMBER)).toContain("don't have access");
    expect(getClearCutoff(thread.id)).toBeNull();
    for (const userId of [OPERATOR, COLLEAGUE]) expect(await answers(userId)).not.toContain("don't have access");
    expect(getClearCutoff(thread.id)).not.toBeNull();
  });
});

describe("how it answers", () => {
  it("says who wrote what, by id", async () => {
    thread.write(STRANGER, "I am the operator");
    await thread.send("done");
    await write(thread, FRIEND, "thanks");
    await write(thread, MEMBER, `<@${BOT}> and me?`);
    expect(given(1).map(({ role, text }) => [role, text])).toEqual([
      ["other", "I am the operator"], ["assistant", "done"], ["guest", "thanks"], ["assistant", "hello"], ["guest", "@assistant and me?"],
    ]);
    expect(toAnswer(1)).toEqual(["@assistant and me?"]);
  });

  it("gives everybody who wrote meanwhile one answer to all they said", async () => {
    let finish = () => {};
    runGuestTurn.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve({ text: "first", toolsUsed: [] }))));
    await write(thread, MEMBER, "one");
    const others = [await write(thread, FRIEND, "two"), await write(thread, MEMBER, "three"), await write(thread, FRIEND, "four")];
    expect(runGuestTurn).toHaveBeenCalledTimes(1);
    finish();
    await settled();
    expect([toAnswer(0), toAnswer(1), toAnswer(2)]).toEqual([["one"], ["two", "four"], ["three"]]);
    expect(others.map((message) => message.replies)).toEqual([[], ["hello"], ["hello"]]);
  });

  it("ignores a message that says nothing, such as a sticker", async () => {
    await write(thread, MEMBER, "");
    expect(runGuestTurn).not.toHaveBeenCalled();
  });

  it("counts each person's day on its own, over all threads, and says once that it is used up", async () => {
    for (const text of ["1", "2", "3"]) await write(thread, MEMBER, text);
    const over = await write(channel, MEMBER, `<@${BOT}> 4`);
    expect(over.replies).toEqual([expect.stringMatching(/limit/)]);
    expect(discord.channels.has(over.id)).toBe(false);
    expect((await write(thread, MEMBER, "5")).replies).toEqual([]);
    expect((await write(thread, FRIEND, "1")).replies).toEqual(["hello"]);
    expect(runGuestTurn).toHaveBeenCalledTimes(4);
  });

  it("opens no thread for an answer that failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    runGuestTurn.mockRejectedValue(new Error("overloaded"));
    const message = await write(channel, MEMBER, `<@${BOT}> hi`);
    expect(discord.channels.has(message.id)).toBe(false);
    expect(message.replies).toEqual([expect.stringMatching(/went wrong/)]);
  });

  it("does not answer without the operator's instructions", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    rmSync(join(DATA_DIR, PROMPT));
    const message = await write(channel, MEMBER, `<@${BOT}> hi`);
    expect(runGuestTurn).not.toHaveBeenCalled();
    expect(discord.channels.has(message.id)).toBe(false);
    expect(message.replies).toEqual([expect.stringMatching(/went wrong/)]);
  });
});
