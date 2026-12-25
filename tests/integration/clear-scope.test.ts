// /clear and /local must reach the threads of a channel whose session is not
// running, and what /clear hides must stay hidden after a restart. Everything
// goes through the real command handler; only the Agent SDK's query() and the
// Discord objects are stand-ins.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const OPERATOR = "100000000000000001";
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
// Nothing here may reach the network.
vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "test");

/** The options of every child that was started, oldest first. */
const children: Array<Record<string, any>> = [];
/** Holds the next child's ending until it resolves: a real one takes a moment to go. */
let lingers: Promise<void> | undefined;

vi.mock("@anthropic-ai/claude-agent-sdk", async (orig) => ({
  ...((await orig()) as object),
  query: ({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, any> }) => {
    const session_id = options.resume ?? `transcript-${children.length}`;
    children.push(options);
    const end = lingers;
    lingers = undefined;
    const base = { session_id, parent_tool_use_id: null };
    const gen = (async function* () {
      for await (const _ of prompt) {
        yield { type: "system", subtype: "init", ...base, model: "claude-opus-5-5", tools: [], capabilities: [] };
        yield { type: "result", subtype: "success", is_error: false, ...base, result: "ok" };
      }
      await end;
    })();
    return Object.assign(gen, { interrupt: async () => undefined, close: () => {} });
  },
}));

const { addMessage, createSession, getChannelConfig, initDb } = await import("../../src/db/index.js");
const { handleInteraction } = await import("../../src/bot/commands.js");
const { createBridgeMcpServer } = await import("../../src/sdk/bridge.js");
const sdk = await import("../../src/sdk/session.js");

const until = async (ready: () => unknown) => {
  for (let i = 0; !ready(); i++) {
    if (i > 3_000) throw new Error(`never happened: ${ready}`);
    await new Promise((r) => setTimeout(r, 3));
  }
};

let n = 0;
/** Ids no other test uses: every test file shares one database. */
let guildId: string, channelId: string, threadId: string;

const target = (id: string, parentId: string | null = channelId) => ({
  id, parentId, guildId, send: async () => ({ id: "m", edit: async () => {} }), sendTyping: async () => {},
});

/** Say something in a thread, then let its session end the way the idle reaper ends it. */
async function talkThenIdle(id: string, parentId: string | null = channelId): Promise<Record<string, any>> {
  const before = children.length;
  sdk.submitToSdkSession(target(id, parentId), { text: "hello", userId: OPERATOR, userName: "someone" });
  await until(() => children.length > before && getChannelConfig(id)?.settings.sdkSessionId);
  await sdk.stopSdkSession(id);
  return children[before]!;
}

/** Run a slash command in a channel, or in one of its threads. */
async function command(commandName: string, where: { id: string; parentId?: string }, options: Record<string, string> = {}) {
  const replies: string[] = [];
  await handleInteraction({
    commandName, guildId, channelId: where.id,
    user: { id: OPERATOR, tag: "someone" },
    channel: { id: where.id, parentId: where.parentId ?? null, isThread: () => Boolean(where.parentId) },
    options: { getString: (name: string) => options[name] ?? null },
    isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
    isChatInputCommand: () => true,
    reply: async (r: { content: string }) => void replies.push(r.content),
  } as never);
  return replies.join("\n");
}

beforeAll(() => initDb());
beforeEach(() => {
  const base = `clear-scope-${++n}`;
  guildId = `${base}-guild`;
  channelId = `${base}-channel`;
  threadId = `${base}-thread`;
});

describe("a session that is not running", () => {
  it("resumes when nobody cleared it", async () => {
    await talkThenIdle(threadId);
    expect((await talkThenIdle(threadId)).resume).toBeTruthy();
  });

  it("starts fresh after /clear in the channel above it", async () => {
    await talkThenIdle(threadId);
    const reply = await command("clear", { id: channelId });
    expect(reply).toContain("1 idle");
    expect((await talkThenIdle(threadId)).resume).toBeUndefined();
  });

  it("starts fresh after /local in the channel above it", async () => {
    await talkThenIdle(threadId);
    await command("local", { id: channelId }, { mode: "on" });
    const child = await talkThenIdle(threadId);
    expect(child.env.ANTHROPIC_AUTH_TOKEN).toBe("sk-local");
    expect(child.resume).toBeUndefined();
  });

  it("is left alone by /clear in another channel or a sibling thread", async () => {
    await talkThenIdle(threadId);
    await command("clear", { id: `${channelId}-other` });
    await command("clear", { id: `${threadId}-sibling`, parentId: channelId });
    expect((await talkThenIdle(threadId)).resume).toBeTruthy();
  });
});

it("a message sent while /clear is still stopping the session does not bring it back", async () => {
  let gone = () => {};
  lingers = new Promise((r) => { gone = r; });
  const say = () => sdk.submitToSdkSession(target(threadId), { text: "hello", userId: OPERATOR, userName: "someone" });
  say();
  await until(() => getChannelConfig(threadId)?.settings.sdkSessionId);
  const before = children.length;

  const clearing = command("clear", { id: channelId });
  say();
  await until(() => children.length > before);
  gone();
  expect(await clearing).toContain("1 running");
  expect(children[before]!.resume).toBeUndefined();
  await sdk.stopSdkSession(threadId);
  // The new conversation is kept: only the cleared one is gone.
  expect((await talkThenIdle(threadId)).resume).toBe(`transcript-${before}`);
});

describe("what /clear hides from the history tools", () => {
  const cleared = "said before the clear";
  const after = "said after the clear";

  /** Read a tool the way a session would, from modules loaded after a "restart". */
  async function afterRestart(tool: string, args: object, session: object) {
    vi.resetModules();
    const { setDiscordClient } = await import("../../src/agent/tools.js");
    const { createBridgeMcpServer: create } = await import("../../src/sdk/bridge.js");
    const scrollback = [
      { id: "2", content: after, createdTimestamp: Date.now() + 60_000 },
      { id: "1", content: cleared, createdTimestamp: Date.now() - 60_000 },
    ];
    setDiscordClient({
      channels: {
        // discord.js puts the id in a URL and leaves %xx as it is, so the answer carries the decoded id.
        fetch: async (asked: string, id = decodeURIComponent(asked)) => ({
          id, guildId, isThread: () => id === threadId, parentId: id === threadId ? channelId : "a-category",
          messages: { fetch: async () => new Map(scrollback.map((m) => [m.id, m])) },
        }),
      },
    });
    return call(create, tool, args, session);
  }

  async function call(create: typeof createBridgeMcpServer, tool: string, args: object, session: object): Promise<string> {
    const server = create({ channelId: threadId, guildId, ...session } as never);
    const registered = (server.instance as any)._registeredTools[tool];
    const result = await registered.handler(args, {});
    return result.content[0].text;
  }

  it("is there until someone clears it", async () => {
    expect(await afterRestart("get_channel_history", {}, {})).toContain(cleared);
  });

  it("stays hidden in the thread it was typed in", async () => {
    await command("clear", { id: threadId, parentId: channelId });
    const text = await afterRestart("get_channel_history", {}, {});
    expect(text).toContain(after);
    expect(text).not.toContain(cleared);
  });

  it("stays hidden in the threads of the channel it was typed in, and in the channel", async () => {
    await command("clear", { id: channelId });
    for (const id of [threadId, channelId]) {
      const text = await afterRestart("get_channel_history", { channel_id: id }, {});
      expect(text, id).toContain(after);
      expect(text, id).not.toContain(cleared);
    }
  });

  it("stays hidden when the channel id is percent-encoded", async () => {
    await command("clear", { id: threadId, parentId: channelId });
    const encoded = `%${threadId.charCodeAt(0).toString(16)}${threadId.slice(1)}`;
    const text = await afterRestart("get_channel_history", { channel_id: encoded }, {});
    expect(text).toContain(after);
    expect(text).not.toContain(cleared);
  });

  it("stays hidden in the bot's own copy of the conversation", async () => {
    const row = createSession({ id: `${threadId}-row`, discordKey: `thread:${threadId}`, guildId, channelId: threadId, userId: OPERATOR });
    addMessage({ sessionId: row.id, role: "user", content: cleared });
    await talkThenIdle(threadId);
    expect(await call(createBridgeMcpServer, "get_conversation_history", {}, {})).toContain(cleared);

    await new Promise((r) => setTimeout(r, 5));
    await command("clear", { id: channelId });
    await new Promise((r) => setTimeout(r, 5));
    addMessage({ sessionId: row.id, role: "user", content: after });

    const text = await afterRestart("get_conversation_history", {}, {});
    expect(text).toContain(after);
    expect(text).not.toContain(cleared);
    expect(JSON.parse(await afterRestart("get_conversation_stats", {}, {}))).toMatchObject({ totalMessages: 1 });
  });
});
