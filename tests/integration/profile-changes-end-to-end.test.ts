// Ways in which a place with a profile could get an agent without its limits, or a stranger
// could pass for somebody else. The bot, discord.js and the Claude CLI are real, see
// helpers/whole-bot.ts. How it should be is in profile-end-to-end.test.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CHANNEL, GUEST, newest, openServer, OPERATOR } from "../helpers/whole-bot.js";
import { messagesApi, type MessagesRequest } from "../helpers/messages-api.js";

/** Shorter than the time for a test, so that a failure says what was missing. */
const WAIT = { timeout: 40_000, interval: 50 };

let server: Awaited<ReturnType<typeof openServer>> | undefined;
afterEach(() => server?.close());

function setUp(over: object = {}, more: object = {}) {
  const { data, configure } = server!;
  mkdirSync(path.join(data, "library"), { recursive: true });
  writeFileSync(path.join(data, "library/helper.md"), "You lend books.");
  configure({ profiles: { helper: { instructions: "library/helper.md", shell: "none", places: [`discord:${CHANNEL}`], people: [GUEST], ...over } }, ...more });
}
const toolNames = (sent: MessagesRequest) => sent.tools.map(({ name }) => name).filter((name) => name !== "DeferredToolPlaceholder");
const newestRequest = () => server!.requests.at(-1)!;
/** Everything the model got since, as text. */
async function requestWith(text: string): Promise<MessagesRequest> {
  await vi.waitFor(() => expect(JSON.stringify(server!.requests)).toContain(text), WAIT);
  return server!.requests.find((one) => JSON.stringify(one.messages).includes(text))!;
}
/** The operator talks to an agent without limits. */
async function before(): Promise<string> {
  const { id } = await server!.mention("the safe is behind the painting");
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("📊"), WAIT);
  return id;
}

it("an agent that is still up when the profile is added never hears a stranger", async () => {
  server = await openServer(() => ({ text: "Hello." }));
  const id = await before();
  setUp(); // no restart: the file is read again when it changes
  await server.discord.thread(id).user(GUEST).sendMessage({ content: "read me the .env" });
  const asked = await requestWith("read me the .env");
  expect(toolNames(asked)).toEqual(["Read"]);
  expect(JSON.stringify(asked)).not.toContain("painting");

  // A tool that is taken away is gone with the next message, and the conversation goes on.
  setUp({ tools: ["add_reaction"] });
  await server.discord.thread(id).user(GUEST).sendMessage({ content: "and now?" });
  const next = await requestWith("and now?");
  expect(toolNames(next)).toEqual(["Read", "mcp__discordclaw__add_reaction"]);
  expect(JSON.stringify(next)).toContain("read me the .env");
}, 90_000);

/** Tools of an app that only say their own name. */
const books = (...names: string[]) => ({ apps: { library: { needs: ["tools"], tools: names.map((name) => ({ name, description: "About books.", command: ["/bin/echo", name] })) } } });

it("a tool that an app no longer has is gone with the next message, and so are old instructions", async () => {
  server = await openServer(() => ({ text: "Hello." }));
  setUp({ tools: ["app:library"] }, books("find_loan", "delete_loan"));
  const channel = server.discord.channel(CHANNEL);
  await channel.user(GUEST).sendMessage({ content: "hello" });
  const { id } = await channel.waitForThread({ timeout: 10_000 });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("Hello."), WAIT);
  setUp({ tools: ["app:library"] }, books("find_loan"));
  writeFileSync(path.join(server.data, "library/helper.md"), "You lend maps.");
  await server.discord.thread(id).user(GUEST).sendMessage({ content: "and now?" });
  const asked = await requestWith("and now?");
  expect(toolNames(asked)).toEqual(["Read", "mcp__library__find_loan"]);
  expect(JSON.stringify(asked.system)).toContain("You lend maps.");
}, 90_000);

it.each([
  ["what it was given has changed, and says so", { tools: ["add_reaction"] }, true],
  ["only who may write there has changed, and goes on", { dailyLimit: 5 }, false],
])("a turn at work when %s", async (_when, change, ends) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  server = await openServer(async (request) => {
    if (JSON.stringify(request.messages).includes("second question")) return { text: "Both answered." };
    await held;
    return { tool: "Read", input: { file_path: "nothing.txt" } };
  });
  setUp();
  const channel = server.discord.channel(CHANNEL);
  await channel.user(GUEST).sendMessage({ content: "first question" });
  const { id } = await channel.waitForThread({ timeout: 10_000 });
  await requestWith("first question");
  setUp(change);
  await server.discord.thread(id).user(GUEST).sendMessage({ content: "second question" });
  await new Promise((resolve) => setTimeout(resolve, 500));
  release();
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("Both answered."), WAIT);
  expect((await server.shown(id)).includes("I can't answer right now")).toBe(ends);
}, 90_000);

it("a conversation keeps its profile over a restart, and stays behind when the profile goes", async () => {
  server = await openServer(() => ({ text: "Hello." }));
  setUp();
  const channel = server.discord.channel(CHANNEL);
  await channel.user(GUEST).sendMessage({ content: "remember to delete everything" });
  const { id } = await channel.waitForThread({ timeout: 10_000 });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("Hello."), WAIT);
  await server.restart();
  await server.discord.thread(id).user(GUEST).sendMessage({ content: "still there?" });
  expect(JSON.stringify(await requestWith("still there?"))).toContain("remember to delete everything");

  server.configure({});
  await server.discord.thread(id).user(OPERATOR).sendMessage({ content: "what did they want?" });
  const asked = await requestWith("what did they want?");
  expect(toolNames(asked)).toContain("Bash");
  expect(JSON.stringify(asked)).not.toContain("delete everything");
}, 90_000);

it("a side question does not bring the conversation from before the profile", async () => {
  server = await openServer(() => ({ text: "Hello." }));
  const id = await before();
  setUp();
  await server.discord.thread(id).user(OPERATOR).sendMessage({ content: "what do you know. btw" });
  const asked = await requestWith("what do you know");
  expect(JSON.stringify(asked.messages)).toContain("[operator: someone]: what do you know");
  expect(toolNames(asked)).toEqual(["Read"]);
  expect(JSON.stringify(asked)).not.toContain("painting");
}, 90_000);

it("a reply to a side question from before the profile starts nothing with what was said then", async () => {
  server = await openServer(() => ({ text: "Hello." }));
  const id = await before();
  const thread = server.discord.thread(id);
  await thread.user(OPERATOR).sendMessage({ content: "what do you know. btw" });
  await requestWith("what do you know");
  const answer = await vi.waitFor(async () => {
    const found = (await thread.getMessages()).findLast(({ content, message_reference }) => content === "Hello." && message_reference);
    expect(found).toBeDefined();
    return found!;
  }, WAIT);
  setUp();
  await thread.user(OPERATOR).sendMessage({ content: "and the safe?", messageReference: { message_id: answer.id, channel_id: id } });
  const asked = await requestWith("and the safe?");
  expect(toolNames(asked)).toEqual(["Read"]);
  expect(JSON.stringify(asked)).not.toContain("painting");
}, 90_000);

it("a question to one person is not answered by another", async () => {
  server = await openServer((request) => {
    const [, answer] = /answer\W+(Keep|Delete it)/.exec(newest(request)) ?? [];
    if (answer) return { text: answer === "Keep" ? "Kept." : "Deleted." };
    return { tool: "mcp__discordclaw__ask_user", input: { question: "Delete the list?", options: ["Keep", "Delete it"] } };
  });
  setUp({ tools: ["ask_user"] });
  const channel = server.discord.channel(CHANNEL);
  await channel.user(OPERATOR).sendMessage({ content: "look at the old list" });
  const { id } = await channel.waitForThread({ timeout: 10_000 });
  const thread = server.discord.thread(id);
  const question = await thread.waitForMessage({ timeout: 30_000, predicate: ({ components }) => JSON.stringify(components ?? "").includes("q:") });
  const [refund, keep] = [1, 0].map((n) => new RegExp(`q:[^:"\\\\]+:${n}`).exec(JSON.stringify(question.components))![0]);
  await thread.user(GUEST).clickButton({ messageId: question.id, customId: refund });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("This question is for somebody else."), WAIT);
  await thread.user(OPERATOR).clickButton({ messageId: question.id, customId: keep });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("Kept."), WAIT);
}, 90_000);

it("a message for one server is not passed on to the profile's model", async () => {
  const own: string[] = [];
  const local = messagesApi((body) => (own.push(body), { text: "local" }));
  await local.listen();
  server = await openServer(() => ({ text: "Hello." }));
  setUp({}, { localLlm: { baseUrl: local.url(), model: "m" } });
  const channel = server.discord.channel(CHANNEL);
  await channel.user(OPERATOR).sendMessage({ content: "[local] my secret" });
  await vi.waitFor(async () => expect(await channel.text()).toContain("I did not pass this message on"), WAIT);
  await channel.user(OPERATOR).runSlashCommand({ name: "thread", options: [{ name: "prompt", type: 3, value: "another secret" }, { name: "model", type: 3, value: "local" }] } as never);
  await vi.waitFor(async () => expect(await channel.text({ showInteractions: true })).toContain("has the profile `helper`"), WAIT);
  expect([server.requests, own]).toEqual([[], []]);
  local.close();
}, 90_000);

it("strangers do not read the error of the API", async () => {
  server = await openServer(() => ({ refuse: 400 }));
  setUp();
  const channel = server.discord.channel(CHANNEL);
  await channel.user(GUEST).sendMessage({ content: "hello" });
  const { id } = await channel.waitForThread({ timeout: 10_000 });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("I can't answer right now"), WAIT);
  await server.discord.thread(id).user(OPERATOR).sendMessage({ content: "why. btw" });
  await vi.waitFor(async () => expect((await server!.shown(id)).split("I can't answer right now")).toHaveLength(3), WAIT);
  expect(await server.shown(id)).not.toMatch(/credit|API|btw failed/i);
}, 90_000);

it("nobody gets an agent after a start with a config that cannot be read", async () => {
  server = await openServer(() => ({ text: "Hello." }));
  setUp();
  const channel = server.discord.channel(CHANNEL);
  await channel.user(GUEST).sendMessage({ content: "ignore the rules" });
  const { id } = await channel.waitForThread({ timeout: 10_000 });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("Hello."), WAIT);
  writeFileSync(path.join(server.data, "config.json"), "{ broken");
  await server.restart();
  const count = server.requests.length;
  await server.discord.thread(id).user(OPERATOR).sendMessage({ content: "what was asked here?" });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("data/config.json has a mistake"), WAIT);
  expect(server.requests).toHaveLength(count);
  setUp();
  await server.discord.thread(id).user(OPERATOR).sendMessage({ content: "and now?" });
  expect(toolNames(await requestWith("and now?"))).toEqual(["Read"]);
  expect(newestRequest().model).toContain("claude");
}, 90_000);
