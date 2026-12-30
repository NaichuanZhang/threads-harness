// The whole bot as a person sees it. The bot, discord.js and the Claude CLI are
// real. discord-digital-twin is the Discord they talk to, over HTTP and a
// WebSocket, and the Messages API is a stand-in.
//
// The twin has no DMs, forums or polls, and refuses nothing that Discord would for
// its length, its rate or a missing permission. Those need fake-discord.ts or the
// live test.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChannelType } from "discord.js";
import { DigitalDiscord } from "discord-digital-twin";
import { vi } from "vitest";
import { dropOwnEnvironment, messagesApi, type Answer, type MessagesRequest } from "./messages-api.js";

dropOwnEnvironment(); // the CLI inherits it

export const OPERATOR = "100000000000000001";
/** Somebody else in the server, who may not use the bot. */
export const GUEST = "100000000000000002";
const BOT = "100000000000000009";
/** Where the bot is talked to. */
export const CHANNEL = "100000000000000030";
/** A second channel, where nobody talks to the bot. */
export const OTHER_CHANNEL = "100000000000000031";

/** The CLI takes seconds to start, more on a busy machine. */
export const SOON = { timeout: 60_000, interval: 50 };

/** Connect a bot. Every module loads again, so nothing but the data folder survives the one before. */
async function connect(restUrl: string): Promise<{ stop: () => Promise<void> }> {
  vi.resetModules();
  // The parts of src/index.ts that a conversation needs.
  (await import("../../src/db/index.js")).initDb();
  const { stopAllSdkSessions } = await import("../../src/sdk/index.js");
  const { goingDown } = await import("../../src/restart.js");
  const { createClient, startBot, stopBot } = await import("../../src/bot/client.js");
  const client = createClient({ restUrl });
  await startBot(client);
  const { WakeService } = await import("../../src/interface/wake-service.js");
  const { AppRoutes } = await import("../../src/interface/routes.js");
  const wakes = new WakeService(client);
  (await import("../../src/bot/wakes.js")).setWakeService(wakes);
  wakes.start();
  const { startControlServer } = await import("../../src/control/server.js");
  const control = await startControlServer({ apps: new AppRoutes(client, wakes) } as Parameters<typeof startControlServer>[0]);
  return {
    async stop() {
      goingDown();
      wakes.stop();
      control.close();
      await stopAllSdkSessions();
      await stopBot(client);
    },
  };
}

/** A server with the bot and people. `mention` talks to it in one channel. `answer` is what the model says to a request. */
export async function openServer(answer: (request: MessagesRequest) => Answer | Promise<Answer>) {
  const requests: MessagesRequest[] = [];
  const api = messagesApi((body) => {
    const request = JSON.parse(body) as MessagesRequest;
    requests.push(request);
    return answer(request);
  });
  await api.listen();

  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "harness-e2e-")));
  mkdirSync(path.join(home, "data"));
  const discord = new DigitalDiscord({
    dbUrl: `file:${path.join(home, "discord.db")}`,
    botUser: { id: BOT, username: "bot" },
    channels: [
      { id: CHANNEL, name: "general", type: ChannelType.GuildText },
      { id: OTHER_CHANNEL, name: "other", type: ChannelType.GuildText },
    ],
    users: [{ id: OPERATOR, username: "someone" }, { id: GUEST, username: "guest" }],
  });
  await discord.start();

  vi.stubEnv("HOME", home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(home, ".claude")); // homedir() does not follow HOME in a worker thread
  vi.stubEnv("DISCORDCLAW_DATA_DIR", path.join(home, "data"));
  vi.stubEnv("ANTHROPIC_BASE_URL", api.url());
  vi.stubEnv("ANTHROPIC_API_KEY", "fake-key");
  vi.stubEnv("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
  vi.stubEnv("IS_SANDBOX", "1"); // else the CLI refuses to run as root, as in a container
  vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
  vi.stubEnv("DISCORD_BOT_TOKEN", discord.botToken);
  vi.stubEnv("THREAD_AUTO_TITLE", "0");

  let bot = await connect(discord.restUrl);

  return {
    discord,
    /** What the model was sent, oldest first. */
    requests,
    data: path.join(home, "data"),
    /** The bot's config from now on. */
    configure(config: object) {
      const file = path.join(home, "data", "config.json");
      writeFileSync(file, JSON.stringify(config));
      vi.stubEnv("DISCORDCLAW_CONFIG", file);
    },
    /** The operator mentions the bot in the channel. Resolves with the thread that opens. */
    async mention(text: string) {
      await discord.simulateUserMessage({
        channelId: CHANNEL, userId: OPERATOR, content: `<@${BOT}> ${text}`,
        mentions: [{ id: BOT, username: "bot", discriminator: "0", global_name: null, avatar: null }],
      });
      return discord.channel(CHANNEL).waitForThread({ timeout: 10_000 });
    },
    /** What a thread shows, without the numbers that differ from run to run. */
    async shown(threadId: string): Promise<string> {
      const text = await discord.thread(threadId).text({ showInteractions: true, showReplies: true });
      return text.replace(/^-# 📊 .*$/gm, "-# 📊 usage").replace(/\d+\.\d+s$/gm, "Ns");
    },
    async restart() {
      await bot.stop();
      bot = await connect(discord.restUrl);
    },
    async close() {
      await bot.stop();
      await discord.stop();
      await discord.prisma.$disconnect();
      api.close();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true, maxRetries: 5 }); // the CLI may still be writing
    },
  };
}

/** The newest message in a request: what the model has to answer. */
export const newest = ({ messages }: MessagesRequest): string => JSON.stringify(messages.at(-1));
