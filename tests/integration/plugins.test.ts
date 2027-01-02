// Plugins: what is read, where they are on, what their programs get, and what the operator can do.
// A conversation with one is in plugin-end-to-end.test.ts.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { add, cardOf, handlePluginClick, handlePlugins, listText, pluginChoices, saveSettings, settingsForm, showText } from "../../src/bot/plugins.js";
import { readResult, runCheck } from "../../src/plugins/check.js";
import { EXTENSION, INTERFACE, readPlugin } from "../../src/plugins/manifest.js";
import { findPlugins, pluginsAt, rememberNames, runsOf } from "../../src/plugins/service.js";
import { change, dataDirOf, EVERYWHERE, PLUGINS_DIR, readKeys, writeKeys } from "../../src/plugins/store.js";
import { pluginServers, pluginSkills } from "../../src/plugins/tools.js";
import { resetAppConfigCache } from "../../src/shared/config.js";
import { DATA_DIR } from "../../src/shared/paths.js";
import { handleSkillTool } from "../../src/skills/tools.js";

const OPERATOR = "100000000000000001", ALLOWED = "100000000000000002";
const CHANNEL = "100000000000000050", THREAD = "100000000000000051", OTHER = "100000000000000052";

let root: string;
let version = 0;
const tool = { name: "look", description: "Looks at it.", command: ["node", "look.mjs"], input: { id: { type: "string" } } };
const own = { interface: INTERFACE, tools: [tool] };

function make(extension: object | undefined = own, more: object = {}, files: Record<string, string> = {}, folder = "watch"): string {
  const dir = path.join(root, folder);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries({ "plugin.json": JSON.stringify({ name: "watch", version: "1.0", description: "Watches things.", ...(extension ? { extensions: { [EXTENSION]: extension } } : {}), ...more }), "look.mjs": "", ...files })) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  return dir;
}
function configure(more: object = {}): void {
  writeFileSync(path.join(DATA_DIR, "config.json"), JSON.stringify({ discord: { operatorUserId: OPERATOR, allowedUserIds: [ALLOWED] }, ...more }) + " ".repeat(++version));
  resetAppConfigCache();
}
const skillFile = (description = "How to look.") => `---\nname: x\ndescription: ${description}\n---\nLook closely.`;
const local = () => findPlugins().filter(({ id }) => id.startsWith("local:"));

beforeEach(() => {
  vi.stubEnv("DISCORDCLAW_CONFIG", path.join(DATA_DIR, "config.json"));
  for (const name of ["OPERATOR_USER_ID", "ALLOWED_USER_IDS"]) vi.stubEnv(name, undefined);
  configure();
  rmSync(PLUGINS_DIR, { recursive: true, force: true });
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "th-plugins-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("plugin.json", () => {
  it("says what the plugin brings", () => {
    const plugin = readPlugin(make(own, {}, { "skills/look/SKILL.md": skillFile() }));
    expect(plugin).toMatchObject({ name: "watch", version: "1.0", tools: [{ name: "look" }], skills: [{ name: "look", description: "How to look." }], settings: {} });
  });

  it("can have skills alone, as any other program of that format takes it", () => {
    expect(readPlugin(make(undefined, {}, { "skills/look/SKILL.md": skillFile() })).skills).toHaveLength(1);
    expect(readPlugin(make(undefined, { extensions: { "com.example.editor": { theme: "dark" } } })).skills).toHaveLength(1);
    expect(readPlugin(make(undefined, {}, { "skills/look/SKILL.md": skillFile(">\n  How to\n  look.") })).skills[0]!.description).toBe("How to look.");
  });

  it("can be a check alone, which needs the interface that has checks", () => {
    const check = { command: ["node", "look.mjs"] };
    expect(readPlugin(make({ interface: 2, check }))).toMatchObject({ tools: [], check: { every: "5m" } });
    expect(() => readPlugin(make({ interface: 1, check }))).toThrow(/a check needs "interface": 2/);
    expect(() => readPlugin(make({ interface: 2, check: { ...check, every: "10s" } }))).toThrow(/check\.every: must be a time such as "5m"/);
    expect(() => readPlugin(make({ interface: 2, check: { command: ["ruby", "x.rb"] } }))).toThrow(/the check runs ruby\. Name it in requires/);
  });

  const setting = (more: object) => ({ ...own, settings: { a: { type: "string", title: "A", ...more } } });
  it.each<[string, () => string, RegExp]>([
    ["there is none", () => { const dir = make(); rmSync(path.join(dir, "plugin.json")); return dir; }, /There is no plugin\.json/],
    ["it is no JSON", () => make(own, {}, { "plugin.json": "{" }), /not valid JSON/],
    ["it brings nothing", () => make({ interface: 1 }), /no tools, no skills, no check, no server and no services/],
    ["it is made for a later bot", () => make({ ...own, interface: INTERFACE + 1 }), /made for a newer Threads Harness/],
    ["it does not say for which", () => make({ tools: [tool] }), /interface/],
    ["a setting is misspelt", () => make({ ...own, tool: [] }), /Unrecognized key/],
    ["the name is the bot's", () => make(own, { name: "discordclaw" }), /reserved/],
    ["the name looks like the project's", () => make(own, { name: "threads-harness-extra" }), /reserved/],
    ["a description is too long for people to read", () => make({ ...own, tools: [{ ...tool, description: "x".repeat(301) }] }), /tools\.0\.description/],
    ["there are too many tools", () => make({ ...own, tools: Array.from({ length: 11 }, (_, n) => ({ ...tool, name: `t${n}` })) }), /tools/],
    ["two tools have one name", () => make({ ...own, tools: [tool, tool] }), /two tools have the name look/],
    ["a program is not named in requires", () => make({ ...own, tools: [{ ...tool, command: ["python3", "x.py"] }] }), /runs python3\. Name it in requires/],
    ["its own program is not there", () => make({ ...own, tools: [{ ...tool, command: ["./run"] }] }), /not in the folder/],
    ["its script is not there", () => make({ ...own, tools: [{ ...tool, command: ["node", "dist/look.js"] }] }), /runs dist\/look\.js, which is not in the folder/],
    ["there is more to run than a card can show", () => make({ ...own, tools: [{ ...tool, command: ["node", "look.mjs", "x".repeat(800)] }] }), /more than 800 characters in all/],
    ["a command has something that nobody can see", () => make({ ...own, tools: [{ ...tool, command: ["node", "look.mjs", "a\u202eb"] }] }), /a character that nobody can see/],
    ["its own program is somewhere else", () => make({ ...own, tools: [{ ...tool, command: ["./../../bin/sh"] }] }), /not in the folder/],
    ["a key has a default", () => make(setting({ sensitive: true, default: "abc" })), /a key cannot have a default/],
    ["a default is of another type", () => make(setting({ default: 3 })), /the default is not a string/],
    ["a default is not among the options", () => make(setting({ options: ["x", "y"], default: "z" })), /not one of the options/],
    ["an option is there twice", () => make(setting({ options: ["x", "x"] })), /an option is there twice/],
    ["a setting has a name that no variable can have", () => make({ ...own, settings: { "api-key": { type: "string", title: "A" } } }), /settings\.api-key: the name must be lowercase letters, digits and _/],
    ["an input has such a name", () => make({ ...own, tools: [{ ...tool, input: { userId: { type: "string" } } }] }), /input\.userId: the name must be lowercase letters, digits and _/],
    ["an input has a long description", () => make({ ...own, tools: [{ ...tool, input: { id: { type: "string", description: "x".repeat(301) } } }] }), /the description of id in look has more than 300/],
    ["its program may not be run", () => make({ ...own, tools: [{ ...tool, command: ["./look.sh"] }] }, {}, { "look.sh": "#!/bin/sh\n" }), /chmod \+x \.\/look\.sh allows it/],
    ["Claude's CLI would drop its tools", () => make(own, { name: "ide" }), /reserved/],
    ["a skill has no description", () => make(own, {}, { "skills/look/SKILL.md": "Look." }), /has no description/],
    ["a link leads out of it", () => { const dir = make(); symlinkSync("/etc/hosts", path.join(dir, "notes")); return dir; }, /link out of the folder/],
  ])("is refused when %s", (_what, dir, error) => expect(() => readPlugin(dir())).toThrow(error));
});

it("the example in docs/plugins.md is one", () => {
  const doc = readFileSync(path.resolve("docs/plugins.md"), "utf8");
  const part = (kind: string) => new RegExp(`\`\`\`${kind}\n([^]*?)\`\`\``).exec(doc)![1]!;
  const dir = mkdtempSync(path.join(tmpdir(), "th-test-doc-"));
  writeFileSync(path.join(dir, "plugin.json"), part("json"));
  writeFileSync(path.join(dir, "weather.mjs"), part("js"));
  expect(readPlugin(dir)).toMatchObject({ name: "weather", tools: [{ name: "forecast", command: ["node", "weather.mjs"] }], settings: { city: { required: true } } });
  rmSync(dir, { recursive: true });
});

it("the check in docs/plugins.md is one, and works here", async () => {
  const doc = readFileSync(path.resolve("docs/plugins.md"), "utf8");
  const manifest = [...doc.matchAll(/```json\n([^]*?)```/g)][1]![1];
  const dir = mkdtempSync(path.join(tmpdir(), "th-test-doc-"));
  writeFileSync(path.join(dir, "plugin.json"), manifest!);
  writeFileSync(path.join(dir, "disk.sh"), /```sh\n([^]*?)```/.exec(doc)![1]!, { mode: 0o755 });
  const plugin = readPlugin(dir);
  const at = (limit: string) => runCheck(plugin, { TH_SETTING_LIMIT: limit });
  expect((await at("0")).items).toEqual([{ id: "home", text: expect.stringMatching(/^\d+ percent used$/) }]);
  expect((await at("101")).items).toEqual([]);
  await expect(runCheck({ ...plugin, check: { every: "5m", command: ["false"] } }, {})).rejects.toThrow(/exit code 1/);
  rmSync(dir, { recursive: true });
});

describe("what a check prints", () => {
  const item = { id: "home", text: "91 percent used" };
  it("is the whole list of what is open", () => {
    expect(readResult(JSON.stringify({ text: "Look.", items: [item] }))).toEqual({ text: "Look.", items: [item], againAfterMs: 4 * 3_600_000, maxTries: 2 });
    expect(readResult('{"items": []}').items).toEqual([]);
    expect(readResult(JSON.stringify({ text: "Look.", items: [item], againAfter: "1d", tries: 1 }))).toMatchObject({ againAfterMs: 86_400_000, maxTries: 1 });
  });

  it.each([
    ["", /printed nothing\. With nothing open it has to print \{"items": \[\]\}/],
    ["All is fine", /printed no JSON: All is fine/],
    [JSON.stringify({ items: [item] }), /text: is missing/],
    [JSON.stringify({ text: "x", items: [item, item] }), /items: two items have the same id/],
    [JSON.stringify({ text: "x", items: [{ ...item, text: "two\nlines" }] }), /items\.0\.text: must be one line/],
    [JSON.stringify({ text: "x", items: Array.from({ length: 101 }, (_, n) => ({ ...item, id: `${n}` })) }), /more than 100\. Print those that have been open longest/],
    [JSON.stringify({ text: "x", items: [], againAfter: "1m" }), /againAfter: must be a time/],
  ])("is refused as %j", (text, why) => expect(() => readResult(text)).toThrow(why));
});

describe("where it is on", () => {
  const at = (channelId: string, parentId?: string) => pluginsAt({ channelId, parentId }).map(({ plugin }) => plugin.name);

  it("is nowhere until somebody says so, and then there and in the threads below", () => {
    const { id } = add(make());
    expect(at(CHANNEL)).toEqual([]);
    change(id, { on: true });
    expect(at(CHANNEL)).toEqual([]);
    change(id, { places: [CHANNEL] });
    expect([at(CHANNEL), at(THREAD, CHANNEL), at(OTHER), at(THREAD, OTHER)]).toEqual([["watch"], ["watch"], [], []]);
    change(id, { places: [EVERYWHERE] });
    expect(at(OTHER)).toEqual(["watch"]);
    change(id, { on: false });
    expect(at(OTHER)).toEqual([]);
  });

  it("is not used while something is missing, and says what", () => {
    const { id } = add(make({ ...own, requires: ["no-such-program"], settings: { token: { type: "string", title: "Token", sensitive: true, required: true } } }));
    change(id, { on: true, places: [EVERYWHERE] });
    expect(at(CHANNEL)).toEqual([]);
    expect(listText(findPlugins())).toContain("this machine does not have no\\-such\\-program");
    make({ ...own, settings: { token: { type: "string", title: "Token", sensitive: true, required: true } } });
    expect(local()[0]!.problem).toBe("it needs a value for Token");
  });

  it("gives way to what the operator has under that name, and to one that is on already", () => {
    const first = add(make()), second = add(make(own, {}, {}, "copy"));
    for (const { id } of [first, second]) change(id, { on: true, places: [EVERYWHERE] });
    expect(at(CHANNEL)).toEqual(["watch"]);
    expect(local()[1]!.problem).toMatch(/the local plugin watch is on in the same place/);
    change(first.id, { places: [CHANNEL] });
    change(second.id, { places: [OTHER] });
    expect([at(CHANNEL), at(OTHER), local()[1]!.problem]).toEqual([["watch"], ["watch"], undefined]);
    change(second.id, { places: [CHANNEL, OTHER] });
    expect(local().map(({ problem, yields }) => [problem, yields])).toEqual([[undefined, undefined], [undefined, [CHANNEL]]]);
    expect(listText(findPlugins())).toContain(`on, but not for <#${CHANNEL}>, where another watch is`);
    // The one that is set closest, whichever comes first in the list.
    const used = (channelId: string, parentId?: string) => pluginsAt({ channelId, parentId }).map(({ id }) => id);
    change(second.id, { places: [THREAD] });
    expect([used(THREAD, CHANNEL), used(CHANNEL)]).toEqual([[second.id], [first.id]]);
    change(first.id, { places: [EVERYWHERE] });
    expect([used(THREAD, CHANNEL), used(OTHER)]).toEqual([[second.id], [first.id]]);
    configure({ mcpServers: { watch: { command: "x" } } });
    expect(at(CHANNEL)).toEqual([]);
    expect(local()[0]!.problem).toMatch(/has something of the name watch already/);
  });

  it("costs nobody the others when one is broken or its folder is gone", () => {
    for (const { id } of [add(make()), add(make(own, { name: "second" }, {}, "second"))]) change(id, { on: true, places: [EVERYWHERE] });
    writeFileSync(path.join(root, "watch/plugin.json"), "{");
    expect(at(CHANNEL)).toEqual(["second"]);
    rmSync(path.join(root, "watch"), { recursive: true });
    expect(at(CHANNEL)).toEqual(["second"]);
    const [folder] = readdirSync(PLUGINS_DIR).filter((name) => name.startsWith("local-second"));
    rmSync(path.join(PLUGINS_DIR, folder!), { recursive: true });
    symlinkSync("/no/such/disk", path.join(PLUGINS_DIR, folder!));
    expect(at(CHANNEL)).toEqual([]);
    expect(listText(findPlugins())).toMatch(/second.+on, but not used: ENOENT/);
    writeFileSync(path.join(PLUGINS_DIR, "state.json"), "{");
    expect(at(CHANNEL)).toEqual([]);
    expect(() => add(path.join(root, "second"))).toThrow(/state\.json in the data folder cannot be read/); // and is not written over
  });
});

describe("its programs", () => {
  const seat = { channelId: THREAD, parentId: CHANNEL } as never;
  const hooks = { getSpeaker: () => ({ id: OPERATOR, role: "operator" }) } as never;
  async function run(input: object): Promise<{ text: string; isError?: boolean }> {
    const server = pluginServers(pluginsAt({ channelId: THREAD, parentId: CHANNEL }), seat, hooks).watch as { create: () => { instance: any } };
    const { handler } = server.create().instance._registeredTools.look;
    const { content, isError } = await handler(input, {});
    return { text: content[0].text, isError };
  }
  const program = "let i='';for await(const p of process.stdin)i+=p;console.log(JSON.stringify({input:JSON.parse(i),cwd:process.cwd(),env:process.env}))";
  const settings = { site: { type: "string", title: "Site", default: "example.com" }, token: { type: "string", title: "Token", sensitive: true }, often: { type: "boolean", title: "Often" } };

  it("run in its folder with its settings, its data and who is asking, and with none of the bot's keys", async () => {
    vi.stubEnv("DISCORD_BOT_TOKEN", "the-bots-token");
    const dir = make({ ...own, settings }, {}, { "look.mjs": program });
    const { id } = add(dir);
    change(id, { on: true, places: [CHANNEL] });
    const [found] = local();
    saveSettings(found!, found!.plugin!, 0, (name) => ({ token: "secret", often: "no" })[name] ?? "");
    const { text } = await run({ id: "7" });
    const { input, cwd, env } = JSON.parse(text);
    expect(input).toEqual({ id: "7" });
    expect(cwd).toBe(dir);
    expect(env).toMatchObject({ TH_SETTING_TOKEN: "secret", TH_SETTING_OFTEN: "false", TH_PLUGIN: "watch", TH_DATA: dataDirOf(id), TH_PLACE: `discord:${THREAD}`, TH_PARENT: `discord:${CHANNEL}`, TH_USER_ID: OPERATOR });
    expect(existsSync(env.TH_DATA)).toBe(true);
    expect(text).not.toContain("the-bots-token");
  });

  it("can be in another language, and the end of a long error is not lost", async () => {
    const dir = make({ ...own, tools: [{ ...tool, command: ["./look.sh"] }] }, {}, { "look.sh": "#!/bin/sh\necho 'Traceback' >&2; for i in $(seq 200); do echo 'a line of no use' >&2; done; echo 'ConnectionError: refused' >&2; exit 1\n" });
    chmodSync(path.join(dir, "look.sh"), 0o755);
    const { id } = add(dir);
    change(id, { on: true, places: [CHANNEL] });
    const { text, isError } = await run({ id: "1" });
    expect(isError).toBe(true);
    expect(text).toMatch(/^Traceback[\s\S]+ConnectionError: refused$/);
    expect(runsOf(dir).failed).toMatchObject({ tool: "look", ok: false });
    expect(showText(local()[0]!).replace(/\\/g, "")).toContain("ConnectionError: refused");
  });

  it("can have a skill that is a link to another file of the plugin", () => {
    const dir = make(own, {}, { "shared/how.md": skillFile() });
    mkdirSync(path.join(dir, "skills/look"), { recursive: true });
    symlinkSync("../../shared/how.md", path.join(dir, "skills/look/SKILL.md"));
    change(add(dir).id, { on: true, places: [CHANNEL] });
    expect(JSON.parse(handleSkillTool("read_skill", { skill_name: "watch:look" }, pluginsAt({ channelId: CHANNEL }).map(({ plugin }) => plugin))).content).toContain("Look closely.");
  });

  it("have skills under the plugin's name, which can be read while it is on", () => {
    const { id } = add(make(own, {}, { "skills/look/SKILL.md": skillFile() }));
    change(id, { on: true, places: [CHANNEL] });
    expect(pluginSkills(pluginsAt({ channelId: CHANNEL }))).toEqual([{ name: "watch:look", description: "How to look.", filePath: path.join(root, "watch/skills/look/SKILL.md") }]);
    const had = (channelId: string) => pluginsAt({ channelId }).map(({ plugin }) => plugin);
    const read = (channelId: string, plugins = had(channelId)) => JSON.parse(handleSkillTool("read_skill", { skill_name: "watch:look" }, plugins));
    expect(read(CHANNEL).content).toContain("Look closely.");
    expect(read(OTHER).error).toContain("not found");
    const before = had(CHANNEL);
    change(id, { on: false });
    expect(read(CHANNEL).error).toContain("not found");
    expect(read(CHANNEL, before).content).toContain("Look closely."); // an agent that began with it still has its tools too
  });
});

describe("/plugins", () => {
  const settings = {
    site: { type: "string", title: "Site", required: true },
    token: { type: "string", title: "Token", sensitive: true, required: true },
    count: { type: "number", title: "Count", default: 3 },
    kind: { type: "string", title: "Kind", options: ["a", "b"] },
    loud: { type: "boolean", title: "Loud" },
    last: { type: "string", title: "Last" },
  };
  const command = (name: string, options: Record<string, string> = {}, by = OPERATOR) => ({ user: { id: by }, options: { getSubcommand: () => name, getString: (option: string) => options[option] }, reply: vi.fn(), deferReply: vi.fn(), editReply: vi.fn() });
  const say = async (...args: Parameters<typeof command>) => { const one = command(...args); await handlePlugins(one as never, () => ""); return (one.reply.mock.calls[0] ?? one.editReply.mock.calls[0])![0] as { content: string; components?: unknown }; };
  const idOf = (card: unknown, what: string) => new RegExp(`plugin:[0-9a-f]+:${what}`).exec(JSON.stringify(card))![0];
  async function press(customId: string, more: object = {}): Promise<{ content: string }> {
    const click = { customId, user: { id: OPERATOR }, channelId: THREAD, channel: { isThread: () => true, parentId: CHANNEL }, isButton: () => true, isModalSubmit: () => false, isAnySelectMenu: () => false, update: vi.fn(), reply: vi.fn(), showModal: vi.fn(), ...more };
    await handlePluginClick(click as never, () => "");
    return (click.update.mock.calls[0] ?? click.reply.mock.calls[0] ?? click.showModal.mock.calls[0])![0];
  }

  it("is for the operator only, the buttons too", async () => {
    expect((await say("list", {}, ALLOWED)).content).toContain("for the operator");
    const card = await say("add", { from: make() });
    expect((await press(idOf(card, "on"), { user: { id: ALLOWED } })).content).toContain("for the operator");
    expect(local()[0]!.entry.on).toBe(false);
  });

  it("goes from a folder to a plugin that works, and back", async () => {
    const card = await say("add", { from: make({ ...own, settings }) });
    expect(card.content).toMatch(/off[\s\S]+Nobody has reviewed it/);
    expect((await press(idOf(card, "on"))).content).toContain("first needs a value for Site, Token");

    const fields = { site: "example.com", token: "abc", count: "4", kind: "b", loud: "yes" } as Record<string, string>;
    const submitted = { isModalSubmit: () => true, isButton: () => false, isFromMessage: () => true, fields: { getField: (name: string) => (["kind", "loud"].includes(name) ? { values: [fields[name]] } : { value: fields[name] }) } };
    const saved = await press(idOf(card, "settings-0"), submitted);
    expect(saved.content).toContain("Saved.");
    expect(saved.content).not.toContain("abc");
    expect(local()[0]!.entry.settings).toEqual({ site: "example.com", count: 4, kind: "b", loud: true }); // the key is not among them
    expect(readKeys(local()[0]!.id)).toEqual({ token: "abc" });

    expect((await press(idOf(card, "on"))).content).toMatch(new RegExp(`Where:\\*\\* <#${CHANNEL}>[^]+It is on\\.`)); // the channel of the thread it was pressed in
    expect((await press(idOf(card, "places"), { isAnySelectMenu: () => true, values: [OTHER] })).content).toContain(`<#${OTHER}>`);
    expect((await press(idOf(card, "everywhere"))).content).toContain("everywhere");
    expect((await say("list")).content).toMatch(/watch.+🟢 on, everywhere/);
    expect((await say("remove", { name: "watch" })).content).toContain("Removed");
    expect(local()).toEqual([]);
    expect(existsSync(path.join(root, "watch"))).toBe(true); // the author's folder stays
  });

  it("does not go where an agent has a profile", async () => {
    configure({ profiles: { helper: { instructions: "helper.md", shell: "none", places: [`discord:${CHANNEL}`] } } });
    const card = await say("add", { from: make() });
    expect((await press(idOf(card, "here"))).content).toContain("has a profile");
    const chosen = { isAnySelectMenu: () => true, values: [THREAD], channels: new Map([[THREAD, { parentId: CHANNEL }]]) };
    expect((await press(idOf(card, "places"), chosen)).content).toContain("has a profile");
    expect(local()[0]!.entry.places).toEqual([]);
  });

  it("asks for five settings at a time, and never sends a key back", () => {
    add(make({ ...own, settings }));
    const [one] = local();
    const plugin = one!.plugin!;
    const first = settingsForm(plugin, "k", 0, { site: "example.com" }, { token: "abc" });
    expect(first.components).toHaveLength(5);
    expect(settingsForm(plugin, "k", 1, {}, {}).components).toHaveLength(1);
    expect(JSON.stringify(first)).not.toContain("abc");
    expect(JSON.stringify(first)).toContain("Empty keeps it");
    expect(JSON.stringify(cardOf(one!))).toContain("Settings 2");
  });

  it("keeps a key when its field is left empty, and removes it with -", () => {
    add(make({ ...own, settings }));
    const save = (values: Record<string, string>) => saveSettings(local()[0]!, local()[0]!.plugin!, 0, (name) => values[name] ?? "");
    save({ site: "a", token: "abc" });
    expect(save({ site: "b" })).toBe("Saved.");
    expect(readKeys(local()[0]!.id)).toEqual({ token: "abc" });
    expect(save({ site: "b", token: "-" })).toContain("still needs Token");
    expect(readKeys(local()[0]!.id)).toEqual({});
    expect(() => save({ site: "c", count: "many" })).toThrow(/Count has to be a number\. Nothing was saved/);
    expect(local()[0]!.entry.settings.site).toBe("b");
  });

  it("takes no saved value that a new version of the plugin rules out", () => {
    const { id } = add(make({ ...own, settings: { kind: { type: "string", title: "Kind", options: ["a", "b"], default: "a" }, constructor: { type: "string", title: "Name", required: true } } }));
    change(id, { on: true, places: [CHANNEL], settings: { kind: "gone" } });
    expect(local()[0]!.problem).toBe("it needs a value for Name");
    change(id, { settings: { kind: "gone", constructor: "x" } });
    expect(showText(local()[0]!)).toContain("Kind: a (usual) · Name: x"); // what programs get
    expect(pluginsAt({ channelId: CHANNEL })[0]!.env).toMatchObject({ TH_SETTING_KIND: "a", TH_SETTING_CONSTRUCTOR: "x" });
  });

  it("can be switched off when it is broken, and says what is wrong", async () => {
    const card = await say("add", { from: make() });
    await press(idOf(card, "on"));
    writeFileSync(path.join(root, "watch/plugin.json"), "{");
    const shown = await say("show", { name: "Watch" });
    expect(shown.content).toMatch(/on, but not used: plugin\.json is not valid JSON/);
    expect((await press(idOf(shown, "off"))).content).toMatch(/off, and cannot be used[^]+It is off\./);
    expect(local()[0]!.entry.on).toBe(false);
    expect((await press(idOf(card, "on"))).content).toContain("cannot be used as it is");
    rmSync(path.join(root, "watch"), { recursive: true });
    expect((await say("remove", { name: "watch" })).content).not.toContain("still there");
    expect((await press(idOf(card, "on"))).content).toContain("not there any more");
  });

  it("tells two of the same name apart, and says when nobody can know which are on", async () => {
    const long = `${"d".repeat(60)}/${"e".repeat(60)}`;
    for (const name of ["one", "two"]) add(make(own, {}, {}, `${long}/${name}`));
    const [one, two] = pluginChoices("WATCH").filter(({ name }) => name.includes("local"));
    expect(one!.name).toMatch(/^watch \(local, off\) ….+\/one$/);
    expect([one!.name.length, two!.name.length].every((length) => length <= 100)).toBe(true);
    expect((await say("remove", { name: "watch" })).content).toContain("There are 2 with this name");
    expect(local()).toHaveLength(2);
    expect((await say("remove", { name: two!.value })).content).toContain("/two`");
    expect(local().map(({ dir }) => path.basename(dir))).toEqual(["one"]);
    writeFileSync(path.join(PLUGINS_DIR, "state.json"), "{");
    expect((await say("list")).content).toMatch(/state\\\.json in the data folder cannot be read|state\.json in the data folder cannot be read/);
    expect(pluginChoices("")).toEqual([]);
  });

  it("still has suggestions for all when one is broken in a folder with a long name", () => {
    const dir = make(own, {}, {}, "f".repeat(120));
    add(dir);
    writeFileSync(path.join(dir, "plugin.json"), "{");
    expect(pluginChoices("").every(({ name, value }) => name.length <= 100 && value.length <= 100)).toBe(true);
    expect(pluginChoices("fff")).toHaveLength(1);
  });

  it("is on where its button was pressed, or says that it is not", async () => {
    const card = await say("add", { from: make() });
    await press(idOf(card, "on"));
    await press(idOf(card, "on").replace(":on", ":off"));
    const elsewhere = { channelId: OTHER, channel: { isThread: () => false } };
    expect((await press(idOf(card, "on"), elsewhere)).content).toContain("on, but not in this channel");
    // Its first channel has a profile by now. That is no reason against this one.
    configure({ profiles: { helper: { instructions: "helper.md", shell: "none", places: [`discord:${CHANNEL}`] } } });
    expect((await press(idOf(card, "here"), elsewhere)).content).toContain("Saved where it works");
    expect(local()[0]!.entry.places).toEqual([CHANNEL, OTHER]);
  });

  it("takes a default that was sent back as it was for no choice", () => {
    add(make({ ...own, settings: { site: { type: "string", title: "Site", default: "v1" }, last: { type: "string", title: "Last" } } }));
    const save = (site: string) => saveSettings(local()[0]!, local()[0]!.plugin!, 0, (name) => ({ site, last: "x" })[name] ?? "");
    save("v1");
    expect(local()[0]!.entry.settings).toEqual({ last: "x" });
    save("mine");
    save("v1"); // now it is one
    expect(local()[0]!.entry.settings).toEqual({ site: "v1", last: "x" });
  });

  it("does not open an empty pop-up from an old card", async () => {
    const card = await say("add", { from: make({ ...own, settings }) });
    make({ ...own, settings: { site: settings.site } });
    expect((await press(idOf(card, "settings-1"))).content).toContain("from another version");
  });

  it("keeps keys where only the bot's user can read them", () => {
    const { id } = add(make({ ...own, settings }));
    saveSettings(local()[0]!, local()[0]!.plugin!, 0, (name) => (name === "token" ? "abc" : ""));
    const [folder] = [path.dirname(dataDirOf(id))];
    expect(statSync(path.join(folder, "keys.json")).mode & 0o777).toBe(0o600);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
  });

  it("shows what a stranger wrote as text, and never more than a message takes", () => {
    add(make({ ...own, tools: Array.from({ length: 10 }, (_, n) => ({ ...tool, name: `${"t".repeat(60)}${n}` })) }, { description: "See [this](https://example.com) @everyone **Checked**" }));
    const text = showText(local()[0]!);
    expect(text).not.toMatch(/\]\(https|@everyone \*\*/);
    expect(text.length).toBeLessThan(2000);
    change(local()[0]!.id, { places: Array.from({ length: 25 }, (_, n) => `1000000000000001${n + 10}`) });
    const card = cardOf(local()[0]!, `\n\nSaved where it works.${"n".repeat(300)}`);
    expect(card.content.length).toBeLessThan(2000);
    expect(card.content).toContain("and 20 more");
    expect(card.content).toMatch(/Saved where it works\.n+$/);
  });

  it("keeps its settings, keys and places when its folder is somewhere else now", async () => {
    const settings = { url: { type: "string", title: "Address" }, key: { type: "string", title: "Key", sensitive: true } };
    const { id } = add(make({ ...own, settings }, {}, {}, "old/watch"));
    change(id, { on: true, places: [CHANNEL], settings: { url: "https://example.com" } });
    writeKeys(id, { key: "fake" });
    writeFileSync(path.join(dataDirOf(id), "seen"), "1");
    mkdirSync(path.join(root, "new"));
    renameSync(path.join(root, "old"), path.join(root, "new", "here"));

    // The old folder is there again for something else, which gets nothing of it.
    const card = await say("add", { from: path.join(root, "new", "here", "watch") });
    expect(card.content).toContain(`takes the place of the one in \`${path.join(root, "old", "watch")}\``);
    expect(local()).toMatchObject([{ id, dir: path.join(root, "new", "here", "watch"), entry: { on: false, places: [CHANNEL], settings: { url: "https://example.com" } } }]);
    expect(readKeys(id)).toEqual({ key: "fake" });
    expect(existsSync(path.join(dataDirOf(id), "seen"))).toBe(true);
    const other = add(make({ ...own, settings }, {}, {}, "old/watch"));
    expect(other).toMatchObject({ id: `${id}#2`, entry: { on: false, places: [] } });
    expect(readKeys(other.id)).toEqual({});
    expect(local()).toHaveLength(2);
  });

  it("does not get the keys of another plugin that was in a folder of the same name", () => {
    const gone = add(make(own, { name: "weather" }, {}, "weather/plugin"));
    writeKeys(gone.id, { key: "fake" });
    rmSync(path.join(root, "weather"), { recursive: true });
    const other = add(make(own, { name: "bank" }, {}, "bank/plugin"));
    expect(other).toMatchObject({ id: `local:${path.join(root, "bank", "plugin")}` });
    expect(other.movedFrom).toBeUndefined();
    expect(readKeys(other.id)).toEqual({});
  });

  it("is known by its name too when it was added before names were kept", () => {
    const { id } = add(make());
    change(id, { name: undefined });
    rememberNames();
    renameSync(path.join(root, "watch"), path.join(root, "elsewhere"));
    expect(add(path.join(root, "elsewhere"))).toMatchObject({ id, movedFrom: path.join(root, "watch") });
  });

  it("is a new one while the other folder is still there, or nobody can say which has moved", () => {
    add(make(own, {}, {}, "a/watch"));
    const second = add(make(own, {}, {}, "b/watch"));
    expect(second.movedFrom).toBeUndefined();
    for (const one of local()) change(one.id, { places: [CHANNEL] });
    for (const folder of ["a", "b"]) rmSync(path.join(root, folder), { recursive: true });
    expect(add(make(own, {}, {}, "c/watch"))).toMatchObject({ id: `local:${path.join(root, "c", "watch")}`, entry: { places: [] } });
  });

  it("takes only a folder that is there, by its full path", async () => {
    expect((await say("add", { from: "plugins/x" })).content).toContain("full path");
    expect((await say("add", { from: path.join(root, "gone") })).content).toContain("There is no folder");
    expect((await say("show", { name: "nobody" })).content).toContain("There is no plugin nobody");
    expect(pluginChoices("").every(({ value }) => value.length <= 100)).toBe(true);
  });
});
