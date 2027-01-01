// Settings that used to be on the dashboard, run through the real interaction handler.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleInteraction, setCommandsSkillService } from "../../src/bot/commands.js";
import { getChannelConfig, getDb, initDb, setChannelConfig } from "../../src/db/index.js";
import { errorLog, appLog } from "../../src/logging/logger.js";
import { pruneLogs } from "../../src/logging/queries.js";
import { resetAppConfigCache, setKept } from "../../src/shared/config.js";
import { DATA_DIR } from "../../src/shared/paths.js";
import { SkillService } from "../../src/skills/service.js";
import { getSoul, setSoul } from "../../src/soul/soul.js";

const OPERATOR = "100000000000000001";
const SOUL = join(DATA_DIR, "SOUL.md");

interface Reply { content?: string; embeds?: Array<{ data: { title: string; description: string } }>; files?: Array<{ name: string; attachment: Buffer }>; ephemeral?: boolean }

async function run(commandName: string, options: Record<string, unknown> = {}, userId = OPERATOR, place: object = {}): Promise<Reply> {
  let reply: Reply = {};
  const get = (name: string) => options[name] ?? null;
  const no = () => false;
  await handleInteraction({
    commandName, user: { id: userId, tag: "someone" }, channelId: "c1",
    isAutocomplete: no, isButton: no, isStringSelectMenu: no, isModalSubmit: no, isRepliable: () => true, isChatInputCommand: () => true,
    options: { getAttachment: get, getInteger: get, getBoolean: get, getString: get, getSubcommand: () => options.subcommand },
    deferReply: async () => {}, reply: async (r: Reply) => { reply = r; }, editReply: async (r: Reply) => { reply = r; },
    ...place,
  } as never);
  return reply;
}

beforeAll(() => { mkdirSync(DATA_DIR, { recursive: true }); initDb(); });
beforeEach(() => vi.stubEnv("OPERATOR_USER_ID", OPERATOR));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("/soul", () => {
  const upload = (body: string | Uint8Array, size?: number) => {
    vi.stubGlobal("fetch", async () => new Response(body as BodyInit));
    return { file: { url: "https://cdn.example/soul.md", size: size ?? Buffer.byteLength(body as string) } };
  };
  beforeEach(() => setSoul("old self"));

  it("shows the personality and sends it as a file to edit", async () => {
    const reply = await run("soul");
    expect(reply.embeds?.[0].data.description).toBe("old self");
    expect(reply.files?.[0]).toMatchObject({ name: "SOUL.md", attachment: Buffer.from("old self") });
    expect(reply.ephemeral).toBe(true);
  });

  it("replaces it with an uploaded file and returns the old one", async () => {
    const reply = await run("soul", upload("# New self\nBe brief."));
    expect(getSoul()).toBe("# New self\nBe brief.");
    expect(readFileSync(SOUL, "utf8")).toBe("# New self\nBe brief.");
    expect(reply.files?.[0]).toMatchObject({ name: "SOUL.previous.md", attachment: Buffer.from("old self") });
  });

  it.each([
    ["an empty file", () => upload("  \n"), /empty/],
    ["a binary file", () => upload(new Uint8Array([0xff, 0xfe, 0x00]), 3), /plain text/],
    ["a huge file", () => upload("x", 10_000_000), /larger than 64 KB/],
  ])("keeps the old one when given %s", async (_name, options, reason) => {
    expect((await run("soul", options())).content).toMatch(reason);
    expect(getSoul()).toBe("old self");
    expect(readFileSync(SOUL, "utf8")).toBe("old self");
  });

  it("is closed to people who may not use the bot", async () => {
    await run("soul", upload("hijacked"), "100000000000000002");
    expect(getSoul()).toBe("old self");
  });

  it("is closed to allowed users while there is no key, and the log says why", async () => {
    vi.stubEnv("ALLOWED_USER_IDS", "100000000000000002");
    resetAppConfigCache();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect((await run("soul", {}, "100000000000000002")).content).toMatch(/don't have access/);
      expect(log.mock.calls.flat().join("\n")).toContain("Denied interaction from allowed user 100000000000000002: without an API key");
    } finally {
      log.mockRestore();
      vi.stubEnv("ALLOWED_USER_IDS", "");
      resetAppConfigCache();
    }
  });
});

describe("/logs", () => {
  const text = async (options = {}) => (await run("logs", options)).embeds![0].data.description;
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    getDb().exec("DELETE FROM error_log; DELETE FROM application_log");
  });
  afterEach(() => vi.restoreAllMocks());

  it("says so when nothing went wrong", async () => {
    expect(await text()).toBe("Nothing in the last 24 hours.");
    expect(await text({ hours: 1 })).toBe("Nothing in the last 1 hour.");
  });

  it("shows errors with their cause, and other events only when asked", async () => {
    errorLog({ category: "sdk", message: "SDK session error", error: new Error("exited with code 1") });
    appLog({ level: "info", category: "router", message: "routed to coding" });
    expect(await text()).toMatch(/^❌ <t:\d+:R> \*\*sdk\*\* `SDK session error: Error: exited with code 1`$/);
    expect(await text({ all: true })).toContain("routed to coding");
  });

  it("fits in one message however much there is, and backticks cannot break out", async () => {
    for (let i = 0; i < 60; i++) errorLog({ category: "bot", message: `failure ${i} \`\`\` ${"x".repeat(900)}` });
    const shown = await text();
    expect(shown.length).toBeLessThanOrEqual(4096);
    expect(shown).toContain("failure 59");
    expect(shown).toMatch(/_…and \d+ more_$/);
    expect(shown.split("\n").slice(0, -1).every((line) => (line.match(/`/g) ?? []).length === 2)).toBe(true);
  });

  it("forgets old rows on the hourly cleanup", () => {
    const put = (table: string, days: number) =>
      getDb().prepare(`INSERT INTO ${table} (level, category, message, created_at) VALUES ('info', 'bot', 'x', ?)`).run(Date.now() - days * 86_400_000);
    for (const days of [1, 8]) put("application_log", days);
    for (const days of [8, 31]) put("error_log", days);
    expect(pruneLogs()).toEqual({ appPruned: 1, errorPruned: 1 });
  });
});

describe("/config answer-all", () => {
  const inServer = { guildId: "100000000000000003", channelId: "chan-9", channel: { isThread: () => false } };
  const inThread = { ...inServer, channelId: "thread-9", channel: { isThread: () => true, parentId: "chan-9" } };
  const set = (enabled: boolean, place: object) => run("config", { subcommand: "answer-all", enabled }, OPERATOR, place);

  it("turns it on and off, and keeps the channel's other settings", async () => {
    setChannelConfig("chan-9", { settings: { toolProgress: "off" } });
    expect((await set(true, inServer)).content).toContain("every message");
    expect(getChannelConfig("chan-9")?.settings).toEqual({ toolProgress: "off", monitor: true });
    await set(false, inServer);
    expect(getChannelConfig("chan-9")?.settings).toEqual({ toolProgress: "off", monitor: false });
  });

  it("applies to the whole channel when used in one of its threads", async () => {
    await set(true, inThread);
    expect(getChannelConfig("chan-9")?.settings?.monitor).toBe(true);
    expect(getChannelConfig("thread-9")).toBeUndefined();
  });

  it("says so when the whole server is set to mentions only", async () => {
    vi.stubEnv("MENTION_ONLY_GUILD_IDS", inServer.guildId);
    resetAppConfigCache();
    setChannelConfig("chan-9", { settings: {} });
    expect((await set(true, inServer)).content).toContain("only answer mentions");
    expect(getChannelConfig("chan-9")?.settings).toEqual({});
    vi.stubEnv("MENTION_ONLY_GUILD_IDS", "");
    resetAppConfigCache();
  });

  it("has nothing to do in a DM", async () => {
    expect((await set(true, { guildId: null, channelId: "dm-9" })).content).toMatch(/already/);
    expect(getChannelConfig("dm-9")).toBeUndefined();
  });
});

describe("/config show", () => {
  const shown = async (systemPrompt: string) => {
    setChannelConfig("c1", { systemPrompt });
    const embed = (await run("config", { subcommand: "show" })).embeds?.[0].data as unknown as { fields: Array<{ name: string; value: string }> };
    return embed?.fields.find((field) => field.name === "System Prompt")?.value;
  };

  it("shortens a prompt that is longer than an embed field, and says so", async () => {
    const value = await shown("Be kind. ".repeat(600));
    expect(value).toMatch(/^Be kind\. Be kind\./);
    expect(value).toMatch(/shortened.*5,400 characters/);
    expect(value!.length).toBeLessThanOrEqual(1024);
    for (const emoji of ["🙂".repeat(1000), `x${"🙂".repeat(1000)}`]) expect(await shown(emoji)).toMatch(/^x?(🙂)+…/u);
  });

  it("leaves one that fits alone", async () => {
    expect(await shown("x".repeat(1024))).toBe("x".repeat(1024));
  });

  it("says which messages get an answer: every one, unless the channel or the server is set to mentions", async () => {
    const place = { guildId: "100000000000000003", channelId: "thread-7", channel: { isThread: () => true, parentId: "chan-7" } };
    const answers = async () => {
      const embed = (await run("config", { subcommand: "show" }, OPERATOR, place)).embeds?.[0].data as unknown as { fields: Array<{ name: string; value: string }> };
      return embed.fields.find((field) => field.name === "Answers")?.value;
    };
    expect(await answers()).toBe("Every message");
    setChannelConfig("chan-7", { settings: { effort: "low" } });
    expect(await answers()).toBe("Every message");
    setChannelConfig("chan-7", { settings: { monitor: false } });
    expect(await answers()).toBe("Mentions");
    vi.stubEnv("MENTION_ONLY_GUILD_IDS", place.guildId);
    resetAppConfigCache();
    setChannelConfig("chan-7", { settings: {} });
    expect(await answers()).toBe("Mentions (set for the whole server)");
    vi.stubEnv("MENTION_ONLY_GUILD_IDS", "");
    resetAppConfigCache();
  });

  it("names the app that keeps the place apart, or sees to it itself", async () => {
    const place = { guildId: "100000000000000003", channelId: "100000000000000007", channel: { isThread: () => true, parentId: "chan-7" } };
    setKept([{ app: "inbox", places: [], contexts: { red: { places: ["discord:100000000000000007"], threadsApart: true } }, answers: { "discord:100000000000000007": "never", "discord:100000000000000009": "mentions" } }]);
    try {
      const embed = (await run("config", { subcommand: "show" }, OPERATOR, place)).embeds?.[0].data as unknown as { fields: Array<{ name: string; value: string }> };
      const fields = Object.fromEntries(embed.fields.map(({ name, value }) => [name, value]));
      expect(fields).toMatchObject({ Answers: "Nobody (set by the app `inbox`)", "Kept apart": 'Shares memory and threads only within "red.100000000000000007", which the app `inbox` keeps' });
      const set = async (where: object) => (await run("config", { subcommand: "answer-all", enabled: true }, OPERATOR, where)).content;
      expect(await set(place)).toBe("Here I answer nobody, which is set by the app `inbox`.");
      expect(await set({ guildId: null, channelId: "100000000000000009" })).toBe("Here I answer mentions only, which is set by the app `inbox`.");
    } finally {
      setKept([]);
    }
  });

  it("shows the model, effort and cache time of the place next to the channel settings", async () => {
    setChannelConfig("c1", { settings: { effort: "low" } });
    const thread = { channel: { isThread: () => true, parentId: null } };
    const embeds = (await run("config", { subcommand: "show" }, OPERATOR, thread)).embeds as unknown as Array<{ toJSON(): { title: string; fields: Array<{ name: string; value: string }> } }>;
    expect(embeds).toHaveLength(2);
    const fields = Object.fromEntries(embeds[1].toJSON().fields.map((f) => [f.name, f.value]));
    expect(Object.keys(fields)).toEqual(expect.arrayContaining(["Model", "Effort", "Cache time"]));
    expect(fields.Effort).toMatch(/low/);
  });
});

describe("/config clear-prompt", () => {
  const clear = async (place?: object) => (await run("config", { subcommand: "clear-prompt" }, OPERATOR, place)).content;
  const inThread = { guildId: "100000000000000003", channelId: "thread-5", channel: { isThread: () => true, parentId: "chan-5" } };

  it("removes the channel's prompt and nothing else", async () => {
    setChannelConfig("c1", { systemPrompt: "Talk like a pirate", settings: { monitor: true } });
    expect(await clear()).toContain("no system prompt now");
    expect(getChannelConfig("c1")).toMatchObject({ settings: { monitor: true } });
    expect(getChannelConfig("c1")?.systemPrompt || "").toBe("");
  });

  it("says when a thread still follows the prompt of its channel", async () => {
    setChannelConfig("thread-5", { systemPrompt: "Talk like a pirate" });
    expect(await clear(inThread)).toContain("no system prompt now");
    setChannelConfig("chan-5", { systemPrompt: "Be formal" });
    setChannelConfig("thread-5", { systemPrompt: "Talk like a pirate" });
    const reply = await clear(inThread);
    expect(reply).toMatch(/<#chan-5>.*still applies/);
    expect(reply).not.toContain("no system prompt now");
    expect(getChannelConfig("thread-5")?.systemPrompt || "").toBe("");
    expect(getChannelConfig("chan-5")?.systemPrompt).toBe("Be formal");
  });
});

describe("/skills enable and disable", () => {
  it("switches an installed skill off and on, and knows when there is none", async () => {
    const service = new SkillService();
    await service.init();
    setCommandsSkillService(service);
    await service.installFromUpload({ content: "---\nname: demo\ndescription: A demo\n---\nHi" });
    expect((await run("skills", { subcommand: "disable", name: "demo" })).content).toContain("disabled");
    expect(service.getByName("demo")?.enabled).toBe(false);
    expect((await run("skills", { subcommand: "enable", name: "demo" })).content).toContain("enabled");
    expect(service.getByName("demo")?.enabled).toBe(true);
    expect((await run("skills", { subcommand: "enable", name: "nope" })).content).toContain("not found");
    service.stop();
  });
});

describe("/skills remove", () => {
  it("keeps a skill that comes with the bot, and says when one is used again", async () => {
    const service = new SkillService();
    await service.init();
    setCommandsSkillService(service);
    const remove = async () => (await run("skills", { subcommand: "remove", name: "skill-manager" })).content;
    expect(await remove()).toMatch(/cannot be removed.*\/skills disable/);
    await service.installFromUpload({ content: "---\nname: skill-manager\ndescription: My own\n---\nHi" });
    expect(await remove()).toContain("used again");
    expect(service.getByName("skill-manager")?.source.type).toBe("bundled");
    service.stop();
  });
});

describe("/skills add-file", () => {
  const skillMd = (body: string) => `---\nname: keeper\ndescription: A demo\n---\n${body}`;
  const dir = join(DATA_DIR, "skills", "keeper");
  const upload = (body: string) => {
    vi.stubGlobal("fetch", async () => new Response(body));
    return run("skills", { subcommand: "add-file", name: "keeper", file: { url: "https://cdn.example/SKILL.md" } });
  };
  let service: SkillService;
  beforeEach(async () => {
    rmSync(dir, { recursive: true, force: true });
    service = new SkillService();
    await service.init();
    setCommandsSkillService(service);
  });
  afterEach(() => service.stop());

  it("replaces only SKILL.md of a skill that is already there, and leaves it off", async () => {
    await upload(skillMd("Old"));
    const { id } = service.getByName("keeper")!;
    writeFileSync(join(dir, "helper.sh"), "echo hi");
    await service.update(id, { enabled: false });

    const reply = await upload(skillMd("New"));
    expect(reply.content).toMatch(/keeper.*still disabled/s);
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe(skillMd("New"));
    expect(readFileSync(join(dir, "helper.sh"), "utf8")).toBe("echo hi");
    expect(service.getByName("keeper")).toMatchObject({ id, enabled: false, body: "New" });
  });

  it("keeps files that were put in the folder before SKILL.md", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "helper.sh"), "echo hi");
    expect((await upload(skillMd("New"))).content).not.toContain("disabled");
    expect(readFileSync(join(dir, "helper.sh"), "utf8")).toBe("echo hi");
    expect(service.getByName("keeper")).toMatchObject({ enabled: true, body: "New" });
  });

  it("installs again when the skill's folder was moved away by hand", async () => {
    await upload(skillMd("Old"));
    rmSync(dir, { recursive: true });
    expect((await upload(skillMd("New"))).content).toContain("keeper");
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe(skillMd("New"));
    expect(service.getByName("keeper")).toMatchObject({ enabled: true, body: "New" });
  });

  it.each([["empty", " \n", /empty/], ["too large", "x".repeat(300_000), /maximum size/]])("keeps the old skill when the file is %s", async (_name, body, reason) => {
    await upload(skillMd("Old"));
    expect((await upload(body)).content).toMatch(reason);
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe(skillMd("Old"));
    expect(service.getByName("keeper")).toMatchObject({ enabled: true, body: "Old" });
  });
});
