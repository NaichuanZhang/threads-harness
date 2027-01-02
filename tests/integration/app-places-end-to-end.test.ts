// An app says over the socket where it works and what belongs together, while agents are there.
// The bot, discord.js and the Claude CLI are real, see helpers/whole-bot.ts. The rules one by
// one are in app-places.test.ts.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CHANNEL, GUEST, newest, openServer, OPERATOR } from "../helpers/whole-bot.js";
import type { MessagesRequest } from "../helpers/messages-api.js";

const WAIT = { timeout: 40_000, interval: 50 };

let server: Awaited<ReturnType<typeof openServer>> | undefined;
afterEach(() => server?.close());

function ask(method: string, address: string, body?: object): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    request({ socketPath: path.join(server!.data, "control.sock"), method, path: `/v0/${address}`, headers: { "TH-App": "inbox" } }, async (res) => {
      let text = "";
      for await (const part of res) text += part;
      resolve({ status: res.statusCode!, body: JSON.parse(text) });
    }).on("error", reject).end(body && JSON.stringify(body));
  });
}
const keep = async (kept: object) => expect(await ask("PUT", "places", { places: [], contexts: {}, answers: {}, ...kept })).toMatchObject({ status: 200 });

/** The agent looks into the memory when it is asked for the code, and says what it found. */
const looksUp = (sent: MessagesRequest) => {
  const last = newest(sent);
  if (last.includes("tool_result")) return { text: `Found: ${["open sesame", "swordfish"].filter((code) => last.includes(code)).join(" and ") || "nothing"}` };
  if (last.includes("the code")) return { tool: "mcp__discordclaw__memory_search", input: { query: "code" } };
  if (last.includes("where are we")) return { tool: "Bash", input: { command: 'echo "$TH_PLACE in ${TH_CONTEXT:-nothing}"', description: "Look" } };
  return { text: "Noted." };
};

async function open(answer: Parameters<typeof openServer>[0] = looksUp): Promise<string> {
  server = await openServer(answer);
  server.configure({ apps: { inbox: { needs: ["wake", "chat", "places"] } } });
  const memory = path.join(server.data, "memory");
  mkdirSync(path.join(memory, "contexts", "red"), { recursive: true });
  writeFileSync(path.join(memory, "everybody.md"), "The code of the office is open sesame");
  writeFileSync(path.join(memory, "contexts", "red", "red.md"), "The code of red is swordfish");
  const { id } = await server.mention("my name is Robin");
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("📊"), WAIT);
  return id;
}
const say = (id: string, content: string) => server!.discord.thread(id).user(OPERATOR).sendMessage({ content });
/** Once its agent has finished: what is said before that joins the turn, and then nothing new counts yet. */
async function sayAfter(id: string, content: string): Promise<void> {
  const { isSdkSessionBusy } = await import("../../src/sdk/index.js");
  await vi.waitFor(() => expect(isSdkSessionBusy(id)).toBe(false), WAIT);
  await say(id, content);
}
const shows = (id: string, text: string) => vi.waitFor(async () => expect(await server!.shown(id)).toContain(text), WAIT);
const lastSystem = () => JSON.stringify(server!.requests.at(-1)!.system);

it("an agent that is there goes by a new context with the next message, and remembers the conversation", async () => {
  const id = await open();
  expect(lastSystem()).not.toContain("## Kept apart");

  // On its own first, where its agent writes something down.
  await keep({ contexts: { fresh: { places: [`discord:${CHANNEL}`], threadsApart: true } } });
  await sayAfter(id, "what is the code?");
  await shows(id, "Found: nothing");
  expect(lastSystem()).toContain(`memory/contexts/fresh.${id}/`);
  const own = path.join(server!.data, "memory", "contexts", `fresh.${id}`);
  mkdirSync(own, { recursive: true });
  writeFileSync(path.join(own, "notes.md"), "Robin likes blue");

  await keep({ contexts: { fresh: { places: [`discord:${CHANNEL}`], threadsApart: true }, red: { places: [`discord:${id}`] } } });
  await sayAfter(id, "and what is the code now?");
  await shows(id, "Found: swordfish");
  expect(lastSystem()).toContain("memory/contexts/red/");
  expect(JSON.stringify(server!.requests.at(-1)!.messages)).toContain("my name is Robin");
  expect(readdirSync(path.join(server!.data, "memory", "contexts", "red")).sort()).toEqual([`notes-${id}.md`, "red.md"]);

  await say(id, "where are we?");
  await vi.waitFor(() => expect(newest(server!.requests.at(-1)!)).toContain(`discord:${id} in red`), WAIT);
}, 120_000);

it("one that works is not cut off, but finds only what it may find now", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const id = await open(async (sent) => {
    if (newest(sent).includes("the code")) await held;
    return looksUp(sent);
  });
  await say(id, "what is the code?");
  await vi.waitFor(() => expect(newest(server!.requests.at(-1)!)).toContain("the code"), WAIT);
  await keep({ contexts: { red: { places: [`discord:${id}`] } } });
  await say(id, "and say it loud"); // would end an agent that waits
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  release();
  await shows(id, "Found: swordfish");
}, 90_000);

it("answers nobody where the app sees to it, and the app still wakes the agent there", async () => {
  const id = await open();
  await keep({ places: [`discord:${id}`], answers: { [`discord:${id}`]: "never" } });
  const count = server!.requests.length;
  await say(id, `<@${server!.discord.botUserId}> hello?`);
  expect(await ask("PUT", "open/mail", { place: `discord:${id}`, text: "There is mail.", items: [{ id: "1", text: "a letter" }] })).toMatchObject({ status: 200 });
  await vi.waitFor(() => expect(server!.requests.length).toBeGreaterThan(count), WAIT);
  const since = JSON.stringify(server!.requests.slice(count).map(newest));
  expect(since).toContain("There is mail.");
  expect(since).not.toContain("hello?");
}, 90_000);

it("the agent that follows asks whoever the one before was talking to, also when an app wakes it", async () => {
  server = await openServer((sent) =>
    newest(sent).includes("There is mail") ? { tool: "mcp__discordclaw__ask_user", input: { question: "Open it?", options: ["Yes", "No"] } } : { text: "Hello." });
  server.configure({ discord: { allowedUserIds: [GUEST] }, apps: { inbox: { needs: ["wake", "places"] } } });
  const channel = server.discord.channel(CHANNEL);
  await channel.user(GUEST).sendMessage({ content: "hi" });
  const { id } = await channel.waitForThread({ timeout: 10_000 });
  await shows(id, "📊");
  await keep({ places: [`discord:${id}`], contexts: { red: { places: [`discord:${id}`] } } });
  expect(await ask("PUT", "open/mail", { place: `discord:${id}`, text: "There is mail.", items: [{ id: "1", text: "a letter" }] })).toMatchObject({ status: 200 });
  const question = await server.discord.thread(id).waitForMessage({ timeout: 30_000, predicate: ({ components }) => JSON.stringify(components ?? "").includes("q:") });
  expect(lastSystem()).toContain("memory/contexts/red/");
  expect(JSON.stringify(question)).toContain(`<@${GUEST}>`);
}, 90_000);

it("a side question goes by the new context when it is taken up again", async () => {
  const id = await open();
  const thread = server!.discord.thread(id);
  await say(id, "what is the code? btw");
  const answer = await vi.waitFor(async () => {
    const found = (await thread.getMessages()).findLast(({ content }) => content.startsWith("Found:"));
    expect(found).toBeDefined();
    return found!;
  }, WAIT);
  const { answeringCount } = await import("../../src/sdk/btw.js");
  await vi.waitFor(() => expect(answeringCount(id)).toBe(0), WAIT); // else the next one joins its turn
  await keep({ contexts: { red: { places: [`discord:${id}`] } } });
  await thread.user(OPERATOR).sendMessage({ content: "and what is the code now?", messageReference: { message_id: answer.id, channel_id: id } });
  await shows(id, "Found: swordfish");
  expect(lastSystem()).toContain("memory/contexts/red/");
}, 90_000);

it("tells the operator's own MCP servers too where they are", async () => {
  server = await openServer(() => ({ text: "Hello." }));
  const seen = path.join(server.data, "seen.txt");
  const program = `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.env.TH_PLACE + " " + process.env.TH_CONTEXT)`;
  server.configure({ mcpServers: { notes: { command: process.execPath, args: ["-e", program] } } });
  const { id } = await server.mention("hello");
  await vi.waitFor(() => expect(readFileSync(seen, "utf8")).toBe(`discord:${id} undefined`), WAIT);
}, 90_000);

it("counts after a restart for the first message already", async () => {
  const id = await open();
  await keep({ contexts: { red: { places: [`discord:${id}`] } } });
  await server!.restart();
  await say(id, "what is the code?");
  await shows(id, "Found: swordfish");
}, 90_000);
