// Reading another thread: what people asked and how each turn ended, without the
// progress in between.
import { afterEach, describe, expect, it } from "vitest";
import { initDb, setChannelConfig } from "../../src/db/index.js";
import { getDiscordClient, setDiscordClient } from "../../src/agent/tools.js";
import { createBridgeMcpServer } from "../../src/sdk/bridge.js";

const BOT = "100000000000000009";
const PERSON = "100000000000000001";
type Said = { by: string; content: string; files?: string[]; system?: boolean; components?: object[]; poll?: object };
const person = (content: string): Said => ({ by: PERSON, content });
const bot = (content: string): Said => ({ by: BOT, content });

const TALK = [
  person("Fix the header"),
  bot("-# 🔵 running on `opus-5-5` · Claude"),
  bot("I'll look at the styles first."),
  bot("-# ✅ 3 files read, 1 search · 4.0s"),
  bot("Found it, changing the colour."),
  bot("-# ⚠️ 1 edit, 2 commands · 9.0s · 1 failed"),
  bot("The header is blue now."),
  bot("I also removed the old class."),
  bot("-# 📊 12k tokens · $0.02"),
  // How Discord notes that the thread got its title: the text is the new name.
  { ...bot("Blue header"), system: true },
  person("Thanks. Now commit it"),
  bot("Committed as `fix: header`."),
  bot("-# ✅ 1 command · 1.0s"),
  bot("-# 📊 2k tokens · $0.01"),
];
const SHORT = ["Fix the header", "The header is blue now.", "I also removed the old class.", "Thanks. Now commit it", "Committed as `fix: header`."];

/** One thread with these messages. `starter` is the message in the channel that it was opened on. */
function discordWith(talk: Said[], starter?: Said) {
  const at = Date.now() - 1000;
  const message = ({ by, content, files = [], system = false, ...parts }: Said, i: number) => ({
    ...parts,
    id: String(i), content, system, createdTimestamp: at + i, author: { id: by, tag: by === BOT ? "bot" : "someone" },
    attachments: Object.assign(files.map((name) => ({ name })), { size: files.length }), embeds: [],
  });
  setDiscordClient({
    user: { id: BOT },
    channels: {
      fetch: async (id: string) => ({
        id, guildId: "server", parentId: "chan", isThread: () => id !== "chan",
        ...(starter ? { fetchStarterMessage: async () => message(starter, -1) } : {}),
        messages: {
          fetch: async ({ limit }: { limit: number }) => new Map(talk.map(message).reverse().slice(0, limit).map((m) => [m.id, m])),
        },
      }),
    },
  });
}

async function read(args: object = {}, channelId = "asking") {
  const server = createBridgeMcpServer({ channelId, guildId: "server", parentId: "chan" });
  const result = await (server.instance as any)._registeredTools.get_channel_history.handler({ channel_id: "other", ...args }, {});
  const answer = JSON.parse(result.content[0].text);
  return { ...answer, said: answer.messages.map((m: { content: string }) => m.content).reverse() };
}

afterEach(() => setDiscordClient(null));

describe("reading another thread", () => {
  it("shows the prompts and the end of each turn, and says that there is more", async () => {
    discordWith(TALK);
    const answer = await read();
    expect(answer.said).toEqual(SHORT);
    expect(answer.note).toMatch(/9 .*full/);
  });

  it("shows everything on request", async () => {
    discordWith(TALK);
    expect((await read({ full: true })).said).toEqual(TALK.map((m) => m.content));
  });

  it("counts the limit in messages that are shown", async () => {
    discordWith(TALK);
    expect((await read({ limit: 2 })).said).toEqual(SHORT.slice(-2));
  });

  it("begins with the message the thread was opened on, also when the bot posted it", async () => {
    initDb();
    for (const by of [PERSON, BOT]) {
      discordWith(TALK.slice(1), { by, content: "Fix the header" });
      expect((await read()).said).toEqual(SHORT);
    }
    setChannelConfig("chan", { clearedAt: Date.now() - 1000 });
    expect((await read()).said).not.toContain("Fix the header");
    setChannelConfig("chan", { clearedAt: 1 });
  });

  it("does not repeat the opening message of a forum post, which is in the thread itself", async () => {
    discordWith(TALK, TALK[0]);
    const { channels } = getDiscordClient();
    const fetch = channels.fetch;
    channels.fetch = async (id: string) => ({ ...(await fetch(id)), fetchStarterMessage: async () => ({ ...(await (await fetch(id)).messages.fetch({ limit: 100 })).get("0") }) });
    expect((await read()).said).toEqual(SHORT);
  });

  it("shows how far a turn has come that is not over", async () => {
    discordWith([person("Go"), bot("Reading."), bot("-# ⚙️ Running the tests… · 2 commands")]);
    expect((await read()).said).toEqual(["Go", "Reading."]);
  });

  it("keeps files the bot sent", async () => {
    discordWith([person("Draw it"), { ...bot(""), files: ["plan.png"] }, bot("-# 📊 1k tokens")]);
    expect((await read()).said).toEqual(["Draw it", "[Attachments: plan.png]"]);
  });

  it("keeps cards and polls, which have no text of their own", async () => {
    const card = { components: [{ type: 17, components: [{ type: 10, content: "## Nightly tests" }] }] };
    const poll = { poll: { question: { text: "Ship it?" }, answers: new Map([[1, { text: "Yes" }]]) } };
    const buttons = { components: [{ type: 1, components: [{ type: 2, label: "Stop" }] }] };
    discordWith([person("Go"), { ...bot(""), ...card }, bot("-# ✅ 1 command · 1.0s"), { ...bot(""), ...poll }, { ...bot(""), ...buttons }, bot("Done."), bot("-# 📊 2k tokens · $0.01")]);
    expect((await read()).said).toEqual(["Go", "## Nightly tests", "[Poll: Ship it?]\n- Yes", "Done."]);
  });

  it("leaves the session's own thread and plain channels as they are", async () => {
    discordWith(TALK, person("The message it was opened on"));
    expect((await read({}, "other")).said).toHaveLength(TALK.length);
    expect((await read({ channel_id: "chan" })).said).toHaveLength(TALK.length);
  });
});
