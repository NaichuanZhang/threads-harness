// /fork through the real command handler and the SDK's real forkSession(), on
// transcripts in a temporary home folder. Only query() and the Discord objects
// are stand-ins.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChannelType } from "discord.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const OPERATOR = "100000000000000001";
const home = mkdtempSync(path.join(tmpdir(), "fork-home-"));
vi.stubEnv("HOME", home);
vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
// Nothing here may reach the network.
vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "test");
vi.stubEnv("THREAD_AUTO_TITLE", "0");

const children: Array<{ options: Record<string, any>; heard: string[] }> = [];
/** Holds every turn open until it resolves. */
let working: Promise<void> | undefined;

vi.mock("@anthropic-ai/claude-agent-sdk", async (orig) => ({
  ...((await orig()) as object),
  query: ({ prompt, options }: { prompt: AsyncIterable<any>; options: Record<string, any> }) => {
    const child = { options, heard: [] as string[] };
    children.push(child);
    const base = { session_id: options.resume ?? randomUUID(), parent_tool_use_id: null };
    const gen = (async function* () {
      for await (const message of prompt) {
        child.heard.push(JSON.stringify(message.message.content));
        yield { type: "system", subtype: "init", ...base, model: "claude-opus-5-5", tools: [], capabilities: [] };
        await working;
        yield {
          type: "result", subtype: "success", is_error: false, ...base, result: "ok",
          duration_ms: 1200, total_cost_usd: 0.25,
          usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 },
        };
      }
    })();
    return Object.assign(gen, { interrupt: async () => undefined, close: () => {} });
  },
}));

/** Where guests write. */
const guests: string[] = [];
vi.mock("../../src/shared/access.js", async (orig) => ({
  ...((await orig()) as object),
  guestThreadFor: (id: string) => (guests.includes(id) ? { threadId: id } : undefined),
}));

const { getChannelConfig, getDb, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { plannedAgent } = await import("../../src/sdk/destination.js");
const { handleInteraction, slashCommands } = await import("../../src/bot/commands.js");
const { claudeProjectDir } = await import("../../src/providers/claude/transcripts.js");
const { sdkSessionDir } = await import("../../src/sdk/session-dirs.js");
const sdk = await import("../../src/sdk/session.js");

const until = async (ready: () => unknown) => {
  for (let i = 0; !ready(); i++) {
    if (i > 3_000) throw new Error(`never happened: ${ready}`);
    await new Promise((r) => setTimeout(r, 3));
  }
};

let n = 0;
let guildId: string, channelId: string, threadId: string, forkId: string, sessionId: string;
let created: Array<Record<string, unknown>>;
let posted: string[];

const transcript = (id: string, thread: string) =>
  path.join(claudeProjectDir(sdkSessionDir(thread, channelId)), `${id}.jsonl`);

/** Give the source thread a stored session with one exchange on disk. */
function haveConversation(settings: Record<string, unknown> = {}): void {
  const cwd = sdkSessionDir(threadId, channelId);
  const [ask, answer] = [randomUUID(), randomUUID()];
  const line = (type: string, uuid: string, parentUuid: string | null, content: unknown) =>
    JSON.stringify({
      type, uuid, parentUuid, sessionId, cwd, isSidechain: false, userType: "external", version: "2.0.0",
      timestamp: new Date().toISOString(), message: { role: type, content },
    });
  const file = transcript(sessionId, threadId);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${line("user", ask, null, "the word is marzipan")}\n${line("assistant", answer, ask, [{ type: "text", text: "noted" }])}\n`,
  );
  setChannelConfig(threadId, { guildId, parentId: channelId, settings: { ...settings, sdkSessionId: sessionId } });
}

const everything = { has: () => true };
/** All but these permissions. */
const without = (...missing: string[]) => ({ has: (asked: string | string[]) => ![asked].flat().some((one) => missing.includes(one)) });
const BOT = { id: "the-bot" };

interface TextChannelLike { id: string; type: ChannelType; guildId: string; person: typeof everything; bot: typeof everything }

async function fork(
  options: Record<string, string> = {},
  where: { isThread?: boolean; type?: ChannelType; parentType?: ChannelType; to?: Partial<TextChannelLike> } = {},
): Promise<string> {
  const replies: string[] = [];
  const newThread = (parentId: string) => ({
    id: forkId, parentId, guildId,
    send: async (m: string | { content: string }) => {
      posted.push(typeof m === "string" ? m : m.content);
      return { id: "opener", edit: async () => {} };
    },
    sendTyping: async () => {},
    members: { add: async () => {} },
  });
  const textChannel = ({ id = channelId, type = ChannelType.GuildText, person = everything, bot = everything, ...more }: Partial<TextChannelLike>) => ({
    id, name: "general", type, guildId, ...more,
    permissionsFor: (who: unknown) => (who === BOT ? bot : person),
    threads: {
      create: async (input: { name: string }) => {
        created.push({ ...input, in: id });
        return { ...newThread(id), name: input.name };
      },
    },
  });
  const parent = textChannel({ type: where.parentType });
  const record = async (r: string | { content: string }) => void replies.push(typeof r === "string" ? r : r.content);
  await handleInteraction({
    commandName: "fork", guildId, channelId: threadId, inGuild: () => true, inCachedGuild: () => true,
    user: { id: OPERATOR, tag: "someone", username: "someone" },
    member: { id: OPERATOR, displayName: "someone" }, guild: { id: guildId, members: { me: BOT } },
    channel: {
      id: threadId, name: "Original", type: where.type ?? ChannelType.PublicThread, parent, parentId: channelId, guildId,
      isThread: () => where.isThread ?? true,
    },
    options: { getString: (name: string) => options[name] ?? null, getChannel: () => (where.to ? textChannel(where.to) : null) },
    isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
    isChatInputCommand: () => true,
    reply: record, editReply: record, deferReply: async () => {},
  } as never);
  return replies.join("\n");
}

beforeAll(() => initDb());
afterAll(() => rmSync(home, { recursive: true, force: true }));
beforeEach(() => {
  const base = `fork-${++n}`;
  guildId = `${base}-guild`;
  channelId = `${base}-channel`;
  threadId = `${base}-thread`;
  forkId = `${base}-copy`;
  sessionId = randomUUID();
  created = [];
  posted = [];
  working = undefined;
});

describe("/fork", () => {
  it("starts the new thread from a copy and leaves the original alone", async () => {
    haveConversation();
    const before = readFileSync(transcript(sessionId, threadId), "utf8");
    const count = children.length;
    expect(await fork({ prompt: "try it the other way" })).toContain(`<#${forkId}>`);
    await until(() => children[count]?.heard.length);

    const child = children[count]!;
    expect(child.options.resume).toBeTruthy();
    expect(child.options.resume).not.toBe(sessionId);
    expect(child.options.cwd).toBe(sdkSessionDir(forkId, channelId));
    expect(child.heard[0]).toContain("try it the other way");
    // Where the CLI will look for it, with what was said.
    expect(readFileSync(transcript(child.options.resume, forkId), "utf8")).toContain("marzipan");
    expect(child.options.systemPrompt.append).toContain(sdkSessionDir(threadId, channelId));

    expect(readFileSync(transcript(sessionId, threadId), "utf8")).toBe(before);
    expect(getChannelConfig(threadId)?.settings.sdkSessionId).toBe(sessionId);
    await sdk.stopSdkSession(forkId);
  });

  it("logs the copy's turns as its own, marked with where they came from", async () => {
    haveConversation();
    await fork({ prompt: "and the metrics?" });
    const turns = () => getDb().prepare(`
      SELECT m.* FROM messages m JOIN sessions s ON s.id = m.session_id
      WHERE s.discord_key = ? AND m.role = 'assistant'
    `).all(`thread:${forkId}`) as Array<Record<string, unknown>>;
    await until(() => turns().length);
    // The turn only used tools, so it has no text, but its usage is kept.
    expect(turns()).toEqual([expect.objectContaining({
      content: "",
      provider: "claude",
      model: "claude-opus-5-5",
      input_tokens: 10,
      output_tokens: 20,
      cache_read_tokens: 300,
      cache_creation_tokens: 40,
      // From zero: the original's cost is not the copy's.
      cost_usd: 0.25,
      duration_ms: 1200,
      forked_from: threadId,
    })]);
    await sdk.stopSdkSession(forkId);
  });

  // Seen in Discord: with an optional one, `/fork try this` arrives as `/fork`.
  it("asks Discord for the first message, which keeps what somebody types after the command", () => {
    const command = slashCommands.find(({ name }) => name === "fork") as { options: { name: string; required?: boolean }[] };
    expect(command.options.map(({ name, required }) => [name, required])).toEqual([["prompt", true], ["to", false]]);
  });

  it.each(["-", " . ", undefined])("waits for the first message when there is none: %j", async (prompt) => {
    haveConversation();
    const count = children.length;
    expect(await fork(prompt ? { prompt } : {})).toContain("It waits for your first message.");
    expect(children.length).toBe(count);
    expect(created[0]!.name).toBe("Fork of Original");

    sdk.submitToSdkSession(
      { id: forkId, parentId: channelId, guildId, send: async () => ({ id: "m", edit: async () => {} }) },
      { text: "hello", userId: OPERATOR, userName: "someone" },
    );
    await until(() => children[count]?.heard.length);
    expect(children[count]!.options.resume).toBe(getChannelConfig(forkId)?.settings.sdkSessionId);
    await sdk.stopSdkSession(forkId);
  });

  it("carries the thread's choices and notes over, but not its pending title or cost", async () => {
    haveConversation({ threadModel: "some-model", localModel: false, autoTitle: { name: "a", ask: "b" }, sdkCostUsd: 5 });
    const dir = sdkSessionDir(threadId, channelId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "CLAUDE.md"), "# Original\n\n- we chose plan B\n");
    await fork();

    const settings = getChannelConfig(forkId)!.settings;
    expect(settings.threadModel).toBe("some-model");
    expect(settings.localModel).toBe(false);
    expect(settings.autoTitle).toBeUndefined();
    expect(settings.sdkCostUsd).toBeUndefined();
    const notes = readFileSync(path.join(sdkSessionDir(forkId, channelId), "CLAUDE.md"), "utf8");
    expect(notes).toContain("we chose plan B");
    expect(notes).toContain(`**Session id:** ${forkId}`);
  });

  it("tells the copy not to finish a turn that was still running", async () => {
    haveConversation();
    let finish = () => {};
    working = new Promise((r) => { finish = r; });
    sdk.submitToSdkSession(
      { id: threadId, parentId: channelId, guildId, send: async () => ({ id: "m", edit: async () => {} }) },
      { text: "long job", userId: OPERATOR, userName: "someone" },
    );
    await until(() => sdk.isSdkSessionBusy(threadId));
    const count = children.length;
    expect(await fork({ prompt: "meanwhile" })).toContain("still working");
    await until(() => children.length > count);
    expect(children.at(-1)!.options.systemPrompt.append).toContain("in the middle of a turn");
    expect(sdk.isSdkSessionBusy(threadId)).toBe(true);
    finish();
    await sdk.stopSdkSession(threadId);
    await sdk.stopSdkSession(forkId);
  });

  it("is an ordinary fresh thread after a /clear", async () => {
    haveConversation();
    await fork();
    await sdk.resetSdkSessionScope(channelId);
    const settings = getChannelConfig(forkId)!.settings;
    expect(settings.sdkSessionId).toBeUndefined();
    expect(settings.forkedFrom).toBeUndefined();
  });

  it("keeps a private thread's fork private, prompt included", async () => {
    haveConversation();
    await fork({}, { type: ChannelType.PrivateThread });
    expect(created[0]!.type).toBe(ChannelType.PrivateThread);
    expect(created[0]!.startMessage).toBeUndefined();
  });

  it("opens no thread when there is nothing to copy", async () => {
    expect(await fork()).toContain("no conversation");
    // A stored id whose transcript the CLI has already pruned.
    setChannelConfig(threadId, { settings: { sdkSessionId: sessionId } });
    expect(await fork()).toContain("Couldn't fork");
    expect(created).toEqual([]);
    expect(existsSync(sdkSessionDir(forkId, channelId))).toBe(false);
  });

  it("only works inside a thread", async () => {
    haveConversation();
    expect(await fork({}, { isThread: false })).toContain("inside a thread");
    expect(created).toEqual([]);
  });
});

describe("/fork to:<channel>", () => {
  let other: string;
  beforeEach(() => {
    other = `${channelId}-other`;
  });
  const settingsOf = (id: string) => getChannelConfig(id)!.settings;

  it("opens the copy in that channel, and it still finds the original's conversation, notes and files", async () => {
    haveConversation();
    const [before, count] = [readFileSync(transcript(sessionId, threadId), "utf8"), children.length];
    const old = sdkSessionDir(threadId, channelId);
    mkdirSync(old, { recursive: true });
    writeFileSync(path.join(old, "CLAUDE.md"), "- we chose plan B\n");

    const reply = await fork({ prompt: "go on here" }, { to: { id: other } });
    expect(reply).toContain(`<#${forkId}>`);
    expect(reply).toContain(`<#${other}>`);
    expect(created).toEqual([expect.objectContaining({ in: other })]);
    await until(() => children[count]?.heard.length);

    const { cwd, resume, systemPrompt } = children[count]!.options;
    expect(cwd).toBe(sdkSessionDir(forkId, other));
    expect(readFileSync(path.join(claudeProjectDir(cwd), `${resume}.jsonl`), "utf8")).toContain("marzipan");
    expect(systemPrompt.append).toContain("another channel");
    expect(systemPrompt.append).toContain(old);
    expect(readFileSync(path.join(cwd, "CLAUDE.md"), "utf8")).toContain("we chose plan B");
    expect(getChannelConfig(forkId)?.parentId).toBe(other);
    expect(readFileSync(transcript(sessionId, threadId), "utf8")).toBe(before);
    await sdk.stopSdkSession(forkId);
  });

  it("follows the instructions and effort of that channel", async () => {
    haveConversation();
    setChannelConfig(channelId, { systemPrompt: "Speak French.", settings: { effort: "low" } });
    setChannelConfig(other, { systemPrompt: "Speak Dutch.", settings: { effort: "high" } });
    const count = children.length;
    await fork({ prompt: "hello" }, { to: { id: other } });
    await until(() => children[count]?.heard.length);
    const { systemPrompt, effort } = children[count]!.options;
    expect(systemPrompt.append).toContain("Speak Dutch.");
    expect(systemPrompt.append).not.toContain("Speak French.");
    expect(effort).toBe("high");
    await sdk.stopSdkSession(forkId);
  });

  it.each([
    ["a conversation from before its server was kept", {}],
    ["one that is on no server", { provider: "claude", server: false }],
  ])("does not hand %s to the channel's model server", async (_name, settings) => {
    haveConversation(settings);
    setChannelConfig(other, { settings: { localModel: true } });
    expect(plannedAgent(`${other}-new`, other).server).toBe("local");
    await fork({}, { to: { id: other } });
    expect(plannedAgent(forkId, other).server).toBeUndefined();
  });

  it("does not take a conversation off its channel's model server", async () => {
    haveConversation();
    setChannelConfig(channelId, { settings: { localModel: true } });
    await fork({}, { to: { id: other } });
    expect(plannedAgent(forkId, other).server).toBe("local");
  });

  it("is cleared with its new channel and not with the old one", async () => {
    haveConversation();
    await fork({}, { to: { id: other } });
    await sdk.resetSdkSessionScope(channelId);
    expect(settingsOf(forkId).sdkSessionId).toBeTruthy();
    await sdk.resetSdkSessionScope(other);
    expect(settingsOf(forkId).sdkSessionId).toBeUndefined();
  });

  it("keeps a private thread's copy private", async () => {
    haveConversation();
    await fork({}, { type: ChannelType.PrivateThread, to: { id: other } });
    expect(created).toEqual([expect.objectContaining({ in: other, type: ChannelType.PrivateThread })]);
  });

  it("takes a forum post to a text channel", async () => {
    haveConversation();
    expect(await fork({}, { parentType: ChannelType.GuildForum })).toContain("inside a thread");
    expect(await fork({}, { parentType: ChannelType.GuildForum, to: { id: other } })).toContain("Forked into");
  });

  it("is the usual fork when it names the channel the thread is in", async () => {
    haveConversation();
    const count = children.length;
    await fork({ prompt: "hello" }, { to: { id: channelId } });
    await until(() => children[count]?.heard.length);
    expect(children[count]!.options.systemPrompt.append).not.toContain("another channel");
    await sdk.stopSdkSession(forkId);
  });

  it.each<[string, Partial<TextChannelLike>, ChannelType, RegExp]>([
    ["of another Discord server", { guildId: "elsewhere" }, ChannelType.PublicThread, /this Discord server/],
    ["that is no text channel", { type: ChannelType.GuildVoice }, ChannelType.PublicThread, /text channel/],
    ["the person cannot see", { person: without("ViewChannel") }, ChannelType.PublicThread, /You cannot/],
    ["the person cannot write in", { person: without("SendMessagesInThreads") }, ChannelType.PublicThread, /You cannot/],
    ["the bot may not open threads in", { bot: without("CreatePublicThreads") }, ChannelType.PublicThread, /Create Public Threads/],
    ["the bot may not open private threads in", { bot: without("CreatePrivateThreads") }, ChannelType.PrivateThread, /Create Private Threads/],
  ])("refuses a channel %s", async (_name, to, type, reason) => {
    haveConversation();
    expect(await fork({}, { type, to: { id: other, ...to } })).toMatch(reason);
    expect(created).toEqual([]);
  });

  it("refuses a channel where the bot is switched off, and one for guests", async () => {
    haveConversation();
    setChannelConfig(other, { enabled: false });
    expect(await fork({}, { to: { id: other } })).toContain("switched off");
    guests.push(`${other}-guests`);
    expect(await fork({}, { to: { id: `${other}-guests` } })).toContain("guests");
    expect(created).toEqual([]);
  });
});
