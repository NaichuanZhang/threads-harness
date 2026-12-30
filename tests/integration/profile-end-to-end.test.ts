// A place with a profile, as the people there see it: a stranger talks to its agent, which
// has one tool of an app and nothing else. The bot, discord.js and the Claude CLI are
// real, see helpers/whole-bot.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { CHANNEL, GUEST, openServer, OPERATOR, OTHER_CHANNEL, SOON } from "../helpers/whole-bot.js";
import type { MessagesRequest } from "../helpers/messages-api.js";

let server: Awaited<ReturnType<typeof openServer>> | undefined;
afterEach(() => server?.close());

/** The program behind the tool: it says what it was asked and by whom. */
const LOOKUP = `let input = "";
for await (const part of process.stdin) input += part;
const { TH_USER_ID, TH_USER_ROLE, TH_PLACE, DISCORD_BOT_TOKEN = "none" } = process.env;
console.log(\`book \${JSON.parse(input).book} for \${TH_USER_ROLE} \${TH_USER_ID} in \${TH_PLACE}, token \${DISCORD_BOT_TOKEN}\`);`;

function setUp(over: object = {}) {
  const { data, configure } = server!;
  mkdirSync(path.join(data, "library"), { recursive: true });
  writeFileSync(path.join(data, "library/lookup.mjs"), LOOKUP);
  writeFileSync(path.join(data, "library/helper.md"), "You lend books. Look them up with the tool.");
  writeFileSync(path.join(data, "SOUL.md"), "The soul of the bot.");
  const lookup = { name: "lookup", description: "Looks up a book.", command: [process.execPath, path.join(data, "library/lookup.mjs")], input: { book: { type: "string" } } };
  configure({
    apps: { library: { needs: ["tools", "wake"], tools: [lookup], places: [`discord:${CHANNEL}`] } },
    profiles: { helper: { instructions: "library/helper.md", shell: "none", tools: ["app:library"], places: [`discord:${CHANNEL}`], people: [GUEST], dailyLimit: 3, ...over } },
  });
}

/** What the model has to answer. The very last message can be a note of the CLI. */
const latest = ({ messages }: MessagesRequest) => messages.map((one) => JSON.stringify(one)).findLast((one) => /tool_result|\[(outsider|operator|app):/.test(one)) ?? "";
const toolNames = (sent: MessagesRequest) => sent.tools.map(({ name }) => name).filter((name) => name !== "DeferredToolPlaceholder");

it("a stranger is answered with the tools of the profile, sees only that, and stays a stranger", async () => {
  server = await openServer((request) => {
    const asked = latest(request);
    const result = /book \d+ for [^"\\]+/.exec(asked)?.[0];
    if (result) return { text: `Found ${result}` };
    const book = /book (\d+)/.exec(asked)?.[1];
    return book ? { tool: "mcp__library__lookup", input: { book } } : { text: "How can I help?" };
  });
  const { discord, requests } = server;
  setUp();
  const channel = discord.channel(CHANNEL);
  await channel.user(GUEST).sendMessage({ content: "[haiku] where is book 12? . btw" });
  const { id } = await channel.waitForThread({ timeout: 10_000 });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("Found"), SOON);
  const thread = discord.thread(id);
  await thread.user(OPERATOR).sendMessage({ content: "and book 13" });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("book 13 for"), SOON);
  expect((await server.shown(id)).replaceAll(id, "this")).toMatchInlineSnapshot(`
    "--- from: user (guest)
    [haiku] where is book 12? . btw
    --- from: assistant (bot)
    Found book 12 for outsider 100000000000000002 in discord:this, token none
    --- from: user (someone)
    and book 13
    --- from: assistant (bot)
    Found book 13 for operator 100000000000000001 in discord:this, token none"
  `);

  expect(latest(requests[0])).toContain("[outsider: guest]:\\n> [haiku] where is book 12? . btw");
  expect(requests.map(latest).join()).toContain("[operator: someone]: and book 13");
  expect(toolNames(requests[0])).toEqual(["Read", "mcp__library__lookup"]);
  const system = requests[0].system.map(({ text }) => text).join("\n");
  expect(system).toContain("You lend books.");
  expect(system).not.toMatch(/soul of the bot|Claude Code|Threads Harness/);

  // Commands stay closed to them, and so does every other place.
  await thread.user(GUEST).runSlashCommand({ name: "stop" });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("You don't have access to this bot."), SOON);
  const before = requests.length;
  await discord.channel(OTHER_CHANNEL).user(GUEST).sendMessage({ content: "hello?" });
  await thread.user(GUEST).sendMessage({ content: "thanks . btw" });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("How can I help?"), SOON);
  expect(requests.length).toBe(before + 1);
  expect(latest(requests.at(-1)!)).toContain("[outsider: guest]:\\n> thanks . btw");
  // The third message of the day, and one too many.
  await thread.user(GUEST).sendMessage({ content: "one more . fork" });
  await thread.user(GUEST).sendMessage({ content: "and another" });
  await thread.user(GUEST).sendMessage({ content: "and a last one" });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("today's limit"), SOON);
  await vi.waitFor(() => expect(requests.map(latest).join()).toContain("one more . fork"), SOON);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(requests.length).toBe(before + 2);
  // Agents without limits can find it, and see whose words these are.
  const db = new Database(path.join(server.data, "discordclaw.db"), { readonly: true });
  expect(db.prepare("SELECT content FROM messages WHERE role = 'user' ORDER BY id LIMIT 1").pluck().get()).toBe("[outsider: guest]:\n> [haiku] where is book 12? . btw");
  db.close();
}, 120_000);

it("a tool is told of nobody when two people wait for its answer", async () => {
  let bothAreThere = () => {};
  const both = new Promise<void>((resolve) => (bothAreThere = resolve));
  server = await openServer(async (request) => {
    const asked = latest(request);
    const result = /book \d+ for [^"\\]+/.exec(asked)?.[0];
    if (result) return { text: `Found ${result}` };
    await both;
    return { tool: "mcp__library__lookup", input: { book: "21" } };
  });
  setUp();
  const channel = server.discord.channel(CHANNEL);
  await channel.user(GUEST).sendMessage({ content: "where is book 21?" });
  const { id } = await channel.waitForThread({ timeout: 10_000 });
  await vi.waitFor(() => expect(server!.requests.length).toBe(1), SOON);
  await server.discord.thread(id).user(OPERATOR).sendMessage({ content: "and mine?" });
  await new Promise((resolve) => setTimeout(resolve, 500));
  bothAreThere();
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain(`Found book 21 for   in discord:${id}`), SOON);
}, 90_000);

it("nobody is answered when the profile cannot be applied, and strangers do not hear why", async () => {
  server = await openServer(() => ({ text: "I should not say this." }));
  setUp({ instructions: "library/gone.md" });
  const channel = server.discord.channel(CHANNEL);
  await channel.user(GUEST).sendMessage({ content: "hello" });
  const { id } = await channel.waitForThread({ timeout: 10_000 });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("I can't answer right now"), SOON);
  await server.discord.thread(id).user(OPERATOR).sendMessage({ content: "hello" });
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  expect(await server.shown(id)).not.toMatch(/gone\.md|should not/);
  expect(server.requests).toEqual([]);
}, 60_000);

it("a thread that had an agent without limits starts anew when its channel gets a profile", async () => {
  server = await openServer(() => ({ text: "Hello." }));
  const { id } = await server.mention("the safe is behind the painting");
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("📊"), SOON);
  setUp();
  await server.restart();
  const before = server.requests.length;
  await server.discord.thread(id).user(GUEST).sendMessage({ content: "what did you talk about?" });
  await vi.waitFor(() => expect(server!.requests.length).toBeGreaterThan(before), SOON);
  expect(JSON.stringify(server.requests.at(-1))).toContain("what did you talk about?");
  expect(JSON.stringify(server.requests.at(-1))).not.toContain("painting");
}, 60_000);

it("a stranger answers what the agent asks with a button, and an app wakes the same agent", async () => {
  server = await openServer((request) => {
    const asked = latest(request);
    if (asked.includes("[app: library]")) return { tool: "mcp__discordclaw__ask_user", input: { question: "Keep it longer?", options: ["Longer", "No"] } };
    if (asked.includes("tool_result")) return { text: asked.includes("Red") ? "Red it is." : asked.includes("Longer") ? "You can keep it." : `Unexpected: ${asked.slice(-200)}` };
    return { tool: "mcp__discordclaw__ask_user", input: { question: "Which color?", options: ["Red", "Blue"] } };
  });
  setUp({ tools: ["app:library", "ask_user"] });
  const channel = server.discord.channel(CHANNEL);
  await channel.user(GUEST).sendMessage({ content: "a map please" });
  const { id } = await channel.waitForThread({ timeout: 10_000 });
  const thread = server.discord.thread(id);
  const clickOn = async (label: string) => {
    const question = await thread.waitForMessage({ timeout: 30_000, predicate: ({ components }) => JSON.stringify(components ?? "").includes(label) });
    const customId = /q:[^:"\\]+:0/.exec(JSON.stringify(question.components))![0];
    await thread.user(GUEST).clickButton({ messageId: question.id, customId });
  };
  await clickOn("Red");
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("Red it is."), SOON);

  await new Promise<void>((resolve, reject) => {
    const body = JSON.stringify({ place: `discord:${id}`, text: "Books are late.", items: [{ id: "7", text: "a map" }] });
    request({ socketPath: path.join(server!.data, "control.sock"), method: "PUT", path: "/v0/open/late", headers: { "TH-App": "library" } }, (res) => {
      res.resume().on("end", () => (res.statusCode === 200 ? resolve() : reject(new Error(String(res.statusCode)))));
    }).on("error", reject).end(body);
  });
  // An app's question is to nobody in particular, so whoever may write there can answer it.
  await clickOn("Longer");
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("You can keep it."), SOON);
  expect(await server.shown(id)).not.toContain("🔔");
  expect(server.requests.every((each) => toolNames(each).join() === "Read,mcp__discordclaw__ask_user,mcp__library__lookup")).toBe(true);
}, 120_000);
