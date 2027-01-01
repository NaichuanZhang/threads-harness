// What a voice call can do besides the threads: a message to somebody in a channel, and
// tools of plugins that the operator brings into the call.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ChannelType, Collection } from "discord.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const OPERATOR = "100000000000000001";
const COLLEAGUE = "100000000000000002";
const GUILD = "100000000000000020";
const VOICE = "100000000000000030";

vi.mock("../../src/shared/config.js", async (original) => {
  const real = await original<typeof import("../../src/shared/config.js")>();
  const config = real.parseAppConfig({ discord: { operatorUserId: OPERATOR, allowedUserIds: [COLLEAGUE] } });
  return { ...real, getAppConfig: () => config };
});
const { initDb } = await import("../../src/db/index.js");
const { DATA_DIR } = await import("../../src/shared/paths.js");
const { change, PLUGINS_DIR } = await import("../../src/plugins/store.js");
const { Secretary } = await import("../../src/bot/voice-secretary.js");

beforeAll(() => initDb());

const person = (id: string, displayName: string, username: string, bot = false) => ({ id, displayName, user: { id, username, globalName: null, bot } });
const SAM = person("201", "Sam Field", "sam_f");
const SAMIRA = person("202", "Samira", "samira");
const KIM = person("203", "Kim 🌻", "kim");
const ROBOT = person("204", "Sam Bot", "sambot", true);

/** `closed`: who may not see the channel, or only not write there. */
function world(userId = OPERATOR) {
  const me = { id: "bot" };
  const text = (id: string, name: string, closed: { see?: string[]; write?: string[] } = {}, type = ChannelType.GuildText) => ({
    id, name, type, rawPosition: Number(id), send: vi.fn(async (_message: object) => ({})),
    permissionsFor: (who: { id: string }) => ({
      has: (wanted: string | string[]) => !closed.see?.includes(who.id) && !(closed.write?.includes(who.id) && [wanted].flat().includes("SendMessages")),
    }),
  });
  const channels = [
    text("1", "general", { see: [KIM.id] }), text("2", "news", {}, ChannelType.GuildAnnouncement),
    text("3", "read-only", { write: [userId] }), text("4", "not-for-the-bot", { write: ["bot"] }),
  ];
  const everybody = [SAM, SAMIRA, KIM, ROBOT];
  const guild = {
    id: GUILD, name: "Workshop",
    members: {
      me, cache: new Collection([[KIM.id, KIM]]),
      // As Discord does: by how a name begins.
      search: vi.fn(async ({ query }: { query: string }) => new Collection(everybody.filter((one) => [one.displayName, one.user.username].some((name) => name.toLowerCase().startsWith(query))).map((one) => [one.id, one]))),
    },
    channels: { cache: new Collection(channels.map((one) => [one.id, one])), fetchActiveThreads: async () => ({ threads: new Collection() }) },
  };
  const secretary = new Secretary({ channel: { id: VOICE, guild, type: ChannelType.GuildVoice } as never, member: { id: userId, displayName: "Alexis" } as never });
  const given: { name: string }[][] = [];
  secretary.watch(() => {}, (tools) => given.push(tools));
  const run = (name: string, args: object = {}) => secretary.run(name, args as never) as Promise<Record<string, any>>;
  const names = async () => (await secretary.prepare()).tools.map(({ name }) => name);
  return { secretary, channels, run, names, given, sent: () => channels.flatMap((one) => one.send.mock.calls.map(([message]) => [one.name, message])) };
}

describe("a message to somebody in a channel", () => {
  const hello = { channel: "general", to: "Sam Field", message: "the release is out" };

  it("is sent once, after it was read aloud and they have answered, and mentions only that person", async () => {
    const { secretary, run, sent } = world();
    expect(await run("write_message", hello)).toMatchObject({ not_sent_yet: { channel: "general", to: "Sam Field", message: "the release is out" } });
    // The model goes ahead by itself.
    expect((await run("send_message")).error).toContain("not answered yet");
    expect(sent()).toEqual([]);
    secretary.personSpeaks();
    expect(await run("send_message")).toEqual({ sent: true, channel: "general", to: "Sam Field" });
    expect(sent()).toEqual([["general", {
      content: `<@${SAM.id}> the release is out\n-# 🎙️ Alexis said this in a voice call`, allowedMentions: { users: [SAM.id] },
    }]]);
    secretary.personSpeaks();
    expect((await run("send_message")).error).toContain("no message to send");
    expect(sent()).toHaveLength(1);
  });

  it("needs a new yes when it was changed", async () => {
    const { secretary, run } = world();
    await run("write_message", hello);
    secretary.personSpeaks(); // "no, say tomorrow"
    await run("write_message", { ...hello, message: "the release comes tomorrow" });
    expect((await run("send_message")).error).toContain("not answered yet");
  });

  it("is not sent long after it was read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { secretary, run } = world();
      await run("write_message", hello);
      vi.setSystemTime(Date.now() + 6 * 60_000);
      secretary.personSpeaks();
      expect((await run("send_message")).error).toContain("no message to send");
    } finally {
      vi.useRealTimers();
    }
  });

  it("finds people as they are called, and asks instead of guessing", async () => {
    const { run } = world();
    const to = async (name: string) => await run("write_message", { ...hello, channel: "#News", to: name });
    expect((await to("sam")).several_people).toEqual([{ name: "Sam Field", username: "sam_f" }, { name: "Samira", username: "samira" }]);
    expect((await to("sam_f")).not_sent_yet.to).toBe("Sam Field");
    expect((await to("@Samira")).not_sent_yet.to).toBe("Samira");
    expect((await to("kim")).not_sent_yet.to).toBe("Kim 🌻");
    expect((await to("Robin")).error).toContain("Nobody called Robin");
    expect((await to("sambot")).error).toContain("Nobody");
  });

  it("goes only where both may write, and the other one can read it", async () => {
    const { run, secretary } = world();
    const write = (await secretary.prepare()).tools.find(({ name }) => name === "write_message")!.parameters as any;
    expect(write.properties.channel.enum).toEqual(["general", "news"]);
    for (const channel of ["read-only", "not-for-the-bot", "nowhere"]) expect((await run("write_message", { ...hello, channel })).error).toContain("no channel");
    expect((await run("write_message", { ...hello, to: "kim" })).error).toBe("Kim 🌻 cannot see general");
    expect((await run("write_message", { ...hello, message: "x".repeat(1_501) })).error).toContain("too long");
  });
});

describe("tools of plugins", () => {
  const folder = path.join(DATA_DIR, "calendar-plugin");
  const ID = `local:${folder}`;
  beforeEach(() => {
    rmSync(PLUGINS_DIR, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "day.mjs"), `let input = ""; for await (const part of process.stdin) input += part;
const { day } = JSON.parse(input); if (day === "never") { console.log("No such day."); process.exit(1); }
console.log(\`\${day}: dentist, for \${process.env.TH_USER_ROLE} in \${process.env.TH_PLACE}, token \${process.env.DISCORD_BOT_TOKEN ?? "none"}\`);`);
    const tool = { name: "day", description: "What is on that day.", command: ["node", "day.mjs"], input: { day: { type: "string" } } };
    writeFileSync(path.join(folder, "plugin.json"), JSON.stringify({ name: "calendar", description: "Your calendar.", extensions: { "dev.threads-harness": { interface: 1, tools: [tool] } } }));
    change(ID, { on: true, places: [VOICE], dir: folder });
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const BOT_TOOL = "calendar__day";

  it("come in when the operator asks for them, at once and for the next connection too", async () => {
    vi.stubEnv("DISCORD_BOT_TOKEN", "secret");
    const { run, names, given } = world();
    expect(await names()).not.toContain(BOT_TOOL);
    expect((await run(BOT_TOOL, { day: "Monday" })).error).toContain("no tool");
    expect(await run("change_tools", { action: "list" })).toMatchObject({ added: [], can_be_added: [{ name: "calendar", description: "Your calendar." }] });
    expect(given).toEqual([]);

    expect(await run("change_tools", { action: "add", plugin: "Calendar" })).toMatchObject({ done: true, added: [{ name: "calendar" }] });
    expect(given.at(-1)!.map(({ name }) => name)).toEqual(await names());
    expect(await names()).toContain(BOT_TOOL);
    expect(await run(BOT_TOOL, { day: "Monday" })).toEqual({ answer: `Monday: dentist, for operator in discord:${VOICE}, token none` });
    expect(await run(BOT_TOOL, { day: "never" })).toEqual({ error: "No such day." });
    vi.unstubAllEnvs();
  });

  it("go out again, and with the plugin", async () => {
    const { run, names } = world();
    await run("change_tools", { action: "add", plugin: "calendar" });
    await run("change_tools", { action: "remove", plugin: "calendar" });
    expect(await names()).not.toContain(BOT_TOOL);
    expect((await run("change_tools", { action: "remove", plugin: "calendar" })).error).toContain("not in this call");

    await run("change_tools", { action: "add", plugin: "calendar" });
    change(ID, { on: false });
    expect((await run(BOT_TOOL, { day: "Monday" })).error).toContain("no tool");
  });

  it("are only those of plugins that are on in this voice channel", async () => {
    change(ID, { places: ["1"] });
    const { run } = world();
    expect((await run("change_tools", { action: "add", plugin: "calendar" })).error).toContain("No plugin calendar is on in this voice channel");
  });

  it("are for the operator only", async () => {
    const { run, names } = world(COLLEAGUE);
    expect(await names()).not.toContain("change_tools");
    expect((await run("change_tools", { action: "add", plugin: "calendar" })).error).toContain("Only the operator");
  });
});
