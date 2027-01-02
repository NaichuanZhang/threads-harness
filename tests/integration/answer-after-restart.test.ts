// What happens to messages the bot has not answered when it restarts or crashes,
// and to those sent while it is down. The real message path, sessions and database
// run; Discord and the Agent SDK's query() are stand-ins. A "boot" loads every
// module again, so nothing but the database survives it.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT, FakeDiscord, refused, type FakeChannel } from "../helpers/fake-discord.js";

const OPERATOR = "100000000000000001";
const STRANGER = "100000000000000002";
const GUEST_THREAD = "100000000000000021";
const MENTION_ONLY_GUILD = "100000000000000022";

const { agent } = vi.hoisted(() => ({
  agent: {
    /** Every message an agent was given, oldest first. */
    asked: [] as string[],
    /** What it does with one: answer it, use a tool and go on working, or show nothing yet. */
    does: "answer" as "answer" | "work" | "think",
    /** Ends the turn that works. */
    finish: (_how: string) => {},
    /** Starts a turn without a message, as when a background subagent is done. */
    speakUp: () => {},
  },
}));

vi.mock("@anthropic-ai/claude-agent-sdk", async (orig) => ({
  ...((await orig()) as object),
  query: ({ prompt, options }: { prompt: AsyncIterable<{ uuid: string; message: { content: unknown } }>; options: Record<string, any> }) => {
    const base = { session_id: options.resume ?? "conversation-1", parent_tool_use_id: null };
    const say = (content: object[]) => ({ type: "assistant", ...base, message: { role: "assistant", model: "claude-opus-5-5", content } });
    const { signal } = options.abortController;
    // Like the CLI, it takes in everything at once, and has its own queue.
    const inbox: { uuid: string; message: { content: unknown } }[] = [];
    let wake = () => {};
    let over = false;
    let byItself = false;
    agent.speakUp = () => {
      byItself = true;
      wake();
    };
    signal.addEventListener("abort", () => wake());
    const told = () => new Promise<string>((resolve) => {
      agent.finish = resolve;
      signal.addEventListener("abort", () => resolve("aborted"));
      if (signal.aborted) resolve("aborted");
    });
    const init = { type: "system", subtype: "init", ...base, model: "claude-opus-5-5", tools: [], capabilities: ["interrupt_receipt_v1"] };
    void (async () => {
      for await (const message of prompt) {
        inbox.push(message);
        wake();
      }
      over = true;
      wake();
    })();
    const gen = (async function* () {
      for (;;) {
        while (inbox.length === 0 && !over && !byItself && !signal.aborted) await new Promise<void>((resolve) => (wake = resolve));
        if (byItself) {
          byItself = false;
          yield init;
          yield say([{ type: "text", text: "the subagent is done" }]);
          await told();
        }
        const message = inbox.shift();
        if (!message || signal.aborted) return;
        const { content } = message.message;
        const taken = [message.uuid];
        const ask = (text: unknown) => agent.asked.push(String(typeof text === "string" ? text : JSON.stringify(text)).replace(/^.*\[someone\]: /s, "").replace(/"\}\]$/, ""));
        ask(content);
        yield init;
        yield { type: "user", ...base, ...message, isReplay: true };
        if (agent.does === "think") continue;
        if (agent.does === "work") {
          yield say([{ type: "tool_use", id: "t1", name: "Bash", input: { command: "git push" } }]);
          if ((await told()) === "take in the next") {
            const next = inbox.shift()!;
            taken.push(next.uuid);
            ask(next.message.content);
            yield { type: "user", ...base, ...next, isReplay: true };
            await told();
          }
          if (signal.aborted) return;
        }
        yield say([{ type: "text", text: "the answer" }]);
        yield { type: "result", subtype: "success", is_error: false, ...base, result: "the answer", user_message_uuids: taken };
      }
    })();
    const interrupt = async () => {
      const receipt = { still_queued: inbox.map(({ uuid }) => uuid) };
      agent.finish("interrupted");
      return receipt;
    };
    return Object.assign(gen, { interrupt, close: () => {} });
  },
}));

// Waiting before Discord is asked again takes no time here.
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

const RESTARTED = "I restarted before finishing this";
let discord: FakeDiscord;

/** Start the bot the way src/index.ts does. */
async function boot() {
  vi.resetModules();
  const db = await import("../../src/db/index.js");
  db.initDb();
  const { readLeftBehind, recoverMessages } = await import("../../src/bot/recovery.js");
  const { startBot } = await import("../../src/bot/client.js");
  const sdk = await import("../../src/sdk/index.js");
  const waiting = await import("../../src/db/waiting.js");
  const { goingDown } = await import("../../src/restart.js");

  const left = readLeftBehind();
  const client = discord.connect() as never;
  await startBot(client);
  const recovered = recoverMessages(client, left);
  return {
    db, sdk, recovered,
    stopHolding: left.release,
    looked: left.looked,
    waiting: () => waiting.listWaiting(),
    /** Pulled out: nothing gets to run any more. */
    crash: () => void (discord.client = null),
    /** What /restart and SIGTERM do. */
    async restart(meanwhile = () => {}) {
      goingDown();
      meanwhile();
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
  await bot.recovered;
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
const thread = () => discord.channel(ChannelType.PublicThread, { parentId: channel.id });
const notices = (where: FakeChannel) => where.said.filter((line) => line.includes(RESTARTED));
let channel: FakeChannel;

beforeEach(async () => {
  vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
  vi.stubEnv("MENTION_ONLY_GUILD_IDS", MENTION_ONLY_GUILD);
  vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
  vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "test");
  vi.stubEnv("THREAD_AUTO_TITLE", "0");
  vi.stubEnv("DISCORD_BOT_TOKEN", "test");
  agent.asked = [];
  agent.does = "answer";
  agent.finish = () => {};
  discord = new FakeDiscord();
  channel = discord.channel(ChannelType.GuildText);
  const { getDb, initDb } = await import("../../src/db/index.js");
  initDb();
  for (const table of ["waiting_messages", "messages", "sessions", "message_history", "config", "channel_configs"]) getDb().exec(`DELETE FROM ${table}`);
});
afterEach(async () => {
  discord.client = null;
  await Promise.all(bots.map((bot) => bot.sdk.stopAllSdkSessions()));
  bots = [];
  vi.unstubAllEnvs();
});

describe("a message no agent has started on", () => {
  it("is answered after a crash, in the thread it had already opened", async () => {
    const bot = await start();
    discord.afterThread = () => new Promise(() => {}); // the crash comes before the bot hears of its thread
    const asked = channel.write(OPERATOR, `<@${BOT}> plan my week`);
    await until(() => discord.channels.has(asked.id));
    bot.crash();
    discord.afterThread = async () => {};
    expect(agent.asked).toEqual([]);

    const next = await start();
    await until(() => discord.channels.get(asked.id)!.said.includes("the answer"));
    expect(agent.asked).toEqual(["plan my week"]);
    await until(() => next.waiting().length === 0);
  });

  it("is answered after a restart when its agent had shown nothing yet, and is logged once", async () => {
    const bot = await start();
    const t = thread();
    agent.does = "think";
    t.write(OPERATOR, "what is due today?");
    await until(() => agent.asked.length === 1);
    await bot.restart();

    agent.does = "answer";
    const next = await start();
    await until(() => t.said.includes("the answer"));
    expect(agent.asked).toEqual(["what is due today?", "what is due today?"]);
    expect(notices(t)).toEqual([]);
    const logged = next.db.getRecentMessages({ scope: "all", role: "user" });
    expect(logged.map((m) => m.content)).toEqual(["what is due today?"]);
  });

  it("is left alone after two tries, because it may be what brings the bot down", async () => {
    const t = thread();
    agent.does = "think";
    await start();
    const message = t.write(OPERATOR, "poison");
    for (let i = 1; i <= 3; i++) {
      await until(() => agent.asked.length === i);
      await bots.at(-1)!.restart();
      await start();
    }
    await until(() => message.replies.length === 1);
    expect(message.replies[0]).toContain("send it again");
    expect(agent.asked.length).toBe(3);
    expect(bots.at(-1)!.waiting()).toEqual([]);
  });

  it("is forgotten when it was deleted meanwhile, and kept when Discord cannot be reached", async () => {
    const [gone, unreachable] = [thread(), thread()];
    agent.does = "think";
    const bot = await start();
    gone.write(OPERATOR, "deleted later");
    unreachable.write(OPERATOR, "still here");
    await until(() => agent.asked.length === 2);
    await bot.restart();
    gone.messageList.length = 0;
    unreachable.problem = refused(503, 0);

    agent.does = "answer";
    const next = await start();
    expect(next.waiting().map((row) => row.channelId)).toEqual([unreachable.id]);
    await next.restart();
    unreachable.problem = undefined;
    await start();
    await until(() => unreachable.said.includes("the answer"));
    expect(agent.asked.slice(2)).toEqual(["still here"]);
  });
});

describe("a message an agent was working on", () => {
  it.each(["restart", "crash"] as const)("is not run again after a %s: the thread is told once", async (how) => {
    const bot = await start();
    const t = thread();
    agent.does = "work";
    t.write(OPERATOR, "push the fix");
    await until(() => t.said.some((line) => line.includes("running on")));
    await quiet();
    await bot[how]();

    agent.does = "answer";
    const next = await start();
    expect(notices(t)).toHaveLength(1);
    expect(notices(t)[0]).toContain('"continue"');
    await quiet();
    expect(agent.asked).toEqual(["push the fix"]);
    expect(next.waiting()).toEqual([]);

    t.write(OPERATOR, "continue");
    await until(() => t.said.includes("the answer"));
    await next.restart();
    await start();
    expect(notices(t)).toHaveLength(1);
  });

  it("is not run again after a crash even when it had shown nothing: its agent can outlive the bot", async () => {
    const bot = await start();
    const t = thread();
    agent.does = "think";
    t.write(OPERATOR, "send the mail");
    await until(() => agent.asked.length === 1);
    bot.crash();
    await start();
    await quiet();
    expect(notices(t)).toHaveLength(1);
    expect(agent.asked).toEqual(["send the mail"]);
  });

  it("from a slash command is reported, never run again", async () => {
    const bot = await start();
    const t = thread();
    agent.does = "think";
    const { dispatchToSdkSession } = await import("../../src/bot/messages.js");
    const opener = (await channel.send("**someone** (auto): do it")) as unknown as { id: string };
    await dispatchToSdkSession({
      target: t as never, replyTarget: t, text: "do it", userId: OPERATOR, userName: "someone", sessionThreadId: t.id,
      channelId: channel.id, isDM: false, channelName: "c", discordMessageId: opener.id, attachmentNames: [],
    });
    await until(() => agent.asked.length === 1);
    await bot.restart();
    await start();
    await quiet();
    expect(notices(t)).toHaveLength(1);
    expect(agent.asked).toEqual(["do it"]);
  });
});

describe("a follow-up sent while the agent works", () => {
  /** A thread whose agent works on "first" and has been handed "second" too. */
  const twoMessages = async () => {
    const bot = await start();
    const t = thread();
    agent.does = "work";
    t.write(OPERATOR, "first");
    await until(() => t.said.some((line) => line.includes("Bash") || line.includes("Running") || line.includes("command")));
    t.write(OPERATOR, "second");
    await until(() => bot.waiting().filter((row) => row.startedIn).length === 2);
    return { bot, t };
  };

  it("is not forgotten when the first message is answered and it gets a turn of its own", async () => {
    const { bot, t } = await twoMessages();
    agent.does = "think";
    agent.finish("done");
    await until(() => agent.asked.length === 2);
    await until(() => bot.waiting().length === 1);
    await quiet();
    expect(bot.waiting()).toHaveLength(1);
    await bot.restart();

    agent.does = "answer";
    const next = await start();
    await until(() => next.waiting().length === 0);
    expect(agent.asked).toEqual(["first", "second", "second"]);
    expect(notices(t)).toEqual([]);
  });

  it("is answered after a restart when the agent had not got to it, and the first one is not run again", async () => {
    const { bot, t } = await twoMessages();
    await bot.restart();
    agent.does = "answer";
    const next = await start();
    await until(() => t.said.includes("the answer"));
    await until(() => next.waiting().length === 0);
    expect(agent.asked).toEqual(["first", "second"]);
    expect(notices(t)).toHaveLength(1);
  });

  it("is not run again once the agent has seen it", async () => {
    const { bot, t } = await twoMessages();
    agent.finish("take in the next");
    await until(() => agent.asked.length === 2);
    await quiet();
    await bot.restart();
    agent.does = "answer";
    const next = await start();
    await quiet();
    expect(agent.asked).toEqual(["first", "second"]);
    expect(notices(t)).toHaveLength(1);
    expect(next.waiting()).toEqual([]);
  });

  it("counts as a turn of its own, so changing a setting does not cut it off", async () => {
    const { bot, t } = await twoMessages();
    agent.finish("done");
    await until(() => agent.asked.length === 2);
    await quiet();
    expect(bot.sdk.isSdkSessionBusy(t.id)).toBe(true);
  });

  it("is answered after a restart when the agent was busy with something of its own", async () => {
    const bot = await start();
    const t = thread();
    t.write(OPERATOR, "first");
    await until(() => t.said.includes("the answer") && bot.waiting().length === 0);
    agent.speakUp();
    await until(() => t.said.includes("the subagent is done"));
    t.write(OPERATOR, "second");
    await until(() => bot.waiting().some((row) => row.startedIn));
    await quiet();
    await bot.restart();

    const next = await start();
    await until(() => agent.asked.length === 2);
    await until(() => next.waiting().length === 0);
    expect(agent.asked).toEqual(["first", "second"]);
    expect(notices(t)).toEqual([]);
  });

  it("stays when /interrupt did not reach it, because it still runs", async () => {
    const { bot } = await twoMessages();
    const [{ result }] = await bot.sdk.interruptSdkSessionsUnder(channel.id);
    expect(result.stillQueued).toHaveLength(1);
    await until(() => agent.asked.length === 2);
    await quiet();
    expect(bot.waiting()).toHaveLength(1);
  });
});

describe("nothing is left waiting", () => {
  it("once it is answered", async () => {
    const bot = await start();
    const t = thread();
    t.write(OPERATOR, "hello");
    await until(() => t.said.includes("the answer"));
    await until(() => bot.waiting().length === 0);
    await bot.restart();
    await start();
    await quiet();
    expect(agent.asked).toEqual(["hello"]);
    expect(notices(t)).toEqual([]);
  });

  it.each([
    ["/stop", (bot: Bot) => bot.sdk.stopSdkSessionsUnder(channel.id)],
    ["/stopall", (bot: Bot) => bot.sdk.stopAllSdkSessions()],
    ["/clear", (bot: Bot) => bot.sdk.resetSdkSessionScope(channel.id)],
    ["/interrupt", (bot: Bot) => bot.sdk.interruptSdkSessionsUnder(channel.id)],
  ])("after %s", async (_name, end) => {
    const bot = await start();
    agent.does = "work";
    thread().write(OPERATOR, "never mind");
    await until(() => agent.asked.length === 1);
    expect(bot.waiting()).toHaveLength(1);
    await end(bot);
    expect(bot.waiting()).toEqual([]);
  });

  it("when the message was not for the bot, or could not be passed on", async () => {
    const bot = await start();
    bot.db.setChannelConfig(channel.id, { settings: { monitor: false } });
    channel.write(OPERATOR, "talking to a friend");
    channel.write(OPERATOR, `<@${BOT}>`);
    channel.write(STRANGER, `<@${BOT}> hello`);
    await quiet();
    expect(bot.waiting()).toEqual([]);
    expect(agent.asked).toEqual([]);
  });

  it("when it was the answer to a question of the agent", async () => {
    const bot = await start();
    const t = thread();
    const { createQuestion, waitForAnswer } = await import("../../src/agent/questions.js");
    const question = createQuestion({ channelId: t.id, question: "Push it?" });
    const answer = waitForAnswer(question, 60);
    discord.beforeReaction = () => new Promise(() => {}); // the restart comes before the ✅
    t.write(OPERATOR, "yes");
    expect(await answer).toMatchObject({ answer: "yes" });
    await bot.restart();
    discord.beforeReaction = async () => {};
    await start();
    await quiet();
    expect(agent.asked).toEqual([]);
    expect(notices(t)).toEqual([]);
  });

  it("for what is not a message: a scheduled job, a browser note", async () => {
    const bot = await start();
    agent.does = "work";
    bot.sdk.submitToSdkSession(thread() as never, { text: "daily report", userId: OPERATOR, userName: "someone" });
    await until(() => agent.asked.length === 1);
    expect(bot.waiting()).toEqual([]);
  });
});

describe("sent while the bot was down", () => {
  const seenOnce = async () => {
    const bot = await start();
    thread().write(OPERATOR, "first");
    await until(() => agent.asked.length === 1 && bot.waiting().length === 0);
    return bot;
  };

  it("is answered at the next start, oldest first and once", async () => {
    const bot = await seenOnce();
    const t = thread();
    const dm = discord.dm(OPERATOR);
    dm.write(OPERATOR, "in private");
    await until(() => dm.said.includes("the answer"));
    await bot.restart();
    dm.write(OPERATOR, "one");
    const top = channel.write(OPERATOR, `<@${BOT}> two`);
    t.write(OPERATOR, "three");

    const next = await start();
    await until(() => agent.asked.length === 5);
    expect(agent.asked.slice(2)).toEqual(["one", "two", "three"]);
    await until(() => discord.channels.get(top.id)?.said.includes("the answer"));
    await until(() => next.waiting().length === 0);
    await next.restart();
    await start();
    await quiet();
    expect(agent.asked).toHaveLength(5);
  });

  it("is not answered again by a bot that was started from an older copy of the data", async () => {
    const bot = await seenOnce();
    const copied = bot.db.getConfig("last_message_seen")!;
    const [t, dm] = [thread(), discord.dm(OPERATOR)];
    t.write(OPERATOR, "in a thread");
    dm.write(OPERATOR, "in private");
    const top = channel.write(OPERATOR, "opens a thread");
    await until(() => agent.asked.length === 4 && bot.waiting().length === 0);
    discord.channels.get(t.id)!.write(OPERATOR, "what is the time").reply("noon"); // as a side question is answered
    await until(() => agent.asked.length === 5 && bot.waiting().length === 0);
    await bot.restart();
    expect(discord.channels.has(top.id)).toBe(true);
    dm.write(OPERATOR, "while it was down");

    bot.db.setConfig("last_message_seen", copied);
    await start();
    await until(() => agent.asked.length === 6);
    await quiet();
    expect(agent.asked.slice(5)).toEqual(["while it was down"]);
  });

  it("is not answered again by such a bot with a quiet profile either, where nothing marks a message", async () => {
    const [data, dm] = [process.env.DISCORDCLAW_DATA_DIR!, discord.dm(STRANGER)];
    writeFileSync(join(data, "helper.md"), "You lend books.");
    writeFileSync(join(data, "quiet.json"), JSON.stringify({ profiles: { helper: { instructions: "helper.md", shell: "none", places: [`discord:${dm.id}`], people: [STRANGER] } } }));
    vi.stubEnv("DISCORDCLAW_CONFIG", join(data, "quiet.json"));
    const bot = await seenOnce();
    const copied = bot.db.getConfig("last_message_seen")!;
    for (const [n, text] of ["do you have it", "and the other one"].entries()) {
      dm.write(STRANGER, text);
      await until(() => dm.said.filter((line) => line === "the answer").length === n + 1);
    }
    await until(() => bot.waiting().length === 0);
    await bot.restart();
    dm.write(STRANGER, "while it was down");

    bot.db.setConfig("last_message_seen", copied);
    await start();
    await until(() => agent.asked.length === 4);
    await quiet();
    expect(agent.asked).toHaveLength(4);
    expect(agent.asked[3]).toContain("while it was down");
  });

  it("is looked for before an app may react to it as the bot, which would make it look answered", async () => {
    const bot = await seenOnce();
    await bot.restart();
    thread().write(OPERATOR, "missed");
    let isLooked = false;
    discord.beforeHistory = async () => {
      await quiet();
      expect(isLooked).toBe(false);
    };
    const next = await boot();
    bots.push(next);
    void next.looked.then(() => (isLooked = true));
    await next.recovered;
    expect(isLooked).toBe(true);
    await until(() => agent.asked.length === 2);
    const index = readFileSync(new URL("../../src/index.ts", import.meta.url), "utf8");
    expect(index).toMatch(/async handle\(request\) \{\s+await leftBehind\.looked;/);
  });

  it("goes through the same checks as any other message", async () => {
    const bot = await seenOnce();
    bot.db.setChannelConfig(channel.id, { settings: { monitor: false } });
    await bot.restart();
    const quietServer = discord.channel(ChannelType.PublicThread, { guildId: MENTION_ONLY_GUILD, parentId: "1" });
    const guests = discord.channel(ChannelType.PublicThread, { id: GUEST_THREAD, parentId: channel.id });
    const config = join(process.env.DISCORDCLAW_DATA_DIR!, "guests.json");
    writeFileSync(config, JSON.stringify({ discord: { guestThreads: [{ threadId: GUEST_THREAD, promptFile: "p.md" }] } }));
    vi.stubEnv("DISCORDCLAW_CONFIG", config);
    thread().write(STRANGER, `<@${BOT}> let me in`);
    channel.write(OPERATOR, "talking to a friend");
    quietServer.write(OPERATOR, "not tagged");
    guests.write(OPERATOR, `<@${BOT}> in the guest thread`);

    const next = await start();
    await quiet();
    expect(agent.asked).toEqual(["first"]);
    expect(next.waiting()).toEqual([]);
  });

  it("is found where a profile lets somebody else write, in a DM too, and counts once for their day", async () => {
    const [data, dm, t] = [process.env.DISCORDCLAW_DATA_DIR!, discord.dm(STRANGER), thread()];
    const helper = { instructions: "helper.md", shell: "none", places: [`discord:${dm.id}`, `discord:${t.id}`], people: [STRANGER], dailyLimit: 5 };
    writeFileSync(join(data, "helper.md"), "You lend books.");
    writeFileSync(join(data, "profiles.json"), JSON.stringify({ profiles: { helper } }));
    vi.stubEnv("DISCORDCLAW_CONFIG", join(data, "profiles.json"));
    const bot = await seenOnce();
    await bot.restart();
    dm.write(STRANGER, "in private");
    dm.hears = "raw"; // how those that come later arrive
    const next = await start();
    await until(() => dm.said.includes("the answer"));

    dm.write(STRANGER, "and again");
    await until(() => dm.said.filter((line) => line === "the answer").length === 2);

    // One that was at work is told in the words for strangers.
    agent.does = "work";
    dm.write(STRANGER, "look it up");
    await until(() => agent.asked.length === 4);
    next.crash();
    agent.does = "answer";
    const third = await start();
    await until(() => dm.said.includes("Sorry, I can't answer right now. Please try again later."));
    expect(notices(dm)).toEqual([]);

    // It was counted before the restart, so it must not be the one too many when it comes back.
    agent.does = "think";
    t.write(STRANGER, "the fourth of five");
    await until(() => agent.asked.length === 5);
    await third.restart();
    await start();
    await until(() => agent.asked.length === 6);
    agent.does = "answer";
    t.write(STRANGER, "the fifth");
    await until(() => agent.asked.length === 7);
    const tooMany = t.write(STRANGER, "one too many");
    await until(() => tooMany.replies.length > 0);
    expect(agent.asked).toHaveLength(7);
  });

  it("counts while the bot is shutting down too", async () => {
    const bot = await seenOnce();
    const t = thread();
    await bot.restart(() => void t.write(OPERATOR, "just in time"));
    expect(agent.asked).toEqual(["first"]);
    await start();
    await until(() => t.said.includes("the answer"));
    expect(agent.asked).toEqual(["first", "just in time"]);
  });

  it("is not answered twice when it also arrives the usual way", async () => {
    const bot = await seenOnce();
    await bot.restart();
    const t = thread();
    const message = t.write(OPERATOR, "on the edge");
    discord.beforeHistory = async () => void discord.client!.emit("messageCreate", message);
    await start();
    await until(() => t.said.includes("the answer"));
    await quiet();
    expect(agent.asked).toEqual(["first", "on the edge"]);
  });

  it("is still answered when one channel cannot be read", async () => {
    const bot = await seenOnce();
    await bot.restart();
    const [closed, open] = [thread(), thread()];
    closed.write(OPERATOR, "in the closed one");
    open.write(OPERATOR, "in the open one");
    closed.problem = refused(403, 50001);
    await start();
    await until(() => open.said.includes("the answer"));
    expect(agent.asked).toEqual(["first", "in the open one"]);
  });

  it("is left when it is more than a day old, and only the newest 20 are answered", async () => {
    const bot = await seenOnce();
    await bot.restart();
    bot.db.setConfig("last_message_seen", discord.nextId(Date.now() - 72 * 60 * 60 * 1000));
    thread().write(OPERATOR, "last week", Date.now() - 48 * 60 * 60 * 1000);
    const busy = thread();
    agent.does = "think"; // twenty replies in one thread would run into the send limit
    for (let i = 1; i <= 130; i++) busy.write(i <= 105 ? STRANGER : OPERATOR, `message ${i}`);
    await start();
    await until(() => agent.asked.length === 21);
    await quiet();
    expect(agent.asked.slice(1)).toEqual(Array.from({ length: 20 }, (_, i) => `message ${i + 111}`));
  });

  it("is not lost when the bot restarts while it is still being looked for", async () => {
    const bot = await seenOnce();
    await bot.restart();
    const [before, live] = [thread(), thread()];
    before.write(OPERATOR, "while down");
    discord.beforeHistory = () => new Promise(() => {});
    const next = await boot();
    bots.push(next);
    await until(() => discord.historyReads.length === 1);
    live.write(OPERATOR, "just now");
    await quiet();
    await next.restart();

    discord.beforeHistory = async () => {};
    await start();
    await until(() => agent.asked.length === 3);
    await quiet();
    expect(agent.asked).toEqual(["first", "while down", "just now"]);
  });

  it("is answered before what is sent in the meantime", async () => {
    const bot = await seenOnce();
    await bot.restart();
    const t = thread();
    t.write(OPERATOR, "do this");
    discord.beforeHistory = async () => {
      discord.beforeHistory = async () => {};
      t.write(OPERATOR, "and that");
    };
    await start();
    await until(() => agent.asked.length === 3);
    expect(agent.asked).toEqual(["first", "do this", "and that"]);
  });

  it("does not hold up new messages for longer than half a minute", async () => {
    const bot = await seenOnce();
    await bot.restart();
    const [before, live] = [thread(), thread()];
    before.write(OPERATOR, "while down");
    discord.beforeHistory = () => new Promise(() => {});
    const next = await boot();
    bots.push(next);
    await until(() => discord.historyReads.length === 1);
    next.stopHolding();
    live.write(OPERATOR, "just now");
    await until(() => live.said.includes("the answer"));
  });

  it("is answered once when it is let in before the search is over", async () => {
    const bot = await seenOnce();
    await bot.restart();
    const [edge, slow] = [thread(), thread()];
    const message = edge.write(OPERATOR, "on the edge");
    slow.write(OPERATOR, "in the slow one");
    let answerNow = () => {};
    discord.beforeHistory = async () => {
      if (discord.historyReads.at(-1) === edge.id) discord.client!.emit("messageCreate", message);
      if (discord.historyReads.at(-1) === slow.id) await new Promise<void>((resolve) => (answerNow = resolve));
    };
    const next = await boot();
    bots.push(next);
    await until(() => discord.historyReads.includes(slow.id));
    next.stopHolding();
    await until(() => edge.said.includes("the answer") && next.waiting().length === 0);
    answerNow();
    await next.recovered;
    await until(() => slow.said.includes("the answer") && next.waiting().length === 0);
    expect(agent.asked).toEqual(["first", "on the edge", "in the slow one"]);
  });

  it("is reported in the log when its server is not available", async () => {
    const bot = await seenOnce();
    await bot.restart();
    discord.servers = [{ id: MENTION_ONLY_GUILD, name: "a server", available: false }];
    const next = await start();
    await until(() => next.db.getDb().prepare("SELECT 1 FROM error_log WHERE metadata LIKE ?").get(`%${MENTION_ONLY_GUILD}%`));
  });

  it("is found when Discord answers at the second try", async () => {
    const bot = await seenOnce();
    await bot.restart();
    const [t, dm] = [thread(), discord.dm(OPERATOR)];
    t.write(OPERATOR, "in a thread");
    dm.write(OPERATOR, "in private");
    for (const place of [t, dm]) place.passingProblems = [refused(503, 0)];
    await start();
    await until(() => agent.asked.length === 3);
    expect(agent.asked.slice(1).sort()).toEqual(["in a thread", "in private"]);
  });

  it("is found in a DM where the bot had only ever posted by itself", async () => {
    const bot = await seenOnce();
    const dm = discord.dm(OPERATOR);
    await dm.send("the daily report");
    await bot.restart();
    dm.write(OPERATOR, "thanks, what about tomorrow?");
    await start();
    await until(() => dm.said.includes("the answer"));
    expect(agent.asked).toEqual(["first", "thanks, what about tomorrow?"]);
  });

  it("is not looked for on the first start, when nobody knows what was seen", async () => {
    thread().write(OPERATOR, "before the bot existed");
    await start();
    await quiet();
    expect(discord.historyReads).toEqual([]);
    expect(agent.asked).toEqual([]);
  });

  it("does not make the bot read channels where nothing was written", async () => {
    const bot = await seenOnce();
    const quietOne = thread();
    await bot.restart();
    const t = thread();
    t.write(OPERATOR, "hello?");
    await start();
    await until(() => t.said.includes("the answer"));
    expect(discord.historyReads).toContain(t.id);
    expect(discord.historyReads).not.toContain(quietOne.id);
  });
});

describe("a DM", () => {
  it.each(["raw and message", "raw"] as const)("is answered once when it arrives as %s", async (how) => {
    await start();
    const dm = discord.dm(OPERATOR);
    dm.hears = how;
    dm.write(OPERATOR, "hello");
    await until(() => dm.said.includes("the answer"));
    await quiet();
    expect(agent.asked).toEqual(["hello"]);
  });

  it("is still answered when the raw way fails", async () => {
    await start();
    const dm = discord.dm(OPERATOR);
    dm.passingProblems = [refused(503, 0)];
    dm.write(OPERATOR, "hello");
    await until(() => dm.said.includes("the answer"));
  });

  it("that the bot was fetching when it went down is answered after the start", async () => {
    const bot = await start();
    const dm = discord.dm(OPERATOR);
    dm.write(OPERATOR, "hello");
    await until(() => bot.waiting().length === 0 && dm.said.includes("the answer"));
    dm.hears = "raw";
    let arrive = () => {};
    discord.beforeChannel = () => new Promise((resolve) => (arrive = resolve));
    dm.write(OPERATOR, "one more");
    await bot.restart(() => arrive());
    await quiet();
    discord.beforeChannel = async () => {};
    expect(agent.asked).toEqual(["hello"]);

    await start();
    await until(() => agent.asked.length === 2);
    expect(agent.asked).toEqual(["hello", "one more"]);
  });
});

it("a message an agent is working on stays marked, also when it is found once more", async () => {
  const { addWaiting, listWaiting, markStarted } = await import("../../src/db/waiting.js");
  const id = discord.nextId();
  addWaiting({ messageId: id, channelId: channel.id });
  markStarted(id, channel.id);
  addWaiting({ messageId: id, channelId: channel.id, tries: 1 });
  expect(listWaiting()).toEqual([{ messageId: id, channelId: channel.id, startedIn: channel.id, tries: 1 }]);
});

// src/index.ts starts a bot when it is imported, so this reads it instead.
describe("the start and the end of the bot", () => {
  const index = readFileSync(new URL("../../src/index.ts", import.meta.url), "utf8");
  const order = (...parts: string[]) => {
    let from = 0;
    for (const part of parts) {
      const at = index.indexOf(part, from);
      expect(at, `${part} in ${parts.join(" < ")}`).toBeGreaterThanOrEqual(from);
      from = at + part.length;
    }
  };

  it("makes sure that it is the only one before it opens the database, and serves others when it can", () => {
    order("await startControlServer()", "initDb();", "sweepOrphanBrowserProcesses()", "await startBot(client)", "control.serve({");
  });

  it("reads what was left before it connects, and answers it after", () => {
    order("initDb();", "readLeftBehind()", "await startBot(client)", "void recoverMessages(client");
  });

  it("stops taking messages before it stops the sessions, on a signal and on /restart", () => {
    order("async function shutdown", "goingDown();", "void stopAllSdkSessions();");
    expect(readFileSync(new URL("../../src/restart.ts", import.meta.url), "utf8")).toMatch(/_restarting = true;\s+_restartFn\(\)/);
  });
});
