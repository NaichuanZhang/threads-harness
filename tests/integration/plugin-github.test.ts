// Plugins from GitHub: what an address leads to, and what the operator is asked before anything of it runs.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handlePluginClick, handlePlugins, listText, pluginChoices, showText } from "../../src/bot/plugins.js";
import { fetchPlugin } from "../../src/plugins/github.js";
import { EXTENSION, INTERFACE } from "../../src/plugins/manifest.js";
import { findPlugins, nameOf, noteRun, pluginsAt, runsOf } from "../../src/plugins/service.js";
import { change, dataDirOf, folderOf, PLUGINS_DIR, readKeys, writeKeys } from "../../src/plugins/store.js";
import { readVersions } from "../../src/plugins/versions.js";
import { resetAppConfigCache } from "../../src/shared/config.js";
import { DATA_DIR } from "../../src/shared/paths.js";
import { useFakeGitHub } from "../helpers/fake-github.js";

const server = vi.hoisted(() => ({ root: "" }));
vi.mock("../../src/skills/github.js", async (original) => {
  const real = await original<typeof import("../../src/skills/github.js")>();
  return { ...real, fetchFolder: (address: never, choose: never) => real.fetchFolder(address, choose, undefined, `file://${server.root}`) };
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
    expect(card.content).toContain(`From **Somebody/Tools**, commit [\`${now.slice(0, 7)}\`](<https://github.com/Somebody/Tools/tree/${now}>)`);
    expect(card.content).toMatch(/Nobody has reviewed it[^]+Read its files before you turn it on/);
    expect(card.content).toContain('**Runs:** `forecast` `node weather.mjs` · the check `./look.sh "a b"`');
    expect(card.content).toContain("this machine does not have no-such-program");
    expect(labels(card)).toEqual(["Turn on", "This channel", "Everywhere", "Nowhere", "Look for an update"]);
    expect(used()).toEqual([]);
    expect(listText(findPlugins())).toContain("**weather** (somebody/tools) ⚪ off");
    expect(pluginChoices("wea")).toMatchObject([{ name: "weather (somebody/tools, off)" }]);
  });

  it("works once it is turned on, with files that are its own", async () => {
    release("1.0.0");
    await press("Turn on", await add());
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
    github.git("switch", "-q", "--detach");
    const loose = release("6.6.6");
    github.git("switch", "-q", "main");
    const card = await add(`${URL}/tree/${loose}`);
    expect(card.content).toContain("can be from anybody");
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
    expect((await add()).content).toContain("**Update to 1.1.0?**"); // the way from there
  });

  it("shows every command line, whatever else there is no room for", async () => {
    const long = { name: "n".repeat(32), description: "*".repeat(300), version: "_".repeat(40) };
    const tools = Array.from({ length: 10 }, (_, n) => ({ name: `tool_${n}_${"x".repeat(10)}`, description: "d", command: ["node", "weather.mjs", `argument-${n}-${"y".repeat(31)}`] }));
    const settings = Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`s${n}`, { type: "string", title: "_".repeat(44) + n, required: true }]));
    const folder = "f".repeat(100);
    const put = (text: string) => github.put({ [`${folder}/plugin.json`]: manifest("1", { tools, settings }, long), [`${folder}/weather.mjs`]: text });
    put("1");
    repositories = [{ id: 7, full_name: `${"o".repeat(39)}/${"r".repeat(100)}` }];
    const card = await add();
    for (const { command } of tools) expect(card.content).toContain(command.join(" "));
    expect(card.content.length).toBeLessThan(2000);
    put("2");
    const question = await add();
    for (const { command } of tools) expect(question.content).toContain(command.join(" "));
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
    noteRun(ID, { at: 1, tool: "forecast", ok: false, text: "Broken" });
    const second = release("1.1.0", { tools: [{ name: "alerts", description: "x", command: ["node", "weather.mjs", "alerts"] }] });
    const card = await press("Look for an update");
    expect(card.content).toContain("**Update to 1.1.0?**");
    expect(card.content).toContain(`https://github.com/Somebody/Tools/compare/${first}..${second}`);
    expect(card.content).toContain("**Will run:** `alerts` `node weather.mjs alerts`");
    expect(card.content).toMatch(/New:\*\* tool `alerts`[^]+Gone:\*\* tool `forecast`/);
    expect(labels(card)).toEqual(["Not now", "Update"]); // the harmless one first, and nothing else to decide
    expect(used()).toEqual(["1.0.0"]);
    expect(listText(findPlugins())).toContain("an update waits for you");
    expect(labels(await show())).toEqual(["Not now", "Update"]); // it is on the disk

    const after = await press("Update", card);
    expect(after.content).toContain("It is 1.1.0 now");
    expect(after.content).toContain("-# note");
    expect(used()).toEqual(["1.1.0"]);
    expect(of().entry).toMatchObject({ on: true, places: [CHANNEL] });
    expect(runsOf(ID)).toEqual({});
    expect(existsSync(path.join(old, "weather.mjs"))).toBe(true); // an agent that is at work still has it

    const back = await press("Use 1.0.0", after);
    expect(used()).toEqual(["1.0.0"]);
    expect(of().dir).toBe(old);
    expect(labels(back)).toContain("Use 1.1.0");
    release("1.2.0");
    await press("Update", await press("Look for an update"));
    expect(readdirSync(path.join(folderOf(ID), "versions"))).toHaveLength(2);
  });

  it("can be turned down, and an old button does nothing then", async () => {
    await start();
    release("1.1.0");
    const card = await press("Look for an update");
    expect((await press("Not now", card)).content).toContain("Not updated.");
    expect((await pressId(idIn(card, "Update"))).content).toContain("another version");
    release("1.2.0");
    await press("Look for an update");
    expect((await pressId(idIn(card, "Update"))).content).toContain("another version"); // never one that was not shown
    expect(used()).toEqual(["1.0.0"]);
    expect(readdirSync(path.join(folderOf(ID), "versions"))).toHaveLength(2);
  });

  it("says before the click what will be missing and what does not fit any more", async () => {
    const settings = { limit: { type: "string", title: "Limit" }, token: { type: "string", title: "Token", sensitive: true } };
    await start({ settings });
    change(ID, { settings: { limit: "90" } });
    writeKeys(ID, { token: "abc" });
    release("1.1.0", { settings: { ...settings, limit: { type: "number", title: "Limit", default: 5 }, region: { type: "string", title: "Region", required: true } }, requires: ["no-such-program"] });
    const { content } = await press("Look for an update");
    expect(content).toContain("After this it does nothing until it has a value for** Region.");
    expect(content).toContain("What you gave for Limit (then 5) does not fit any more.");
    expect(content).toContain("this machine does not have no-such-program");
    expect(content).toContain("**New:** setting Region");
    expect(content).not.toContain("Token");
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

  it("does not come back when the plugin was removed meanwhile", async () => {
    await start();
    release("1.1.0");
    api.mockImplementationOnce(async () => { await command("remove", { name: "weather" }); return Response.json(repositories![0]); });
    expect((await press("Look for an update")).content).toContain("not there any more");
    expect(existsSync(folderOf(ID))).toBe(false);
  });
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
});

it("what an author tries is what others get", async () => {
  release("1.0.0");
  const found = await fetchPlugin({ owner: "somebody", repo: "tools", rest: [] });
  expect(found.plugin).toMatchObject({ name: "weather", version: "1.0.0", dir: found.dir });
  rmSync(found.dir, { recursive: true });
});
