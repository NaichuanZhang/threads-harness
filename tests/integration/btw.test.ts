// Side questions through the real message path, sessions and database. Discord and
// the Agent SDK's query() and forkSession() are stand-ins. A "boot" loads every
// module again, so nothing but the database survives it.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "../../src/shared/paths.js";
import { BOT, FakeDiscord, GUILD, type FakeChannel, type FakeMessage } from "../helpers/fake-discord.js";

const OPERATOR = "100000000000000001";

/**
 * "think" shows nothing, and "work" uses a tool. Both go on until they are ended. "asleep"
 * does not even read the message, and "late" answers it without saying that it has.
 */
type Does = "answer" | "think" | "work" | "asleep" | "late" | "silent" | "refuse" | "crash";
interface Child {
  options: Record<string, any>;
  /** What it was told, oldest first. */
  heard: string[];
  /** Ends the turn that works. */
  finish: () => void;
}

const { agents } = vi.hoisted(() => ({
  agents: {
    children: [] as any[],
    forks: [] as { from: string; to: string }[],
    /** What the thread's own agent does with a message, and what a copy does. */
    main: "work" as string,
    copy: "answer" as string,
    /** Run by a copy before it answers. */
    beforeAnswer: async (_child: any): Promise<string | void> => {},
    /** Thrown by the copying. */
    forkFails: undefined as Error | undefined,
  },
}));

vi.mock("@anthropic-ai/claude-agent-sdk", async (orig) => ({
  ...((await orig()) as object),
  forkSession: async (from: string) => {
    if (agents.forkFails) throw agents.forkFails;
    const to = `copy-${agents.forks.length + 1}-of-${from}`;
    agents.forks.push({ from, to });
    return { sessionId: to };
  },
  query: ({ prompt, options }: { prompt: AsyncIterable<any>; options: Record<string, any> }) => {
    const child: Child = { options, heard: [], finish: () => {} };
    agents.children.push(child);
    const session = options.resume ?? `conversation-${agents.children.length}`;
    const isCopy = session.startsWith("copy-");
    const base = { session_id: session, parent_tool_use_id: null };
    const say = (content: object[]) => ({ type: "assistant", ...base, message: { role: "assistant", model: "claude-opus-5-5", content } });
    const { signal } = options.abortController;
    let spent = 0;
    const gen = (async function* () {
      for await (const message of prompt) {
        if (signal.aborted) return;
        const said = message.message.content;
        child.heard.push(typeof said === "string" ? said : said.map((part: { text?: string }) => part.text ?? "").join(""));
        const does = (isCopy ? agents.copy : agents.main) as Does;
        if (does === "asleep") return void (await new Promise((resolve) => signal.addEventListener("abort", resolve)));
        yield { type: "system", subtype: "init", ...base, model: "claude-opus-5-5", tools: [], capabilities: ["interrupt_receipt_v1"] };
        if (does !== "late") yield { type: "user", ...base, ...message, isReplay: true };
        if (does === "crash") throw new Error("the agent fell over in /home/bot/secret/place");
        if (does === "work" || does === "think") {
          if (does === "work") yield say([{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }]);
          await new Promise<void>((resolve) => {
            child.finish = resolve;
            signal.addEventListener("abort", () => resolve());
          });
          if (signal.aborted) return;
        }
        const extra = isCopy ? await agents.beforeAnswer(child) : undefined;
        const text = extra ?? (isCopy ? `side answer ${child.heard.length}` : "main answer");
        if (does !== "silent" && does !== "refuse") yield say([{ type: "text", text }]);
        spent += 0.25;
        yield {
          type: "result", subtype: does === "refuse" ? "error_during_execution" : "success", is_error: does === "refuse", ...base,
          ...(does === "refuse" ? { errors: ["overloaded"] } : { result: text }),
          user_message_uuids: [message.uuid], duration_ms: 5, total_cost_usd: spent,
          usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 0 },
        };
      }
    })();
    return Object.assign(gen, { interrupt: async () => (child.finish(), { still_queued: [] }), close: () => {} });
  },
}));

vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

let discord: FakeDiscord;
let channel: FakeChannel;
let thread: FakeChannel;

async function boot() {
  vi.resetModules();
  const db = await import("../../src/db/index.js");
  db.initDb();
  const { readLeftBehind, recoverMessages } = await import("../../src/bot/recovery.js");
  const { startBot } = await import("../../src/bot/client.js");
  const { handleInteraction } = await import("../../src/bot/commands.js");
  const sdk = await import("../../src/sdk/index.js");
  const { setDiscordClient } = await import("../../src/agent/tools.js");
  const waiting = await import("../../src/db/waiting.js");
  const sides = await import("../../src/db/side-sessions.js");
  const { goingDown } = await import("../../src/restart.js");

  const left = readLeftBehind();
  const client = discord.connect() as never;
  setDiscordClient(client);
  await startBot(client);
  await recoverMessages(client, left);
  const command = async (commandName: string, options: Record<string, string> = {}, where: FakeChannel = thread) => {
    const replies: string[] = [];
    let echo: FakeMessage | undefined;
    const reply = async (r: string | { content: string; ephemeral?: boolean }) => {
      const content = typeof r === "string" ? r : r.content;
      replies.push(content);
      if (typeof r !== "string" && !r.ephemeral) echo = (await where.send(content)) as FakeMessage;
    };
    await handleInteraction({
      commandName, guildId: GUILD, channelId: where.id, channel: where, client, inGuild: () => true,
      user: { id: OPERATOR, tag: "someone", username: "someone" },
      options: { getString: (name: string) => options[name] ?? null, getAttachment: () => null },
      isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
      isChatInputCommand: () => true, reply, editReply: reply, deferReply: async () => {}, fetchReply: async () => echo,
    } as never);
    return { said: replies.join("\n"), echo: echo! };
  };
  return {
    db, sdk, sides, command,
    waiting: () => waiting.listWaiting(),
    crash: () => void (discord.client = null),
    async restart() {
      goingDown();
      await sdk.stopAllSdkSessions();
      discord.client = null;
    },
  };
}

type Bot = Awaited<ReturnType<typeof boot>>;
let bots: Bot[] = [];
async function start(): Promise<Bot> {
  const bot = await boot();
  bots.push(bot);
  return bot;
}

const until = async (ready: () => unknown) => {
  for (let i = 0; !ready(); i++) {
    if (i > 700) throw new Error(`never happened: ${ready}`);
    await new Promise((r) => setTimeout(r, 3));
  }
};
/** Long enough for anything that should not happen to happen. */
const quiet = () => new Promise((r) => setTimeout(r, 60));
const write = (content: string, replyTo?: string) => thread.write(OPERATOR, content, undefined, replyTo);
const main = () => agents.children[0] as Child;
const copies = () => agents.children.filter((child) => String(child.options.resume).startsWith("copy-")) as Child[];

/** A thread whose agent is in the middle of a turn. */
async function working(): Promise<Bot> {
  const bot = await start();
  write("build the parser");
  await until(() => thread.said.some((line) => line.includes("running on")) && main().heard.length === 1);
  return bot;
}

/** Call one of the bot's own tools, as the agent does. */
async function callTool(child: Child, name: string, args: Record<string, unknown>, server = "discordclaw"): Promise<string> {
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "agent", version: "1" });
  await child.options.mcpServers[server].instance.connect(theirs);
  await client.connect(ours);
  const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
  await client.close(); // so that it can be asked again
  return result.content[0].text;
}

beforeEach(async () => {
  vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
  vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
  vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "test");
  vi.stubEnv("THREAD_AUTO_TITLE", "0");
  vi.stubEnv("DISCORD_BOT_TOKEN", "test");
  Object.assign(agents, { children: [], forks: [], main: "work", copy: "answer", forkFails: undefined, beforeAnswer: async () => {} });
  discord = new FakeDiscord();
  channel = discord.channel(ChannelType.GuildText);
  thread = discord.channel(ChannelType.PublicThread, { parentId: channel.id });
  const { getDb, initDb } = await import("../../src/db/index.js");
  initDb();
  for (const table of ["waiting_messages", "side_sessions", "messages", "sessions", "message_history", "config", "channel_configs"]) getDb().exec(`DELETE FROM ${table}`);
});
afterEach(async () => {
  discord.client = null;
  await Promise.all(bots.map((bot) => bot.sdk.stopAllSdkSessions()));
  bots = [];
  vi.unstubAllEnvs();
});

describe("a message that ends with btw", () => {
  it("is answered as a reply while the work goes on, which never hears of it", async () => {
    const bot = await working();
    const question = write("which parser is it? btw");
    await until(() => thread.repliesTo(question.id).length === 1);

    expect(thread.repliesTo(question.id)).toEqual(["side answer 1"]);
    const [copy] = copies();
    expect(agents.forks).toEqual([{ from: "conversation-1", to: copy.options.resume }]);
    expect(copy.heard[0]).toContain("[someone]: which parser is it?");
    expect(copy.heard[0]).not.toMatch(/btw$/);
    expect(copy.heard[0]).toContain("still working");
    expect(main().heard).toHaveLength(1);
    expect(bot.sdk.isSdkSessionBusy(thread.id)).toBe(true);

    main().finish();
    await until(() => thread.said.includes("main answer"));
    await until(() => bot.waiting().length === 0);
  });

  it("starts its agent exactly as the thread's own was, so that the conversation comes from the cache", async () => {
    await working();
    write("why? btw");
    await until(() => copies().length === 1);
    const { resume: _r, abortController: _a, mcpServers, stderr: _s, ...copy } = copies()[0].options;
    const { resume: _r2, abortController: _a2, mcpServers: before, stderr: _s2, ...own } = main().options;
    expect(copy).toEqual(own);
    expect(Object.keys(mcpServers)).toEqual(Object.keys(before));
  });

  it("shows no tool lines and no footer, and is logged with its cost but not as the thread's own", async () => {
    const bot = await working();
    const { threadEvents } = await import("../../src/shared/thread-events.js");
    const used: object[] = [];
    threadEvents.on("used", ({ channelId, guildId, figures }) => used.push({ channelId, guildId, costUsd: figures.costUsd }));
    const before = thread.said.length;
    write("why? btw");
    await until(() => thread.said.length > before);
    await quiet();
    expect(thread.said.slice(before)).toEqual(["side answer 1"]);
    expect(used).toEqual([{ channelId: thread.id, guildId: GUILD, costUsd: 0.25 }]);
    const logged = bot.db.getRecentMessages({ scope: "all" }).filter((m) => m.sideSession);
    expect(logged.map((m) => [m.role, m.content]).sort()).toEqual([["assistant", "side answer 1"], ["user", "why?"]]);
    expect(bot.db.getDb().prepare("SELECT cost_usd FROM messages WHERE side_session IS NOT NULL AND role = 'assistant'").all()).toEqual([{ cost_usd: 0.25 }]);
    expect(bot.db.getChannelConfig(thread.id)?.settings?.spentUsd).toBe(0.25);
    expect(bot.db.getChannelConfig(thread.id)?.settings?.sdkSessionId).toBe("conversation-1");
  });

  it("starts the conversation when there is none, and opens a thread in a channel", async () => {
    agents.main = "answer";
    await start();
    write("hello there. btw");
    await until(() => thread.said.includes("main answer"));
    expect(main().heard[0]).toMatch(/hello there\.$/);

    const top = channel.write(OPERATOR, `<@${BOT}> plan my week. btw`);
    await until(() => discord.channels.get(top.id)?.said.includes("main answer"));
    expect(agents.children.at(-1)!.heard[0]).toMatch(/plan my week\.$/);
    expect(agents.forks).toEqual([]);
  });

  it("says why when it fails, without the paths of the machine, and leaves the work alone", async () => {
    const bot = await working();
    agents.copy = "crash";
    const crashed = write("why? btw");
    await until(() => thread.repliesTo(crashed.id).length === 1);
    expect(thread.repliesTo(crashed.id)[0]).toMatch(/^-# ✗ btw failed: the agent fell over in place/);

    agents.copy = "refuse";
    const refusedOne = write("and now? btw");
    await until(() => thread.repliesTo(refusedOne.id).length === 1);
    expect(thread.repliesTo(refusedOne.id)[0]).toContain("✗ btw failed: ");

    agents.copy = "silent";
    const silent = write("anything? btw");
    await until(() => thread.repliesTo(silent.id).length === 1);
    expect(thread.repliesTo(silent.id)[0]).toBe("-# btw ended without an answer");

    agents.forkFails = new Error("no such conversation");
    const uncopied = write("still there? btw");
    await until(() => thread.repliesTo(uncopied.id).length === 1);
    expect(thread.repliesTo(uncopied.id)[0]).toBe("-# ✗ btw failed: no such conversation");
    expect(bot.sdk.isSdkSessionBusy(thread.id)).toBe(true);
    await until(() => bot.waiting().length === 1); // the work itself
  });

  it("splits a long answer, and any part of it can be replied to", async () => {
    await working();
    agents.beforeAnswer = async (child) => (child.heard.length === 1 ? "word ".repeat(700) : undefined);
    const question = write("tell me everything. btw");
    await until(() => thread.repliesTo(question.id).length === 2);
    const last = thread.messageList.filter((m) => m.reference?.messageId === question.id).at(-1)!;
    const more = write("shorter", last.id);
    await until(() => thread.repliesTo(more.id).length === 1);
    expect(copies()).toHaveLength(1);
  });
});

describe("a reply to a side question", () => {
  /** Ask one, and return its answer. */
  async function asked(content = "why? btw"): Promise<{ question: FakeMessage; answer: FakeMessage }> {
    const question = write(content);
    await until(() => thread.repliesTo(question.id).length === 1);
    return { question, answer: thread.messageList.find((m) => m.reference?.messageId === question.id)! };
  }

  it("goes on with it, whether it replies to the answer or the question", async () => {
    await working();
    const { question, answer } = await asked();
    const more = write("and in short?", answer.id);
    await until(() => thread.repliesTo(more.id).length === 1);
    expect(thread.repliesTo(more.id)).toEqual(["side answer 2"]);
    const again = write("once more", question.id);
    await until(() => thread.repliesTo(again.id).length === 1);
    expect(copies()).toHaveLength(1);
    // The framing is for the first one only.
    expect(copies()[0].heard[1]).toBe("[someone]: and in short?");
    expect(main().heard).toHaveLength(1);
  });

  it("tells a plugin who is asking, and nobody while two people wait for an answer", async () => {
    const other = "100000000000000008";
    vi.stubEnv("ALLOWED_USER_IDS", other);
    const dir = mkdtempSync(path.join(tmpdir(), "th-btw-plugin-"));
    const tool = { name: "who", description: "Who asks.", command: ["node", "-p", "`${process.env.TH_USER_ID}/${process.env.TH_USER_ROLE}`"] };
    writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: "who", description: "Who asks.", extensions: { "dev.threads-harness": { interface: 1, tools: [tool] } } }));
    const { change } = await import("../../src/plugins/store.js");
    change(`local:${dir}`, { dir, on: true, places: [channel.id] });
    await working();
    agents.copy = "work"; // it does not get to its answer
    const question = thread.write(other, "publish it. btw", undefined);
    await until(() => copies()[0]?.heard.length === 1);
    expect(await callTool(copies()[0], "who", {}, "who")).toBe(`${other}/allowed`);
    write("what is this about?", question.id);
    // It is on its way to the agent, which is still at the first one.
    await vi.waitFor(async () => expect(await callTool(copies()[0], "who", {}, "who")).toBe("/"), { timeout: 5_000 });
    rmSync(path.join(DATA_DIR, "plugins"), { recursive: true });
    rmSync(dir, { recursive: true });
  });

  it("goes on with it after a restart, and also after a crash", async () => {
    const bot = await working();
    const { answer } = await asked();
    await bot.restart();
    await start();
    const more = write("and in short?", answer.id);
    await until(() => thread.repliesTo(more.id).length === 1);
    expect(copies().map((child) => child.options.resume)).toEqual(["copy-1-of-conversation-1", "copy-1-of-conversation-1"]);
    expect(copies()[1].heard).toEqual(["[someone]: and in short?"]);
    expect(agents.forks).toHaveLength(1);
  });

  it("asks a new one with btw, about what was said on the side", async () => {
    await working();
    const { answer } = await asked();
    const other = write("something else? btw", answer.id);
    await until(() => thread.repliesTo(other.id).length === 1);
    expect(agents.forks[1].from).toBe("copy-1-of-conversation-1");
  });

  it("is over once it is answered, also when its agent never said that it had read it", async () => {
    const bot = await working();
    const { answer } = await asked();
    agents.copy = "late";
    const more = write("and in short?", answer.id);
    await until(() => thread.repliesTo(more.id).length === 1);
    await until(() => !bot.waiting().some((row) => row.messageId === more.id));
    expect((await bot.command("interrupt")).said).not.toContain("btw");
  });

  it("does not go to the agent that the thread has left", async () => {
    const bot = await working();
    const { answer } = await asked();
    await bot.sdk.stopSdkSession(thread.id);
    bot.db.setChannelConfig(thread.id, { settings: { ...bot.db.getChannelConfig(thread.id)?.settings, localModel: true } });

    agents.main = "answer";
    for (const text of ["[local] keep this here", "and this. btw"]) {
      const before = agents.children.length;
      write(text, answer.id);
      await until(() => agents.children.length > before && agents.children.at(-1)!.heard.length === 1);
      expect(agents.children.at(-1)!.options.env.ANTHROPIC_BASE_URL).toBe("http://localhost:8080");
      await quiet();
    }
    const cloud = agents.children.filter((child) => child.options.env.ANTHROPIC_BASE_URL !== "http://localhost:8080");
    expect(cloud.flatMap((child) => child.heard).join()).not.toMatch(/keep this here|and this/);
  });

  it("is for the thread when it replies to anything else", async () => {
    agents.main = "answer";
    await start();
    write("hello");
    await until(() => thread.said.includes("main answer"));
    write("go on", thread.messageList.find((m) => m.content === "main answer")!.id);
    await until(() => main().heard.length === 2);
    expect(agents.forks).toEqual([]);
  });
});

describe("questions the agents ask", () => {
  it("keep apart: a plain message answers the thread's, a reply the side question's", async () => {
    await working();
    let answered: Promise<string> | undefined;
    agents.beforeAnswer = async (child) => {
      if (child.heard.length > 1) return undefined;
      answered = callTool(child, "ask_user", { question: "Which file?" });
      return `you said ${JSON.parse(await answered).answer}`;
    };
    const question = write("what does it do? btw");
    await until(() => thread.messageList.some((m) => m.author.bot && m.content.includes(`<@${OPERATOR}>`)));
    const card = thread.messageList.filter((m) => m.author.bot).at(-1)!;

    const plain = write("a note for the work");
    await until(() => main().heard.length >= 1);
    await quiet();
    expect(thread.repliesTo(question.id)).toEqual([]);
    expect(plain.replies).toEqual([]);

    write("parser.ts", card.id);
    await until(() => thread.repliesTo(question.id).length === 1);
    expect(thread.repliesTo(question.id)).toEqual(["you said parser.ts"]);
  });

  it("are not answered by a side question", async () => {
    await working();
    const asked = callTool(main(), "ask_user", { question: "Delete it?" });
    await until(() => thread.messageList.some((m) => m.author.bot && m.content.includes(`<@${OPERATOR}>`)));
    const question = write("what would go? btw");
    await until(() => thread.repliesTo(question.id).length === 1);
    write("no");
    expect(JSON.parse(await asked).answer).toBe("no");
  });
});

describe("stopping", () => {
  it("/stop and /interrupt end it, and a reply can still go on with it", async () => {
    const bot = await working();
    for (const name of ["interrupt", "stop"]) {
      agents.copy = "work";
      const before = copies().length;
      const question = write("take your time. btw");
      await until(() => copies().length === before + 1 && copies().at(-1)!.heard.length === 1);
      expect((await bot.command(name)).said).toContain("Stopped **1** btw(s).");
      expect(copies().at(-1)!.options.abortController.signal.aborted).toBe(true);
      await until(() => !bot.waiting().some((row) => row.messageId === question.id));

      agents.copy = "answer";
      const more = write("quick version?", question.id);
      await until(() => thread.repliesTo(more.id).length === 1);
      expect(copies().at(-1)!.options.resume).toBe(copies().at(-2)!.options.resume);
    }
  });

  it("/stop also finds one from the channel, when nothing else runs", async () => {
    const bot = await working();
    main().finish();
    await until(() => thread.said.includes("main answer"));
    await bot.sdk.stopSdkSession(thread.id);
    agents.copy = "work";
    write("take your time. btw");
    await until(() => copies()[0]?.heard.length === 1);
    expect(copies()[0].heard[0]).not.toContain("still working");
    expect((await bot.command("stop", {}, channel)).said).toBe("🛑 Stopped **1** btw(s).");
    expect((await bot.command("stop", {}, channel)).said).toContain("No active session here to stop");
  });

  it("one that is stopped before it has read its question starts over, and is told again what it is", async () => {
    const bot = await working();
    agents.copy = "asleep";
    const question = write("why? btw");
    await until(() => copies()[0]?.heard.length === 1);
    await bot.command("stop");

    agents.copy = "answer";
    const more = write("quick version?", question.id);
    await until(() => thread.repliesTo(more.id).length === 1);
    expect(agents.forks.map(({ from }) => from)).toEqual(["conversation-1", "conversation-1"]);
    expect(copies()[1].heard[0]).toContain("<side_question>");
  });

  it("/clear while the files of a question arrive leaves nothing to ask about", async () => {
    const bot = await working();
    const { askAside, readMessage } = await import("../../src/bot/btw.js");
    const question = write("why? btw");
    await until(() => thread.repliesTo(question.id).length === 1);
    const read = [readMessage({ channelId: thread.id, reference: null } as never, "why? btw", channel.id), readMessage(thread.messageList.find((m) => m.reference?.messageId === question.id) as never, "and? btw", channel.id)];
    expect(read.map(({ request }) => request?.kind)).toEqual(["ask", "ask"]);
    await bot.command("clear");

    const forks = agents.forks.length;
    const input = { target: thread as never, text: "why?", userId: OPERATOR, userName: "someone", sessionThreadId: thread.id, channelId: thread.id, isDM: false };
    for (const { request } of read) expect(await askAside(input, request as never)).toBe(false);
    expect(thread.said.at(-1)).toContain("no conversation here any more");
    expect(agents.forks).toHaveLength(forks);
  });

  it("/clear forgets them: a reply is for the thread again", async () => {
    const bot = await working();
    const question = write("why? btw");
    await until(() => thread.repliesTo(question.id).length === 1);
    await bot.command("clear");
    expect(bot.sides.sideSessionOf(question.id)).toBeUndefined();
    agents.main = "answer";
    write("and now?", question.id);
    await until(() => thread.said.includes("main answer"));
    expect(copies()).toHaveLength(1);
    expect(agents.children.at(-1)!.options.resume).toBeUndefined();
  });
});

describe("a restart in the middle of one", () => {
  it("answers it afterwards when its agent had done nothing yet", async () => {
    const bot = await working();
    agents.copy = "think";
    const question = write("why? btw");
    await until(() => copies()[0]?.heard.length === 1);
    await bot.restart();

    agents.copy = "answer";
    const next = await start();
    await until(() => thread.repliesTo(question.id).length === 1);
    expect(thread.repliesTo(question.id)).toEqual(["side answer 1"]);
    expect(copies()).toHaveLength(2);
    await until(() => next.waiting().length === 0);
    const logged = next.db.getRecentMessages({ scope: "all", role: "user" }).filter((m) => m.content === "why?");
    expect(logged).toHaveLength(1);
  });

  it("says so under the question when it may have done something", async () => {
    const bot = await working();
    agents.copy = "work";
    const question = write("why? btw");
    await until(() => copies()[0]?.heard.length === 1);
    await quiet();
    bot.crash();
    const next = await start();
    await until(() => thread.repliesTo(question.id).length === 1);
    expect(thread.repliesTo(question.id)[0]).toContain("I restarted before answering this btw");
    // The work was cut off as well, and has a line of its own.
    expect(thread.said.filter((line) => line.includes("I restarted before finishing this"))).toHaveLength(1);
    expect(next.waiting()).toEqual([]);

    agents.copy = "answer";
    const notice = thread.messageList.find((m) => m.reference?.messageId === question.id)!;
    const more = write("go on", notice.id);
    await until(() => thread.repliesTo(more.id).length === 1);
    expect(copies().at(-1)!.options.resume).toBe("copy-1-of-conversation-1");
  });
});

describe("/btw", () => {
  it("posts the question and answers it there", async () => {
    const bot = await working();
    const { said, echo } = await bot.command("btw", { prompt: "which parser is it?" });
    expect(said).toBe("» **someone:** which parser is it?");
    await until(() => thread.repliesTo(echo.id).length === 1);
    expect(copies()[0].heard[0]).toContain("[someone]: which parser is it?");
    await until(() => !bot.waiting().some((row) => row.messageId === echo.id));
  });

  it("needs a conversation", async () => {
    const bot = await start();
    expect((await bot.command("btw", { prompt: "anyone?" })).said).toContain("no conversation here");
    expect(agents.children).toEqual([]);
  });
});

describe("a message that ends with fork", () => {
  it("goes on in a new thread, while the work here goes on", async () => {
    const bot = await working();
    const message = write("try it with sqlite. fork");
    await until(() => message.replies.length === 1);
    const forkId = message.replies[0].match(/<#(\d+)>/)![1];
    await until(() => copies()[0]?.heard.length === 1);
    expect(copies()[0].heard[0]).toBe("[someone]: try it with sqlite.");
    expect(bot.sdk.isSdkSessionBusy(forkId) || discord.channels.get(forkId)!.said.length > 1).toBe(true);
    expect(main().heard).toHaveLength(1);
    expect(bot.sdk.isSdkSessionBusy(thread.id)).toBe(true);
    await until(() => !bot.waiting().some((row) => row.messageId === message.id));
  });

  it("can go on with a side question, which is not only a side question any more", async () => {
    await working();
    const question = write("why? btw");
    await until(() => thread.repliesTo(question.id).length === 1);
    const message = write("then change it. fork", question.id);
    await until(() => copies().length === 2 && copies()[1].heard.length === 1);
    expect(agents.forks[1].from).toBe("copy-1-of-conversation-1");
    expect(copies()[1].heard[0]).toContain("no longer applies");
    expect(message.replies[0]).toContain("Forked into");
  });

  it("says where it works when it cannot", async () => {
    agents.main = "answer";
    await start();
    const dm = discord.dm(OPERATOR);
    dm.write(OPERATOR, "hello");
    await until(() => dm.said.includes("main answer"));
    const message = dm.write(OPERATOR, "try it with sqlite. fork");
    await until(() => message.replies.length === 1);
    expect(message.replies[0]).toContain("inside a thread");
    expect(main().heard).toHaveLength(1);
  });
});
