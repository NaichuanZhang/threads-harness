// An app takes part in a thread: it follows what a person and an agent do there, posts,
// and asks with buttons. The bot, discord.js and the Claude CLI are real, see
// helpers/whole-bot.ts. The app that asks is the example of docs/interface.md.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CHANNEL, GUEST, openServer, OPERATOR, SOON } from "../helpers/whole-bot.js";

let server: Awaited<ReturnType<typeof openServer>> | undefined;
afterEach(() => server?.close());

const EXAMPLE = [...readFileSync("docs/interface.md", "utf8").matchAll(/```js\n(.*?)```/gs)].map(([, code]) => code).find((code) => code.includes("deploys"))!;

const allow = () => server!.configure({ apps: { deploys: { needs: ["chat"], places: [`discord:${CHANNEL}`] } } });

function bot(method: string, address: string, body?: object): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const headers = { "TH-App": "deploys" };
    request({ socketPath: path.join(server!.data, "control.sock"), method, path: `/v0/${address}`, headers }, async (res) => {
      let text = "";
      for await (const part of res) text += part;
      resolve({ status: res.statusCode!, body: JSON.parse(text) });
    }).on("error", reject).end(body && JSON.stringify(body));
  });
}

const said = ({ type, by, how, message }: any): string =>
  message
    ? `${type} ${message.author.role}: ${message.text.replace(/^-# (📊|🟣|🔵).*$/s, "$1")}${message.sentBy ? ` (${message.sentBy.id})` : ""}`
    : [type, by?.kind, how].filter(Boolean).join(" ");

/** Everything since, once `last` has come. */
async function until(cursor: string, last: string): Promise<{ events: any[]; cursor: string }> {
  const all: any[] = [];
  while (!all.length || !said(all.at(-1)).startsWith(last)) {
    const { body } = await bot("GET", `events?after=${cursor}&wait=30&limit=1`);
    all.push(...body.events);
    cursor = body.cursor;
  }
  return { events: all, cursor };
}

it("follows a conversation, also over a restart", async () => {
  server = await openServer(() => ({ text: "It is out." }));
  allow();
  const start = (await bot("GET", "events")).body.cursor;
  const { id } = await server.mention("is it out yet?");
  const turn = await until(start, "message.new self: 📊");
  const isMessage = ({ message }: any) => message !== undefined;
  expect(turn.events.filter(isMessage).map(said)).toEqual([
    `message.new operator: <@${server.discord.botUserId}> is it out yet?`, "message.new self: 🔵", "message.new self: It is out.", "message.new self: 📊",
  ]);
  expect(turn.events.filter((event) => !isMessage(event)).map(said)).toEqual(["turn.started person", "used", "turn.ended person done"]);
  expect(turn.events.find(({ type }) => type === "turn.started")).toMatchObject({ place: `discord:${id}`, parent: `discord:${CHANNEL}`, by: { kind: "person", id: OPERATOR } });
  expect(turn.events.find(({ type }) => type === "used")).toMatchObject({ model: expect.stringContaining("claude"), costUsd: expect.any(Number), inputTokens: expect.any(Number) });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("📊"), SOON);
  expect((await bot("GET", `places/discord:${id}`)).body).toMatchObject({ kind: "thread", parent: `discord:${CHANNEL}`, agent: { state: "idle", model: expect.stringContaining("claude") } });

  await server.restart();
  const { events } = await until(turn.cursor, "gap");
  expect(events.map(said)).toEqual(["gap"]);
  expect((await bot("GET", `places/discord:${id}`)).body.agent).toEqual({ state: "none" });
  const { messages } = (await bot("GET", `places/discord:${id}/messages`)).body;
  expect(messages.map(({ text }: any) => text)).toContain("It is out.");
}, 120_000);

it("posts, changes what it posted, and opens a thread in which the bot then answers", async () => {
  server = await openServer(() => ({ text: "I can help." }));
  allow();
  const { cursor } = (await bot("GET", "events")).body;
  const message = { place: `discord:${CHANNEL}`, text: "Version 1.4 is ready.", thread: "Version 1.4" };
  const first = await bot("PUT", "messages/v1.4", message);
  expect(first).toMatchObject({ status: 200, body: { state: "sent" } });
  expect(await bot("PUT", "messages/v1.4", message)).toEqual(first);
  await bot("PUT", "messages/v1.4", { ...message, text: "Version 1.4 is out." });
  expect(await server.discord.channel(CHANNEL).text()).toContain("Version 1.4 is out.");
  expect((await until(cursor, "message.new")).events.map(said)).toEqual(["message.new self: Version 1.4 is ready. (v1.4)"]);

  const id = first.body.thread.replace("discord:", "");
  await server.discord.thread(id).user(OPERATOR).sendMessage({ content: "can you help?" });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("I can help."), SOON);
}, 120_000);

it("opens a thread with notes for its agent, and keeps it open", async () => {
  server = await openServer(({ system, messages }) => ({ text: JSON.stringify([system, messages]).includes("The order is a red kite") ? "A red kite." : "No idea." }));
  server.configure({ apps: { deploys: { needs: ["wake", "chat", "places"], places: [`discord:${CHANNEL}`] } } });
  const { body } = await bot("PUT", "threads/order-5", { place: `discord:${CHANNEL}`, name: "Order 5", notes: "The order is a red kite.", people: [OPERATOR] });
  const id = body.thread.replace("discord:", "");
  await server.discord.thread(id).user(OPERATOR).sendMessage({ content: "what is the order?" });
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("A red kite."), SOON);

  expect((await bot("PUT", `places/${body.thread}/name`, { name: "Order 5, sent" })).status).toBe(200);
  await bot("PUT", "places", { places: [], contexts: {}, answers: {}, keepOpen: [body.thread] });
  await fetch(`${server.discord.restUrl}/channels/${id}`, {
    method: "PATCH", headers: { authorization: `Bot ${server.discord.botToken}`, "content-type": "application/json" }, body: JSON.stringify({ archived: true }),
  });
  await vi.waitFor(async () => expect(await server!.discord.prisma.channel.findUnique({ where: { id } })).toMatchObject({ archived: false, name: "Order 5, sent" }), SOON);
  expect((await bot("GET", `servers/discord:${server.discord.guildId}/threads`)).body.threads).toMatchObject([{ place: body.thread, name: "Order 5, sent" }]);
}, 120_000);

it.each([["yes", 0, "Deploying."], ["no", 1, "Not deployed."]])("the example of the docs asks, and %s ends it with %i", async (choice, code, reply) => {
  server = await openServer(() => ({ text: "Hello." }));
  allow();
  const script = path.join(server.data, "ask.mjs");
  writeFileSync(script, EXAMPLE.replace("/path/to/threads-harness/data/control.sock", path.join(server.data, "control.sock")).replace("discord:100000000000000001", `discord:${CHANNEL}`));
  const app = spawn(process.execPath, [script, "1.4"], { stdio: ["ignore", "inherit", "inherit"] });
  const ended = new Promise((resolve) => app.on("exit", resolve));

  const channel = server.discord.channel(CHANNEL);
  const asked = await channel.waitForMessage({ timeout: 10_000, predicate: ({ content }) => content.includes("Deploy it?") });
  const customId = `app:1:${choice}`;
  const refused = await channel.user(GUEST).clickButton({ messageId: asked.id, customId });
  await vi.waitFor(async () => expect(await channel.text({ showInteractions: true })).toContain("This is not for you."), SOON);
  expect(refused).toBeDefined();
  await channel.user(OPERATOR).clickButton({ messageId: asked.id, customId });
  expect(await ended).toBe(code);
  await vi.waitFor(async () => expect(await channel.text()).toContain(reply), SOON);
  // Nothing on it works any more.
  const { components } = JSON.parse(JSON.stringify((await channel.getMessages()).find(({ id }) => id === asked.id)));
  expect(components[0].components.map((one: any) => one.disabled)).toEqual([true, true]);
}, 60_000);
