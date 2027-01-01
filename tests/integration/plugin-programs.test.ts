// What a plugin can bring besides tools: an MCP server for each agent, and programs that stay on.
// A conversation with such a server is in plugin-end-to-end.test.ts.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setServiceKeeper } from "../../src/bot/plugin-check.js";
import { add, cardOf, showText } from "../../src/bot/plugins.js";
import { readPlugin } from "../../src/plugins/manifest.js";
import { findPlugins, pluginsAt } from "../../src/plugins/service.js";
import { logFile, ServiceKeeper } from "../../src/plugins/services.js";
import { change, dataDirOf, EVERYWHERE, PLUGINS_DIR } from "../../src/plugins/store.js";
import { pluginServers } from "../../src/plugins/tools.js";
import { resetAppConfigCache } from "../../src/shared/config.js";
import { DATA_DIR } from "../../src/shared/paths.js";

const OPERATOR = "100000000000000001", CHANNEL = "100000000000000050", THREAD = "100000000000000051";
const SOON = { timeout: 15_000, interval: 30 };

let root: string;
let version = 0;

function make(own: object, files: Record<string, string> = {}): string {
  const dir = path.join(root, "garden");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: "garden", version: `1.${++version}`, description: "A garden.", extensions: { "dev.threads-harness": { interface: 3, ...own } } }));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  copyFileSync("tests/fixtures/place-server.mjs", path.join(dir, "server.mjs"));
  return dir;
}
const theOne = () => findPlugins().find(({ id }) => id.startsWith("local:"))!;
const SERVER = { server: { command: ["node", "server.mjs"] }, settings: { city: { type: "string", title: "City", default: "Utrecht" } } };

beforeEach(() => {
  vi.stubEnv("DISCORDCLAW_CONFIG", path.join(DATA_DIR, "config.json"));
  vi.stubEnv("DISCORD_BOT_TOKEN", "a-secret");
  vi.stubEnv("ANTHROPIC_API_KEY", "a-secret");
  writeFileSync(path.join(DATA_DIR, "config.json"), JSON.stringify({ discord: { operatorUserId: OPERATOR } }) + " ".repeat(++version));
  resetAppConfigCache();
  rmSync(PLUGINS_DIR, { recursive: true, force: true });
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "th-programs-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("plugin.json", () => {
  const command = ["node", "server.mjs"];
  it("needs the interface that has them, and shows what it runs", () => {
    expect(readPlugin(make({ server: { command }, services: { pump: { command } } }))).toMatchObject({ tools: [], server: { command }, services: { pump: { command } } });
    for (const own of [{ server: { command } }, { services: { pump: { command } } }]) expect(() => readPlugin(make({ ...own, interface: 2 }))).toThrow(/a server and services need "interface": 3/);
    expect(() => readPlugin(make({ server: { command }, tools: [{ name: "look", description: "Looks.", command }] }))).toThrow(/all tools come from there/);
    expect(() => readPlugin(make({ services: { pump: { command: ["node", "pump.mjs"] } } }))).toThrow(/the service pump runs pump\.mjs, which is not in the folder/);
    expect(() => readPlugin(make({ services: Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`p${n}`, { command }])) }))).toThrow(/more than 5 services/);
    const card = showText(add(make({ server: { command }, services: { pump: { command } } })));
    expect(card).toContain("**Runs:** `pump` (stays on) `node server.mjs` · the server `node server.mjs`");
  });
});

describe("a plugin's server", () => {
  async function open(facts = {}): Promise<{ client: Client; close: () => Promise<void> }> {
    const seat = { channelId: THREAD, parentId: CHANNEL, ...facts };
    const [found] = Object.values(pluginServers(pluginsAt(seat), seat as never, { getSpeaker: () => ({ id: OPERATOR, role: "operator" }) } as never));
    if (found?.type !== "in-process") throw new Error("no server");
    const [ours, theirs] = InMemoryTransport.createLinkedPair();
    await found.create().instance.connect(theirs);
    const client = new Client({ name: "agent", version: "1" });
    await client.connect(ours);
    return { client, close: () => client.close() };
  }
  const call = async (client: Client, name: string, args = {}) => {
    const { content, isError = false } = await client.callTool({ name, arguments: args });
    return [(content as { text: string }[])[0]!.text, isError];
  };
  const servers = () => readFileSync(path.join(dataDirOf(theOne().id), "servers"), "utf8").trim().split("\n");

  it("knows where it is, gets its settings and none of the bot's keys, and ends with the agent", async () => {
    change(add(make(SERVER)).id, { on: true, places: [CHANNEL] });
    const { client, close } = await open();
    expect(client.getInstructions()).toBe(`You are in discord:${THREAD}.`);
    const { tools } = await client.listTools();
    expect(tools[0]).toMatchObject({ name: "look", description: `Looks around in discord:${THREAD}.`, _meta: { "anthropic/alwaysLoad": true } });
    expect(await call(client, "look", { things: ["roses", "tulips"] })).toEqual([`look: roses and tulips in discord:${THREAD}, Utrecht, socket true, asked by nobody it knows, keys none`, false]);
    expect(await call(client, "fail")).toEqual(["The pump is broken.", true]);
    expect(showText(theOne())).toMatch(/Last run: `fail` .* it failed\n.*The pump is broken/);
    await close();
    await vi.waitFor(() => expect(servers().map((line) => line.split(" ")[0])).toEqual(["start", "end"]), SOON);
  });

  it("is one for each agent, and can have other tools later", async () => {
    change(add(make(SERVER)).id, { on: true, places: [EVERYWHERE] });
    const [one, two] = [await open(), await open({ channelId: "100000000000000052" })];
    let changes = 0;
    one.client.setNotificationHandler(ToolListChangedNotificationSchema, () => void changes++);
    expect(await call(one.client, "grow")).toEqual(["You have water now.", false]);
    await vi.waitFor(() => expect(changes).toBe(1), SOON);
    const names = async ({ client }: typeof one) => (await client.listTools()).tools.map(({ name }) => name);
    expect([await names(one), await names(two)]).toEqual([["look", "grow", "fail", "water"], ["look", "grow", "fail"]]);
    await Promise.all([one.close(), two.close()]);
  });

  it("that does not start costs its tools, and the card says why", async () => {
    change(add(make(SERVER)).id, { on: true, places: [EVERYWHERE] });
    writeFileSync(path.join(root, "garden/server.mjs"), "process.exit(3)");
    await expect(open()).rejects.toThrow();
    expect(showText(theOne())).toContain("Last run: `the server`");
  });
});

describe("a program that stays on", () => {
  const PUMP = `import { appendFileSync } from "node:fs";
const note = (word) => appendFileSync(process.env.TH_DATA + "/log", word + " " + process.pid + "\\n");
note("start"); console.log("pumping for " + process.env.TH_SETTING_CITY + " at " + process.env.TH_SOCKET + " " + (process.env.DISCORD_BOT_TOKEN ?? "without keys"));
process.on("SIGTERM", () => { note("end"); process.exit(0); });
setInterval(() => {}, 1000);`;
  const own = { services: { pump: { command: ["node", "pump.mjs"] } }, settings: SERVER.settings };
  const log = () => (existsSync(path.join(dataDirOf(theOne().id), "log")) ? readFileSync(path.join(dataDirOf(theOne().id), "log"), "utf8").trim().split("\n") : []);
  const words = () => log().map((line) => line.split(" ")[0]);
  const pid = () => Number(log().at(-1)!.split(" ")[1]);

  let keeper: ServiceKeeper;
  let told: string[];
  beforeEach(() => {
    told = [];
    keeper = new ServiceKeeper(async (text) => (told.push(text), true));
    setServiceKeeper(keeper);
  });
  afterEach(async () => {
    await keeper.stop();
    setServiceKeeper(undefined);
    vi.useRealTimers();
  });

  it("runs while its plugin is on, with its settings, and ends when it is off", async () => {
    const { id } = add(make(own, { "pump.mjs": PUMP }));
    await keeper.look();
    expect(log()).toEqual([]);
    change(id, { on: true, places: [CHANNEL] });
    await keeper.look();
    await vi.waitFor(() => expect(words()).toEqual(["start"]), SOON);
    await vi.waitFor(() => expect(readFileSync(logFile(id, "pump"), "utf8")).toBe(`pumping for Utrecht at ${path.join(DATA_DIR, "control.sock")} without keys\n`), SOON);
    expect(cardOf(theOne()).content).toMatch(/🟢 `pump` runs since <t:/);

    change(id, { settings: { city: "Delft" } });
    await keeper.look();
    await vi.waitFor(() => expect(words()).toEqual(["start", "end", "start"]), SOON);
    await keeper.look();
    change(id, { on: false });
    await keeper.look();
    expect(words()).toEqual(["start", "end", "start", "end"]);
    expect(cardOf(theOne()).content).not.toContain("`pump` runs");
  });

  it("is started again when it ends by itself, later each time, and the operator hears of it once", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const { id } = add(make(own, { "pump.mjs": `console.error("no water"); process.exit(1);` }));
    change(id, { on: true, places: [CHANNEL] });
    const ended = () => vi.waitFor(() => expect(keeper.statesOf(id)[0]?.since).toBeUndefined(), SOON);
    await keeper.look();
    await ended();
    expect(cardOf(theOne()).content).toContain("⚠️ `pump` does not stay on: no water");
    const startsAfter = async (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
      const before = readFileSync(logFile(id, "pump"), "utf8").length;
      await keeper.look();
      await ended();
      await new Promise((resolve) => setTimeout(resolve, 50));
      return readFileSync(logFile(id, "pump"), "utf8").length > before;
    };
    expect([await startsAfter(1_000), await startsAfter(1_500)]).toEqual([false, true]);
    expect([await startsAfter(2_500), await startsAfter(2_000)]).toEqual([false, true]);
    expect(told).toEqual([]);
    for (let n = 0; n < 4; n++) await startsAfter(5 * 60_000);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/`pump` of the plugin \*\*garden\*\* does not stay on.*no water/s);
  });

  it("left behind by a bot that was killed is ended before the next one starts", async () => {
    const { id } = add(make(own, { "pump.mjs": PUMP }));
    change(id, { on: true, places: [CHANNEL] });
    await keeper.look();
    await vi.waitFor(() => expect(words()).toEqual(["start"]), SOON);
    const first = pid();
    const after = new ServiceKeeper(async () => true); // the bot before it never said that it ends
    await after.look();
    await vi.waitFor(() => expect(words()).toEqual(["start", "end", "start"]), SOON);
    expect(pid()).not.toBe(first);
    await after.stop();
  });

  it("does not take another program for the one left behind", async () => {
    const { id } = add(make(own, { "pump.mjs": PUMP }));
    change(id, { on: true, places: [CHANNEL] });
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    mkdirSync(path.dirname(logFile(id, "pump")), { recursive: true });
    writeFileSync(logFile(id, "pump").replace(/log$/, "pid"), JSON.stringify({ pid: other.pid, start: "long ago" }));
    await keeper.look();
    await vi.waitFor(() => expect(words()).toEqual(["start"]), SOON);
    expect(other.exitCode).toBeNull();
    other.kill();
  });
});
