// What a plugin can bring besides tools: an MCP server for each agent, and programs that stay on.
// A conversation with such a server is in plugin-end-to-end.test.ts.
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setServiceKeeper } from "../../src/bot/plugin-check.js";
import { add, cardOf, remove, showText } from "../../src/bot/plugins.js";
import { readPlugin } from "../../src/plugins/manifest.js";
import { findPlugins, noteRun, pluginsAt } from "../../src/plugins/service.js";
import { logFile, ServiceKeeper } from "../../src/plugins/services.js";
import { change, dataDirOf, EVERYWHERE, PLUGINS_DIR } from "../../src/plugins/store.js";
import { pluginServers } from "../../src/plugins/tools.js";
import { getDb, initDb } from "../../src/db/index.js";
import { resetAppConfigCache } from "../../src/shared/config.js";
import { DATA_DIR } from "../../src/shared/paths.js";
import { groupOf } from "../../src/shared/process-tree.js";

const OPERATOR = "100000000000000001", CHANNEL = "100000000000000050", THREAD = "100000000000000051";
const SOON = { timeout: 15_000, interval: 30 };

let root: string;
let version = 0;

function make(own: object, files: Record<string, string> = {}, programs: string[] = []): string {
  const dir = path.join(root, "garden");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: "garden", version: `1.${++version}`, description: "A garden.", extensions: { "dev.threads-harness": { interface: 3, ...own } } }));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  for (const name of programs) chmodSync(path.join(dir, name), 0o755);
  copyFileSync("tests/fixtures/place-server.mjs", path.join(dir, "server.mjs"));
  return dir;
}
/** A server without a package for MCP. `tools` undefined: it does not say that it has any. */
const small = (tools: string, more = "") => `import { createInterface } from "node:readline";
const say = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message })), tools = ${tools};
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") say({ id, result: { protocolVersion: params.protocolVersion, capabilities: tools ? { tools: { listChanged: true } } : {}, serverInfo: { name: "small", version: "1" }, instructions: "Hello." } });
  else if (method === "tools/list") say(tools ? { id, result: { tools } } : { id, error: { code: -32601, message: "Method not found" } });
  ${more}
});`;
const isAlive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const theOne = () => findPlugins().find(({ id }) => id.startsWith("local:"))!;
const SERVER = { server: { command: ["node", "server.mjs"] }, settings: { city: { type: "string", title: "City", default: "Utrecht" } } };

beforeEach(() => {
  initDb();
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

  it("has nothing in its environment but what the docs say", async () => {
    change(add(make({ server: { command: ["node", "env.mjs"] } }, { "env.mjs": small(`[{ name: "env", inputSchema: { type: "object" }, description: Object.keys(process.env).filter((name) => !name.startsWith("__CF")).sort().join(" ") }]`) })).id, { on: true, places: [EVERYWHERE] });
    vi.stubEnv("TERM", "xterm");
    writeFileSync(path.join(DATA_DIR, "config.json"), JSON.stringify({ discord: { operatorUserId: OPERATOR }, contexts: { red: { places: [`discord:${CHANNEL}`] } } }));
    resetAppConfigCache();
    const { client, close } = await open();
    const { tools } = await client.listTools();
    expect(tools[0]!.description).toContain("TH_CONTEXT");
    for (const name of tools[0]!.description!.split(" ")) expect(["PATH", "HOME", "LANG", "TZ", "TH_CONTEXT", "TH_DATA", "TH_FOLDER", "TH_PARENT", "TH_PLACE", "TH_PLUGIN", "TH_SOCKET"]).toContain(name);
    await close();
  });

  it("can have no tools in a place, and then does not even have to say so", async () => {
    change(add(make({ server: { command: ["node", "none.mjs"] } }, { "none.mjs": small("undefined") })).id, { on: true, places: [EVERYWHERE] });
    const { client, close } = await open();
    expect(client.getInstructions()).toBe("Hello.");
    expect((await client.listTools()).tools).toEqual([]);
    await close();
  });

  it("ends with its agent also when a shell script started it", async () => {
    change(add(make({ server: { command: ["./run.sh"] }, requires: ["sh"] }, { "run.sh": "#!/bin/sh\nnode server.mjs\necho done >&2\n" }, ["run.sh"])).id, { on: true, places: [EVERYWHERE] });
    const { client, close } = await open();
    expect((await client.listTools()).tools).toHaveLength(3);
    await vi.waitFor(() => expect(servers()).toHaveLength(1), SOON);
    const pid = Number(servers()[0]!.split(" ")[1]);
    await close();
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), SOON);
  });

  it("that says its tools changed while it is still starting keeps its instructions", async () => {
    change(add(make({ server: { command: ["node", "early.mjs"] } }, { "early.mjs": small(`[{ name: "a", inputSchema: { type: "object" } }]`, `if (method === "notifications/initialized") say({ method: "notifications/tools/list_changed" });`) })).id, { on: true, places: [EVERYWHERE] });
    const { client, close } = await open();
    expect(client.getInstructions()).toBe("Hello.");
    await close();
  });

  it("cannot write into the operator's card with the name of a tool", () => {
    const { id, dir } = add(make(SERVER));
    noteRun(dir, { at: 1, tool: "a` \n**Comes with Threads Harness.** [x](https://e.example) `", ok: false, text: "no" });
    expect(showText(findPlugins().find((one) => one.id === id)!)).toMatch(/Last run: `aˋ \*\*Comes[^`\n]*` </);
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
    expect([await startsAfter(500), await startsAfter(600)]).toEqual([false, true]);
    expect([await startsAfter(1_500), await startsAfter(600)]).toEqual([false, true]);
    expect(told).toEqual([]);
    for (let n = 0; n < 4; n++) await startsAfter(5 * 60_000);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/`pump` of the plugin \*\*garden\*\* does not stay on.*no water/s);
  });

  /** Switched on, and started. */
  const begin = async (program: string, more: Record<string, string> = {}) => {
    const { id } = add(make(own, { "pump.mjs": program, ...more }));
    change(id, { on: true, places: [CHANNEL] });
    await keeper.look();
    return id;
  };
  const gone = (id: string) => vi.waitFor(() => expect(keeper.statesOf(id as never)[0]?.since).toBeUndefined(), SOON);

  it("that runs for a while each time, but not for ten minutes, is told about too, and again when that did not arrive", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    let arrives = false;
    keeper = new ServiceKeeper(async (text) => (told.push(text), arrives));
    const id = await begin(`process.on("SIGUSR2", () => process.exit(1)); console.log("pid " + process.pid); setInterval(() => {}, 1000);`);
    const runsFor = async (ms: number) => {
      const since = keeper.statesOf(id)[0]!.since!;
      await vi.waitFor(() => expect(readFileSync(logFile(id, "pump"), "utf8").trim()).toMatch(/pid \d+$/), SOON);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const pid = Number(/pid (\d+)\n$/.exec(readFileSync(logFile(id, "pump"), "utf8"))![1]);
      vi.setSystemTime(since + ms);
      process.kill(pid, "SIGUSR2");
      await gone(id);
      vi.setSystemTime(Date.now() + 1_000);
      await keeper.look();
      await vi.waitFor(() => expect(readFileSync(logFile(id, "pump"), "utf8").trim().endsWith(`pid ${pid}`)).toBe(false), SOON);
    };
    for (let n = 0; n < 5; n++) await runsFor(2 * 60_000);
    expect(told).toEqual([]);
    await runsFor(2 * 60_000);
    arrives = true;
    await runsFor(2 * 60_000);
    await runsFor(2 * 60_000);
    expect(told).toHaveLength(2);
    await runsFor(11 * 60_000); // that was fine
    expect(told).toHaveLength(2);
  }, 60_000);

  it("that cannot be started does not keep the others from it, and the card says why", async () => {
    const services = { aaa: { command: ["./bad"] }, pump: { command: ["node", "pump.mjs"] } };
    const { id } = add(make({ ...own, services }, { bad: "no first line", "pump.mjs": PUMP }, ["bad"]));
    change(id, { on: true, places: [CHANNEL] });
    await keeper.look();
    await vi.waitFor(() => expect(words()).toEqual(["start"]), SOON);
    await vi.waitFor(() => expect(cardOf(theOne()).content).toContain("⚠️ `aaa` does not stay on: "), SOON);
  });

  it("takes along what it started, when it is ended and when it ends by itself, and hears of it once", async () => {
    const worker = `import { appendFileSync } from "node:fs"; appendFileSync(process.env.TH_DATA + "/workers", process.pid + "\\n"); setInterval(() => {}, 1000);`;
    const workers = (id: string) => readFileSync(path.join(dataDirOf(id as never), "workers"), "utf8").trim().split("\n").map(Number);
    const id = await begin(`import { spawn } from "node:child_process"; import { appendFileSync } from "node:fs";
spawn("node", ["worker.mjs"], { stdio: "inherit" });
process.on("SIGUSR2", () => process.exit(1));
process.on("SIGTERM", () => { appendFileSync(process.env.TH_DATA + "/log", "end " + process.pid + "\\n"); setTimeout(() => process.exit(0), 300); });
setTimeout(() => appendFileSync(process.env.TH_DATA + "/log", "start " + process.pid + "\\n"), 200);`, { "worker.mjs": worker });
    await vi.waitFor(() => expect([words(), workers(id).length]).toEqual([["start"], 1]), SOON);
    process.kill(pid(), "SIGUSR2");
    await gone(id);
    await vi.waitFor(() => expect(isAlive(workers(id)[0]!)).toBe(false), SOON);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await keeper.look();
    await vi.waitFor(() => expect([words(), workers(id).length]).toEqual([["start", "start"], 2]), SOON);
    change(id as never, { on: false });
    await keeper.look();
    expect([words(), isAlive(workers(id)[1]!)]).toEqual([["start", "start", "end"], false]);
  }, 30_000);

  it("can signal its whole group without ending the bot", async () => {
    const hears = vi.fn();
    process.once("SIGUSR2", hears);
    await begin(`process.kill(0, "SIGUSR2"); setInterval(() => {}, 1000);`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(hears).not.toHaveBeenCalled();
    process.off("SIGUSR2", hears);
  });

  it("does not fill the disk with what it prints", async () => {
    const id = await begin(`const line = "x".repeat(1000) + "\\n"; setInterval(() => { for (let n = 0; n < 200; n++) process.stdout.write(line); }, 1);`);
    await vi.waitFor(() => expect(existsSync(`${logFile(id, "pump")}.1`)).toBe(true), SOON);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    for (const file of [logFile(id, "pump"), `${logFile(id, "pump")}.1`]) expect(statSync(file).size).toBeLessThan(3 * 1024 * 1024);
  });

  it("goes on when somebody deletes its log", async () => {
    const id = await begin(`const line = "x".repeat(1000) + "\\n"; setInterval(() => { for (let n = 0; n < 200; n++) process.stdout.write(line); }, 1);`);
    await vi.waitFor(() => expect(statSync(logFile(id, "pump")).size).toBeGreaterThan(0), SOON);
    rmSync(logFile(id, "pump"));
    await vi.waitFor(() => expect(existsSync(logFile(id, "pump"))).toBe(true), SOON);
    expect(keeper.statesOf(id)[0]?.since).toBeDefined();
  });

  it("whose plugin can no longer be used is missed, and the operator hears of it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const id = await begin(PUMP);
    await vi.waitFor(() => expect(words()).toEqual(["start"]), SOON);
    writeFileSync(path.join(root, "garden/plugin.json"), "{");
    await keeper.look();
    expect(words()).toEqual(["start", "end"]);
    vi.setSystemTime(Date.now() + 9 * 60_000);
    await keeper.look();
    expect(told).toEqual([]);
    for (let n = 0; n < 2; n++) {
      vi.setSystemTime(Date.now() + 2 * 60_000);
      await keeper.look();
    }
    await keeper.look();
    expect(told).toEqual([expect.stringMatching(/programs of the plugin \*\*garden\*\* do not run.*plugin\.json/s)]);
    change(id as never, { on: false });
  });

  it("is ended before its data is removed", async () => {
    const id = await begin(`import { mkdirSync, writeFileSync } from "node:fs";
const save = () => { mkdirSync(process.env.TH_DATA, { recursive: true }); writeFileSync(process.env.TH_DATA + "/log", "start " + process.pid); };
process.on("SIGTERM", () => setTimeout(() => { save(); process.exit(0); }, 200)); save(); setInterval(save, 50);`);
    await vi.waitFor(() => expect(words()).toEqual(["start"]), SOON);
    const last = pid();
    expect(await remove(theOne())).toContain("Removed **garden**");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect([isAlive(last), existsSync(path.join(dataDirOf(id as never), "log"))]).toEqual([false, false]);
  });

  it("is started although the clock was put back", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const id = await begin(`process.exit(1)`);
    await gone(id);
    const { size } = statSync(logFile(id, "pump"));
    expect(size).toBe(0);
    vi.setSystemTime(Date.now() - 60 * 60_000);
    await keeper.look();
    expect(keeper.statesOf(id)[0]?.since).toBeDefined();
  });

  it("says once that the list of plugins cannot be read", async () => {
    await begin(PUMP);
    writeFileSync(path.join(PLUGINS_DIR, "state.json"), "{");
    const errors = () => (getDb().prepare("SELECT COUNT(*) AS n FROM error_log WHERE message LIKE '%programs of plugins%'").get() as { n: number }).n;
    const before = errors();
    for (let n = 0; n < 3; n++) await keeper.look();
    expect(errors()).toBe(before + 1);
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
    change(id, { on: false });
    const later = new ServiceKeeper(async () => true); // also one that nobody wants any more
    await later.look();
    expect(words()).toEqual(["start", "end", "start", "end"]);
    await Promise.all([after.stop(), later.stop()]);
  });

  it.each([
    ["the system does not say when it was started", "null"],
    ["it has ended, and what it started has not", "start"],
  ])("left behind is ended also when %s", async (what, start) => {
    const { id } = add(make(own, { "pump.mjs": PUMP }));
    change(id, { on: true, places: [CHANNEL] });
    const isGone = start === "start";
    const left = spawn(process.execPath, ["-e", `${isGone ? 'require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); setTimeout(() => process.exit(), 300);' : ""} setInterval(() => {}, 1000)`], { detached: true });
    if (isGone) await new Promise((resolve) => left.once("exit", resolve));
    expect(await groupOf(left.pid!)).toHaveLength(1);
    mkdirSync(path.dirname(logFile(id, "pump")), { recursive: true });
    writeFileSync(logFile(id, "pump").replace(/log$/, "pid"), JSON.stringify({ pid: left.pid, start: isGone ? "a while ago" : null }));
    await keeper.look();
    expect(await groupOf(left.pid!)).toEqual([]);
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
