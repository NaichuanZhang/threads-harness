// An app wakes an agent, from its request on the socket to what a person sees in the
// thread. The bot and the Claude CLI are real, see helpers/whole-bot.ts. The app is the
// example of docs/interface.md. Everything that takes minutes is in wake-service.test.ts.
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { CHANNEL, newest, openServer, OPERATOR, SOON } from "../helpers/whole-bot.js";

let server: Awaited<ReturnType<typeof openServer>> | undefined;
afterEach(() => server?.close());

const EXAMPLE = /```js\n(.*?)```/s.exec(readFileSync("docs/interface.md", "utf8"))![1];

/** Set up the app of the docs for one thread. */
function installApp(threadId: string) {
  const { data, configure } = server!;
  configure({ apps: { "build-watch": { needs: ["wake"], places: [`discord:${CHANNEL}`] } } });
  const dir = path.join(data, "app");
  mkdirSync(dir, { recursive: true });
  const script = path.join(dir, `${threadId}.mjs`);
  writeFileSync(script, EXAMPLE
    .replace("/path/to/threads-harness/data/control.sock", path.join(data, "control.sock"))
    .replace("discord:100000000000000001", `discord:${threadId}`)
    .replace("builds.json", `${threadId}.json`)
    .replace("red-builds", `b${threadId}`));
  return async (...args: string[]): Promise<Record<string, string>> => {
    const { stdout } = await promisify(execFile)(process.execPath, [script, ...args]);
    return Object.fromEntries(JSON.parse(stdout).items.map((item: { id: string; state: string }) => [item.id, item.state]));
  };
}

const usages = async (id: string) => (await server!.shown(id)).match(/📊/g)?.length ?? 0;

/** Something that takes until it is told to go on. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

it("the example of the docs wakes an idle agent, which runs the command from its text and so closes the item", async () => {
  server = await openServer((request) => {
    const asked = newest(request);
    // The whole item: a random id somewhere in the request can have these digits too.
    const isOpen = (build: string) => asked.includes(`\\"id\\":\\"${build}\\"`);
    if (asked.includes('"tool_result"')) return { text: isOpen("882") && !isOpen("881") ? "Fixed 881." : `Unexpected: ${asked.slice(-300)}` };
    const command = /then run `(node [^`]+) <id>`/.exec(asked)?.[1];
    return command ? { tool: "Bash", input: { command: `${command} 881`, description: "Closing 881" } } : { text: "Hello." };
  });
  const { id } = await server.mention("hello");
  await vi.waitFor(async () => expect(await usages(id)).toBe(1), SOON);

  const app = installApp(id);
  expect(await app("red", "881")).toEqual({ "881": "waiting" });
  await app("red", "882");
  await vi.waitFor(async () => expect(await usages(id)).toBe(2), SOON);
  expect((await server.shown(id)).split("-# 📊 usage\n")[1].replace(/^-# ✅.*\n/m, "")).toMatchInlineSnapshot(`
    "-# 🔔 build-watch · 1 open item
    Fixed 881.
    -# 📊 usage"
  `);
  const told = server.requests.map(newest).find((asked) => asked.includes("[app build-watch]"));
  expect(told).toContain("- 881: failed on main (new)");
}, 120_000);

it("a wake joins the turn that is running, and a restart in the middle asks again with a warning", async () => {
  const working = gate();
  let isBack = false;
  server = await openServer(async (request) => {
    const asked = newest(request);
    if (asked.includes("before a restart")) return { text: "It was done already." };
    if (!isBack && asked.includes('"tool_result"')) {
      working.open();
      await new Promise(() => {}); // it never gets to say anything
    }
    return { tool: "Bash", input: { command: "sleep 3", description: "Working" } };
  });
  const { id } = await server.mention("build it");
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("Working"), SOON);
  await installApp(id)("red", "881");
  await working.opened;
  // With the result of the command, in the same turn.
  const inTurn = JSON.stringify(server.requests.at(-1)!.messages.slice(-2));
  expect(inTurn).toContain("tool_result");
  expect(inTurn).toContain("[app build-watch]");
  expect(await server.shown(id)).toContain("-# 🔔 build-watch · 1 open item");
  expect(await server.shown(id)).not.toContain("steered");

  isBack = true;
  await server.restart();
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("It was done already."), SOON);
  expect((await server.shown(id)).match(/🔔/g)).toHaveLength(2);
}, 120_000);

it("/stop puts it on hold, also with nothing running, and Go on in /wakes brings it back", async () => {
  server = await openServer((request) => ({ text: newest(request).includes("[app build-watch]") ? "Looking at it." : "Hello." }));
  const { discord } = server;
  const { id } = await server.mention("hello");
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("📊"), SOON);
  const app = installApp(id);
  await app("red", "881");
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("Looking at it."), SOON);
  await vi.waitFor(async () => expect((await server!.shown(id)).match(/📊/g)).toHaveLength(2), SOON);

  const person = discord.thread(id).user(OPERATOR);
  await person.runSlashCommand({ name: "stop" });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("1 open item from apps on hold"), SOON);
  await person.sendMessage({ content: "thanks" }); // releases nothing
  expect(await app("red", "881")).toEqual({ "881": "held" });

  await person.runSlashCommand({ name: "wakes" });
  const overview = await discord.thread(id).waitForMessage({ timeout: 10_000, predicate: ({ content }) => content.includes("✋ on hold") });
  await person.selectMenu({ messageId: overview.id, customId: "wakes:goon", values: [`build-watch/b${id}`] });
  // Within a minute of the last wake it waits for more.
  await vi.waitFor(async () => expect(await app("red", "881")).toEqual({ "881": "waiting" }), SOON);
}, 120_000);

it.each(["stop", "interrupt", "clear", "stopall"])("/%s in the middle of a turn ends it, and the wake that waits for the running command", async (command) => {
  server = await openServer((request) => {
    // The newest one can be a note of the CLI.
    const asked = JSON.stringify(request.messages.slice(-2));
    if (asked.includes(": hello")) return { text: "Hello." };
    if (asked.includes("[app build-watch]")) return { text: "Working on what the app wants." };
    return asked.includes(": build it") ? { tool: "Bash", input: { command: `${process.execPath} -e "setTimeout(() => {}, 20000)"`, description: "Working" } } : { text: "Unexpected." };
  });
  const { discord } = server;
  const { id } = await server.mention("build it");
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("Working"), SOON);
  const app = installApp(id);
  await app("red", "881");
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("🔔"), SOON);

  const person = discord.thread(id).user(OPERATOR);
  await person.runSlashCommand({ name: command });
  const reply = command === "stopall" ? "Apps wake no agent any more" : "1 open item from apps on hold";
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain(reply), SOON);
  expect(await server.shown(id)).not.toContain("will still run");
  await new Promise((resolve) => setTimeout(resolve, 4_000)); // what was queued would run now
  expect(await server.shown(id)).not.toContain("Working on what the app wants.");
  expect(await app("red", "881")).toEqual({ "881": command === "stopall" ? "woken" : "held" });

  // The session still works for people.
  await person.sendMessage({ content: "hello" });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("Hello."), SOON);
}, 120_000);

it("an API that refuses everything uses no try, and the thread says why", async () => {
  vi.stubEnv("CLAUDE_CODE_MAX_RETRIES", "0");
  let isDown = false;
  server = await openServer(() => (isDown ? { refuse: 529 } : { text: "Hello." }));
  const { id } = await server.mention("hello");
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("📊"), SOON);
  isDown = true;
  const app = installApp(id);
  await app("red", "881");
  await vi.waitFor(async () => expect(await server!.shown(id)).toMatch(/529|Overloaded/), SOON);
  const { getList } = await import("../../src/interface/store.js");
  await vi.waitFor(() => expect(getList({ app: "build-watch", name: `b${id}` })).toMatchObject({ tries: 0, errors: 1, nextAt: expect.any(Number) }), SOON);
}, 120_000);
