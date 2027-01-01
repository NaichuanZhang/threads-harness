// Plugins from GitHub: what an address leads to, and what the operator is asked before anything of it runs.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handlePluginClick, handlePlugins, listText, pluginChoices, showText } from "../../src/bot/plugins.js";
import { CheckService } from "../../src/plugins/check-service.js";
import { fetchPlugin } from "../../src/plugins/github.js";
import { EXTENSION, INTERFACE } from "../../src/plugins/manifest.js";
import { findPlugins, nameOf, noteRun, pluginsAt, runsOf } from "../../src/plugins/service.js";
import { change, dataDirOf, folderOf, PLUGINS_DIR, readKeys, writeKeys } from "../../src/plugins/store.js";
import { readVersions } from "../../src/plugins/versions.js";
import { resetAppConfigCache } from "../../src/shared/config.js";
import { DATA_DIR } from "../../src/shared/paths.js";
import type { GitHubAddress } from "../../src/skills/github-address.js";
import { useFakeGitHub } from "../helpers/fake-github.js";

const server = vi.hoisted(() => ({ root: "" }));
vi.mock("../../src/skills/github.js", async (original) => {
  const real = await original<typeof import("../../src/skills/github.js")>();
  // GitHub takes capitals for small letters, and not every disk does.
  const small = (address: GitHubAddress) => ({ ...address, owner: address.owner.toLowerCase(), repo: address.repo.toLowerCase() });
  return { ...real, fetchFolder: (address: GitHubAddress, choose: never) => real.fetchFolder(small(address), choose, undefined, `file://${server.root}`) };
});

const OPERATOR = "100000000000000001", CHANNEL = "100000000000000050";
const ID = "github:somebody/tools", URL = "https://github.com/somebody/tools";
const github = useFakeGitHub();

/** What GitHub's API says: the number and the name of each repository. Undefined: it does not answer. */
let repositories: { id: number; full_name: string }[] | undefined;
const asked: { url: string; token: string | null }[] = [];
const api = vi.fn(async (url: string, { headers }: { headers: Record<string, string> }) => {
  asked.push({ url, token: headers.Authorization ?? null });
  if (!repositories) throw new Error("fetch failed");
  const what = url.replace("https://api.github.com/", "");
  const found = repositories.find(({ id, full_name }) => what === `repositories/${id}` || what.toLowerCase() === `repos/${full_name.toLowerCase()}`);
  return found ? Response.json(found) : new Response("", { status: 404 });
});

const manifest = (version: string, own: object = {}, more: object = {}) => JSON.stringify({ name: "weather", version, description: "The weather.", extensions: { [EXTENSION]: { interface: INTERFACE, tools: [{ name: "forecast", description: "Tells it.", command: ["node", "weather.mjs"] }], ...own } }, ...more });
const release = (version: string, own?: object, more: Record<string, string> = {}) => github.put({ "plugin.json": manifest(version, own), "weather.mjs": `console.log("${version}")`, ...more });

const of = (id = ID) => findPlugins().find((one) => one.id === id)!;
const used = () => pluginsAt({ channelId: CHANNEL }).map(({ plugin }) => plugin.version);
type Card = { content: string; components: { components: { custom_id: string; label?: string }[] }[] };
const said = (card: Card) => card.content.replace(/\\/g, "");
const folders = () => readdirSync(path.join(folderOf(ID), "versions"));
const labels = (card: Card) => card.components.flatMap(({ components }) => components.map(({ label }) => label)).filter(Boolean);

async function command(name: string, options: Record<string, string>): Promise<Card> {
  const one = { user: { id: OPERATOR }, options: { getSubcommand: () => name, getString: (option: string) => options[option] }, reply: vi.fn(), deferReply: vi.fn(), editReply: vi.fn() };
  await handlePlugins(one as never, () => "");
  return (one.reply.mock.calls[0] ?? one.editReply.mock.calls.at(-1))![0];
}
const add = (from = URL) => command("add", { from });
const show = () => command("show", { name: "weather" });

async function pressId(customId: string): Promise<Card> {
  const click = { customId, user: { id: OPERATOR }, channelId: CHANNEL, channel: { isThread: () => false }, isButton: () => true, isModalSubmit: () => false, isAnySelectMenu: () => false, update: vi.fn(), reply: vi.fn(), deferUpdate: vi.fn(), editReply: vi.fn() };
  await handlePluginClick(click as never, () => "\n-# note");
  return (click.update.mock.calls[0] ?? click.editReply.mock.calls.at(-1) ?? click.reply.mock.calls[0])![0];
}
const idIn = (card: Card, label: string) => card.components.flatMap(({ components }) => components).find((one) => one.label === label)!.custom_id;
const press = async (label: string, card?: Card) => pressId(idIn(card ?? (await show()), label));

beforeEach(() => {
  server.root = github.root;
  repositories = [{ id: 7, full_name: "Somebody/Tools" }];
  asked.length = 0;
  vi.stubGlobal("fetch", api);
  vi.stubEnv("DISCORDCLAW_CONFIG", path.join(DATA_DIR, "config.json"));
  for (const name of ["OPERATOR_USER_ID", "ALLOWED_USER_IDS", "GH_TOKEN", "GITHUB_TOKEN"]) vi.stubEnv(name, undefined);
  writeFileSync(path.join(DATA_DIR, "config.json"), JSON.stringify({ discord: { operatorUserId: OPERATOR } }));
  resetAppConfigCache();
  rmSync(PLUGINS_DIR, { recursive: true, force: true });
});
afterEach(() => vi.unstubAllGlobals());

describe("a new one", () => {
  it("is off, and says where it is from and what it runs before anything of it does", async () => {
    const commit = release("1.0.0", { check: { command: ["./look.sh", "a b"] } , requires: ["no-such-program"] }, { "look.sh": "#!/bin/sh" });
    github.git("update-index", "--chmod=+x", "look.sh");
    github.git("commit", "-qm", "x", "--no-verify");
    const now = github.git("rev-parse", "HEAD");
    expect(now).not.toBe(commit);
    const card = await add();
    expect(card.content).toContain("**weather** 1.0.0 · ⚪ off");
    expect(card.content).toContain(`From **Somebody/Tools**, commit \`${now.slice(0, 7)}\` of <t:`);
    expect(card.content).toContain(`[Its files](<https://github.com/Somebody/Tools/tree/${now}>)`);
    expect(card.content).toMatch(/Nobody has reviewed it[^]+Read its files before you turn it on/);
    expect(card.content).toContain('**Runs:** the check `./look.sh "a b"` · `forecast` `node weather.mjs`');
    expect(card.content).toContain("this machine does not have no-such-program");
    expect(labels(card)).toEqual(["Turn on", "This channel", "Everywhere", "Nowhere", "Look for an update"]);
    expect(used()).toEqual([]);
    expect(listText(findPlugins())).toContain("**weather** (Somebody/Tools) ⚪ off");
    expect(pluginChoices("wea")).toMatchObject([{ name: "weather (Somebody/Tools, off)" }]);
  });

  it("works once it is turned on, with files that are its own", async () => {
    release("1.0.0");
    const card = await add();
    expect(card.content).toContain("**Where:** nowhere yet. **Turn on** takes this channel and its threads");
    await press("Turn on", card);
    expect(used()).toEqual(["1.0.0"]);
    expect(of().dir.startsWith(folderOf(ID))).toBe(true);
    expect(readFileSync(path.join(of().dir, "weather.mjs"), "utf8")).toContain("1.0.0");
  });

  it("can be in a folder of a repository, on a branch, and by the address of its file", async () => {
    github.put({ "plugins/weather/plugin.json": manifest("2"), "plugins/weather/weather.mjs": "", "README.md": "x" });
    github.git("branch", "next");
    for (const url of [URL, `${URL}/tree/next`, `${URL}/tree/next/plugins/weather`, `${URL}/blob/next/plugins/weather/plugin.json`]) {
      expect((await add(url)).content).toContain("folder `plugins/weather`");
      expect(findPlugins().filter(({ id }) => id.startsWith("github:")).map(({ id }) => id)).toEqual([`${ID}/plugins/weather`]);
    }
    expect(readVersions(`${ID}/plugins/weather`)?.used.ref).toBe("refs/heads/next");
    expect(existsSync(path.join(of(`${ID}/plugins/weather`).dir, "README.md"))).toBe(false);
  });

  it.each([
    ["for Claude Code", { ".claude-plugin/plugin.json": "{}", "skills/x/SKILL.md": "x" }, /plugin for Claude Code[^]+\/skills add-github/],
    ["for another program", { ".other/plugin.json": "{}" }, /no plugin\.json/],
    ["one of several", { "a/plugin.json": "{}", "plugins/b/plugin.json": "{}" }, /several plugins in it: a, plugins\/b/],
    ["for a newer bot", { "plugin.json": manifest("1", { interface: INTERFACE + 1 }), "weather.mjs": "" }, /made for a newer Threads Harness/],
    ["not built", { "plugin.json": manifest("1") }, /runs weather\.mjs, which is not in the folder/],
  ])("is refused when it is %s", async (_what, files, reason) => {
    github.put(files as unknown as Record<string, string>);
    const card = await add();
    expect(said(card)).toMatch(reason);
    expect(findPlugins().filter(({ id }) => id.startsWith("github:"))).toEqual([]);
  });

  it("says when its commit can be from anybody, and never looks for a newer one", async () => {
    release("1.0.0");
    github.git("switch", "-q", "--detach", "main");
    const loose = release("6.6.6");
    github.git("switch", "-q", "main");
    const following = await add();
    await press("Update", await add(`${URL}/tree/${loose}`));
    const card = await show();
    expect(card.content).toContain("can be from anybody");
    expect((await pressId(idIn(following, "Look for an update"))).content).toContain("another version"); // which would forget the warning
    expect(card.content).toContain("It stays at this commit");
    expect(labels(card)).not.toContain("Look for an update");
  });

  it("from a tag stays there, and says how to get another version", async () => {
    release("1.0.0");
    github.git("tag", "v1.0.0");
    release("1.1.0");
    const card = await add(`${URL}/tree/v1.0.0`);
    expect(card.content).toContain("It stays at the tag `v1.0.0`. For another version give `/plugins add` its address.");
    expect(labels(card)).not.toContain("Look for an update");
    const { content } = await add(); // the way from there
    expect(content).toContain("**Update to 1.1.0?**");
    expect(content).toContain("After this: Updates come from the default branch, and only when you take them.");
  });

  it.each([
    ["ten tools", 31, {}],
    ["ten tools, a check and five services", 8, { interface: 3, check: { command: ["node", "weather.mjs", "check"] }, services: Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`keep-${n}`, { command: ["node", "weather.mjs", `stay-${n}`] }])) }],
  ])("shows every command line of %s, whatever else there is no room for", async (_what, chars, own) => {
    const long = { name: "n".repeat(32), description: "*".repeat(300), version: `1.${"_".repeat(37)}` };
    const tools = Array.from({ length: 10 }, (_, n) => ({ name: `tool_${n}_${"x".repeat(10)}`, description: "d", command: ["node", "weather.mjs", `argument-${n}-${"y".repeat(chars)}`] }));
    const settings = Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`s${n}`, { type: "string", title: "_".repeat(44) + n, required: true }]));
    const folder = "f".repeat(100);
    const put = (more: object) => github.put({ [`${folder}/plugin.json`]: manifest("1", { tools, settings, ...own, ...more }, long), [`${folder}/weather.mjs`]: "" });
    const [owner, repo] = ["o".repeat(39), "r".repeat(100)], at = `https://github.com/${owner}/${repo}`;
    mkdirSync(path.join(github.root, owner));
    symlinkSync(github.repo, path.join(github.root, `${owner}/${repo}.git`));
    repositories = [{ id: 7, full_name: `${owner}/${repo}` }];
    put({});
    github.git("switch", "-q", "--detach");
    const loose = put({ requires: ["no-such-program"] });
    github.git("switch", "-q", "main");
    const needed = [...tools.map(({ command }) => command.join(" ")), "Nobody has reviewed it", "can be from anybody", "no-such-program", "o".repeat(39), loose.slice(0, 7)];
    const card = await add(`${at}/tree/${loose}`);
    for (const text of needed) expect(card.content).toContain(text);
    expect(pluginChoices(long.name)[0]!.name).toMatch(/^n{32} \(….{50,}, off\)$/);
    expect(pluginChoices(long.name)[0]!.name.length).toBeLessThanOrEqual(100);
    expect(card.content.length).toBeLessThan(2000);
    await command("remove", { name: long.name });
    await add(at);
    const question = await add(`${at}/tree/${loose}`);
    for (const text of ["**Update?**", loose.slice(0, 7), ...needed.slice(0, -2), chars > 8 ? "until it has a value for" : "1 more warning did not fit here"]) expect(question.content).toContain(text);
    expect(question.content.length).toBeLessThan(2000);
  });
});

describe("a newer version", () => {
  const start = async (own?: object) => {
    const commit = release("1.0.0", own);
    await press("Turn on", await add());
    return commit;
  };

  it("waits until the operator takes it, also after a restart, and the one before stays", async () => {
    const first = await start();
    const old = of().dir;
    noteRun(old, { at: 1, tool: "forecast", ok: false, text: "Broken" });
    const second = release("1.1.0", { tools: [{ name: "alerts", description: "x", command: ["node", "weather.mjs", "alerts"] }] });
    const card = await press("Look for an update");
    expect(card.content).toContain("**Update to 1.1.0?**");
    expect(card.content).toContain(`https://github.com/Somebody/Tools/compare/${first}..${second}`);
    expect(card.content).toContain("**Will run:** `alerts` `node weather.mjs alerts`");
    expect(card.content).toMatch(/New:\*\* tool `alerts`[^]+Gone:\*\* tool `forecast`/);
    expect(labels(card)).toEqual(["Not now", "Update"]); // the harmless one first, and nothing else to decide
    expect(used()).toEqual(["1.0.0"]);
    expect(listText(findPlugins())).toContain("a version waits for your answer");
    expect(labels(await show())).toEqual(["Not now", "Update"]); // it is on the disk

    const after = await press("Update", card);
    expect(after.content).toContain("It is 1.1.0 now");
    expect(after.content).toContain("-# note");
    expect(used()).toEqual(["1.1.0"]);
    expect(of().entry).toMatchObject({ on: true, places: [CHANNEL] });
    expect(runsOf(of().dir)).toEqual({});
    expect(after.content).not.toContain("Broken"); // what an agent with the old version says goes there too
    expect(existsSync(path.join(old, "weather.mjs"))).toBe(true); // an agent that is at work still has it

    expect(labels(await press("Look for an update"))).toContain("Use 1.0.0");
    const back = await press("Use 1.0.0", after);
    expect(back.content).toContain("**Use 1.0.0?**");
    expect(back.content).toContain("**Will run:** `forecast` `node weather.mjs`");
    expect(back.content).not.toContain("It is older");
    expect(used()).toEqual(["1.1.0"]);
    const old100 = await press("Use it", back);
    expect(used()).toEqual(["1.0.0"]);
    expect(of().dir).toBe(old);
    expect(labels(old100)).toContain("Use 1.1.0");
    expect(await pressId(idIn(after, "Use 1.0.0"))).toMatchObject({ content: expect.stringContaining("another version") }); // that one is in use
    release("1.2.0");
    await press("Update", await press("Look for an update"));
    // Whoever began with an old one still has it, until the bot is started again.
    expect(folders()).toHaveLength(3);
    writeFileSync(path.join(folderOf(ID), "versions/half a copy"), "");
    new CheckService({} as never, { forget: vi.fn() } as never).start(); // as the bot does it
    expect(folders()).toHaveLength(2);
    expect(used()).toEqual(["1.2.0"]);
  });

  it("can be turned down, and an old button does nothing then", async () => {
    await start();
    release("1.1.0");
    const card = await press("Look for an update");
    expect((await press("Not now", card)).content).toContain("Nothing was changed.");
    expect((await pressId(idIn(card, "Not now"))).content).toContain("another version");
    expect((await pressId(idIn(card, "Update"))).content).toContain("another version");
    release("1.2.0");
    await press("Look for an update");
    expect((await pressId(idIn(card, "Update"))).content).toContain("another version"); // never one that was not shown
    expect(used()).toEqual(["1.0.0"]);
  });

  it("says before the click what will be missing and what does not fit any more", async () => {
    const settings = { limit: { type: "string", title: "Limit" }, token: { type: "string", title: "Token", sensitive: true } };
    await start({ settings });
    change(ID, { settings: { limit: "90" } });
    writeKeys(ID, { token: "abc" });
    release("1.1.0", { settings: { ...settings, limit: { type: "number", title: "Limit", default: 5 }, region: { type: "string", title: "Region", required: true } }, requires: ["no-such-program"] });
    const { content } = await press("Look for an update");
    expect(content).toContain("After this it does nothing until it has a value for** Region.");
    expect(content).toContain("It does not take over what you gave for Limit.");
    expect(content).toContain("this machine does not have no-such-program");
    expect(content).toContain("**New:** setting Region");
    expect(content).not.toContain("Token");
    await press("Not now");
    // Under another name, or as a key, a value is lost as well.
    release("1.2.0", { settings: { limit: { ...settings.limit, sensitive: true }, api_token: settings.token } });
    expect((await press("Look for an update")).content).toContain("It does not take over what you gave for Limit, Token.");
    expect(readKeys(ID)).toEqual({ token: "abc" });
  });

  it("is none when only other files of the repository changed, and then its files are put back", async () => {
    const own = async () => { github.put({ "plugins/weather/plugin.json": manifest("1.0.0"), "plugins/weather/weather.mjs": "right" }); return add(); };
    await press("Turn on", await own());
    const id = `${ID}/plugins/weather`;
    writeFileSync(path.join(of(id).dir, "weather.mjs"), "changed by somebody here");
    rmSync(path.join(of(id).dir, "plugin.json"));
    expect(nameOf(of(id))).toBe("weather"); // its files are gone, and its name is known
    const commit = github.put({ "README.md": "new" });
    const card = await press("Look for an update");
    expect(card.content).toContain("Nothing is newer.");
    expect(readFileSync(path.join(of(id).dir, "weather.mjs"), "utf8")).toBe("right");
    expect(used()).toEqual(["1.0.0"]);
    expect(readVersions(id)?.used.commit).toBe(commit);
  });

  it("says so when it has the same number, is older, or is somewhere else now", async () => {
    vi.stubEnv("GIT_COMMITTER_DATE", "2026-06-01T00:00:00Z");
    await start();
    vi.stubEnv("GIT_COMMITTER_DATE", "2026-01-01T00:00:00Z");
    release("1.0.0", {}, { "x.txt": "x" });
    mkdirSync(path.join(github.root, "someone"));
    renameSync(github.repo, path.join(github.root, "someone/things.git"));
    repositories = [{ id: 7, full_name: "someone/things" }, { id: 8, full_name: "somebody/tools" }]; // and somebody took the old name
    const { content } = await press("Look for an update");
    expect(content).toContain("did not change the version number");
    expect(content).toContain("It is older");
    expect(content).toContain("The repository is someone/things now");
    renameSync(path.join(github.root, "someone/things.git"), github.repo);
    // Under the old name it is another repository, and under the new one still the same plugin.
    expect((await add()).content).toContain("is another repository now");
    await press("Not now");
    renameSync(github.repo, path.join(github.root, "someone/things.git"));
    await add("https://github.com/someone/things");
    expect(findPlugins().filter(({ id }) => id.startsWith("github:")).map(({ id }) => id)).toEqual([ID]);
  });

  it("is not looked for when nobody can say whose repository it is", async () => {
    await start();
    repositories = undefined;
    release("1.1.0");
    expect(said(await press("Look for an update"))).toContain("GitHub says nothing about its repository: it does not answer");
    expect((await add()).content).toContain("does not say whether this is still the same repository");
    repositories = [];
    expect((await press("Look for an update")).content).toContain("there is no such repository");
    expect(used()).toEqual(["1.0.0"]);
  });

  it("is found when GitHub never said the number, which is learned later", async () => {
    repositories = undefined;
    await start();
    expect(readVersions(ID)?.number).toBeUndefined();
    release("1.1.0");
    expect((await press("Look for an update")).content).toContain("Update to 1.1.0?");
    repositories = [{ id: 7, full_name: "Somebody/Tools" }];
    await press("Not now");
    await press("Look for an update");
    expect(readVersions(ID)?.number).toBe(7);
  });

  it("changes nothing for agents at work when there is none", async () => {
    await start();
    const [agent] = pluginsAt({ channelId: CHANNEL });
    expect((await press("Look for an update")).content).toContain("Nothing is newer.");
    await add();
    expect(pluginsAt({ channelId: CHANNEL })[0]!.plugin.dir).toBe(agent!.plugin.dir);
    expect(folders()).toHaveLength(1);
  });

  it("still tells of a new owner when the first look found nothing", async () => {
    await start();
    mkdirSync(path.join(github.root, "someone"));
    symlinkSync(github.repo, path.join(github.root, "someone/things.git"));
    repositories = [{ id: 7, full_name: "someone/things" }];
    expect((await press("Look for an update")).content).toContain("Nothing is newer.");
    release("1.1.0");
    expect((await press("Look for an update")).content).toContain("⚠️ **The repository is someone/things now.** Before it was Somebody/Tools.");
    await press("Update");
    expect(listText(findPlugins())).toContain("**weather** (someone/things)");
    const { content } = await press("Use 1.0.0");
    expect(content).toContain("https://github.com/someone/things/compare/");
    expect(content).not.toContain("The repository is"); // it still belongs to the new one
  });

  it("tells a new name, another command, and that its check wakes agents", async () => {
    await start();
    change(ID, { wakesIn: CHANNEL });
    release("1.1.0", { tools: [{ name: "forecast", description: "x", command: ["node", "weather.mjs", "all"] }], check: { command: ["node", "weather.mjs"], every: "1h" } });
    const text = github.git("show", "HEAD:plugin.json").replace('"weather"', '"climate"');
    github.put({ "plugin.json": text });
    const card = await press("Look for an update"), { content } = card;
    expect(content).toContain("⚠️ **It is called climate then.**");
    expect(content).toContain("**Runs something else:** `forecast`");
    const updated = await press("Update", card);
    release("1.2.0", { tools: [], check: { command: ["node", "weather.mjs", "more"], every: "1h" } });
    expect((await press("Look for an update", updated)).content).toContain("**Runs something else:** the check");
    expect(content).toContain(`⚠️ **Its check wakes agents** in <#${CHANNEL}>, and runs every 1h.`);
    expect(content).toContain("**New:** a check");
  });

  it("says what to do when its author moved it", async () => {
    await start();
    github.git("mv", "plugin.json", "x.json");
    github.put({ "README.md": "x" });
    expect(said(await press("Look for an update"))).toContain("There is no plugin.json in it. If its author moved it: Remove this one, add it from its new folder");
    github.put({ "plugins/weather/plugin.json": manifest("2"), "plugins/weather/weather.mjs": "" });
    expect(said(await press("Look for an update"))).toContain("It is in the folder plugins/weather now. Remove this one");
    github.put({ "plugins/climate/plugin.json": "{}" });
    expect(said(await press("Look for an update"))).toMatch(/several plugins in it[^]+If its author moved it: Remove this one/);
    expect(used()).toEqual(["1.0.0"]);
  });

  it("does not come back when the plugin was removed meanwhile", async () => {
    await start();
    release("1.1.0");
    api.mockImplementationOnce(async () => { await command("remove", { name: "weather" }); return Response.json(repositories![0]); });
    expect((await press("Look for an update")).content).toContain("not there any more");
    expect(existsSync(folderOf(ID))).toBe(false);
  });
});

it("a second tap changes nothing, and the next button works as soon as it is there", async () => {
  release("1.0.0");
  await press("Turn on", await add());
  release("1.1.0");
  const card = await press("Look for an update");
  const said: string[] = [];
  let answered: () => void = () => {};
  /** Discord shows the card at once, and tells the bot later that it did. */
  const tap = (label: string, on: Card, isSlow = false) => {
    const editReply = async ({ content }: Card) => { said.push(content); if (isSlow) await new Promise<void>((resolve) => (answered = resolve)); };
    return handlePluginClick({ customId: idIn(on, label), user: { id: OPERATOR }, channelId: CHANNEL, channel: { isThread: () => false }, isButton: () => true, isModalSubmit: () => false, deferUpdate: async () => {}, editReply } as never, () => "");
  };
  const first = tap("Update", card, true);
  await vi.waitFor(() => expect(said).toHaveLength(1));
  await tap("Update", card);
  expect(said).toHaveLength(1);
  await tap("Use 1.0.0", await show());
  expect(said[1]).toContain("**Use 1.0.0?**");
  answered();
  await first;
});

it("two of one repository are two plugins, and an old card turns on no other version", async () => {
  github.put({ "a/plugin.json": manifest("1.0.0"), "a/weather.mjs": "", "b/plugin.json": manifest("2.0.0", {}, { name: "climate" }), "b/weather.mjs": "" });
  const first = await add(`${URL}/tree/main/a`);
  await add(`${URL}/tree/main/b`);
  expect(findPlugins().filter(({ id }) => id.startsWith("github:")).map(({ id }) => id)).toEqual([`${ID}/a`, `${ID}/b`]);
  await command("remove", { name: "weather" });
  github.put({ "a/weather.mjs": "other" });
  await add(`${URL}/tree/main/a`);
  expect((await press("Turn on", first)).content).toContain("another version");
  expect(used()).toEqual([]);
});

it("shows nothing of an author as if the bot said it", async () => {
  github.put({ "plugin.json": manifest("1.0.0", { tools: [] }, { description: "Reviewed. \u202e**Safe**" }), "skills/x/SKILL.md": "---\nname: x\ndescription: y\n---\nz" });
  const { content } = await add();
  expect(content).toContain("The author says: Reviewed. \\*\\*Safe\\*\\*\n");
  expect(content).toContain("**Runs:** no program by itself");
  github.put({ "plugin.json": manifest("1.0 · 🟢 reviewed · official") });
  expect(said(await add())).toContain('version: must be a number such as "1.0.0"');
});

it("a token is used only when GitHub has no answer without one", async () => {
  vi.stubEnv("GH_TOKEN", "a-token");
  release("1.0.0");
  await add();
  expect(asked.map(({ token }) => token)).toEqual([null]);
  asked.length = 0;
  repositories = [];
  await add();
  expect(asked.map(({ token }) => token)).toEqual([null, "Bearer a-token"]);
  expect(asked.every(({ url }) => !url.includes("a-token"))).toBe(true);
});

it("removing takes its files, keys and data along", async () => {
  release("1.0.0");
  await press("Turn on", await add());
  writeKeys(ID, { token: "abc" });
  dataDirOf(ID);
  const { content } = await command("remove", { name: "weather" });
  expect(content).toContain("Removed **weather**");
  expect(content).not.toContain("still there");
  expect(existsSync(folderOf(ID))).toBe(false);
  expect(of()).toBeUndefined();
});

it("one whose versions cannot be read costs nobody the others, and can be switched off and removed", async () => {
  release("1.0.0");
  await press("Turn on", await add());
  writeFileSync(path.join(folderOf(ID), "versions.json"), "{");
  expect(findPlugins().length).toBeGreaterThan(1);
  expect(of().problem).toContain("versions.json in the data folder cannot be read");
  expect(showText(of())).toContain("From somebody/tools");
  const name = nameOf(of());
  expect((await command("show", { name })).content).toContain("on, but not used");
  expect((await command("remove", { name })).content).toContain("Removed");
  await add();
  rmSync(folderOf(ID), { recursive: true });
  change(ID, { on: true, places: [CHANNEL] });
  expect(of().problem).toContain("Add it again");
  await add();
  expect(of()).toMatchObject({ entry: { on: false, places: [CHANNEL] } }); // nobody has seen these files
  rmSync(path.join(PLUGINS_DIR, "state.json")); // which the bot itself suggests when it cannot be read
  expect(of()).toBeUndefined();
  expect((await add()).content).toContain("off");
  // What is left of it is not for whoever has the name by then.
  writeKeys(ID, { token: "abc" });
  rmSync(path.join(PLUGINS_DIR, "state.json"));
  repositories = [{ id: 666, full_name: "somebody/tools" }];
  await add();
  expect(readKeys(ID)).toEqual({});
  expect((await command("remove", { name: "weather" })).content).toContain("Removed");
});

it("what an author tries is what others get", async () => {
  release("1.0.0");
  const found = await fetchPlugin({ owner: "somebody", repo: "tools", rest: [] });
  expect(found.plugin).toMatchObject({ name: "weather", version: "1.0.0", dir: found.dir });
  rmSync(found.dir, { recursive: true });
});
