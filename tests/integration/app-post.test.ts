// What really goes to Discord when an app posts: discord.js is real, and the server it
// talks to can lose its answers. The rules above that are in app-send.test.ts.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { ChannelType } from "discord.js";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createClient } from "../../src/bot/client.js";
import { posterFor } from "../../src/interface/post.js";

const asked: string[] = [];
let bodies: any[] = [];
/** The status of each answer. After that everything goes well. */
let answers: number[] = [];
let delay = 0;
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", async () => {
    await new Promise((resolve) => setTimeout(resolve, delay));
    asked.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    bodies.push(req.headers["content-type"]?.includes("json") ? JSON.parse(body) : body);
    const status = answers.shift() ?? 200;
    res.writeHead(status, { "content-type": "application/json", ...(status === 429 ? { "retry-after": "600", "x-ratelimit-scope": "shared" } : {}) });
    res.end(JSON.stringify(status === 400 ? { code: 50083, message: "Thread is archived" } : { id: "100000000000000077" }));
  });
});

let discord: ReturnType<typeof posterFor>;
const channelOf = (type: ChannelType) => ({ id: "100000000000000050", type, client: discordClient });
let discordClient: ReturnType<typeof createClient>;

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  discordClient = createClient({ restUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  discordClient.token = "fake";
  discordClient.rest.setToken("fake");
  discord = posterFor(discordClient);
});
afterAll(() => void server.close());
beforeEach(() => {
  asked.length = 0;
  bodies = [];
  answers = [];
  delay = 0;
});

it("posts a message with its nonce, so that Discord knows it again", async () => {
  expect(await discord.post(channelOf(ChannelType.GuildText), { content: "Hi", nonce: "abc", enforceNonce: true, components: [{ type: 1, components: [{ type: 2, custom_id: "app:1:yes", label: "Yes", style: 3 }] }] }, undefined)).toEqual({ id: "100000000000000077", channelId: "100000000000000050" });
  expect(asked).toEqual(["POST /v10/channels/100000000000000050/messages Bot fake"]);
  expect(bodies[0]).toMatchObject({ content: "Hi", nonce: "abc", enforce_nonce: true, components: [{ components: [{ custom_id: "app:1:yes", label: "Yes" }] }] });
});

it("posts in a forum, with files", async () => {
  expect(await discord.post(channelOf(ChannelType.GuildForum), { content: "Hi", files: [{ attachment: Buffer.from("a plan"), name: "plan.txt" }] }, "Order 5")).toEqual({ id: "100000000000000077", channelId: "100000000000000077" });
  expect(asked[0]).toContain("POST /v10/channels/100000000000000050/threads");
  expect(bodies[0]).toMatch(/"name":"Order 5"/);
  expect(bodies[0]).toMatch(/filename="plan.txt"[\s\S]*a plan/);
});

it("gives a big file the time that it needs", async () => {
  const { options } = discordClient.rest;
  const usual = options.timeout;
  Object.assign(options, { timeout: 300 });
  delay = 600;
  try {
    const slow = posterFor(discordClient);
    await expect(slow.post(channelOf(ChannelType.GuildText), { content: "Hi" }, undefined)).rejects.toThrow(/abort/i);
    const files = [{ attachment: Buffer.alloc(200 * 1024), name: "film.mp4" }];
    expect(await slow.post(channelOf(ChannelType.GuildText), { content: "Hi", files }, undefined)).toMatchObject({ id: "100000000000000077" });
  } finally {
    Object.assign(options, { timeout: usual });
  }
});

it.each([ChannelType.GuildText, ChannelType.GuildForum])("sends it once when the answer is lost, and says so (%i)", async (type) => {
  answers = [502, 502];
  await expect(discord.post(channelOf(type), { content: "Pay" }, "Order 5")).rejects.toMatchObject({ status: 502 });
  expect(asked).toHaveLength(1);
});

it("may repeat a change, because that comes to the same", async () => {
  answers = [502];
  await discord.edit(channelOf(ChannelType.GuildText), { id: "100000000000000077", channelId: "100000000000000051" }, { content: "Paid", components: [] });
  expect(asked).toEqual(Array(2).fill("PATCH /v10/channels/100000000000000051/messages/100000000000000077 Bot fake"));
  expect(bodies[1]).toMatchObject({ content: "Paid", components: [] });
});

it("opens a thread that stays for a week, and asks once", async () => {
  expect(await discord.makeThread(channelOf(ChannelType.GuildText), "Order 5")).toEqual({ id: "100000000000000077" });
  expect(asked).toEqual(["POST /v10/channels/100000000000000050/threads Bot fake"]);
  expect(bodies[0]).toEqual({ name: "Order 5", type: ChannelType.PublicThread, auto_archive_duration: 10080 });
  answers = [502];
  await expect(discord.makeThread(channelOf(ChannelType.GuildAnnouncement), "Order 6")).rejects.toMatchObject({ status: 502 });
  expect(asked).toHaveLength(2);
  expect(bodies[1].type).toBe(ChannelType.AnnouncementThread);
});

it("makes a text channel, and asks once", async () => {
  expect(await discord.makeChannel("100000000000000060", { name: "orders", categoryId: "100000000000000061" })).toEqual({ id: "100000000000000077" });
  expect(asked).toEqual(["POST /v10/guilds/100000000000000060/channels Bot fake"]);
  expect(bodies[0]).toEqual({ name: "orders", type: ChannelType.GuildText, parent_id: "100000000000000061" });
  answers = [502];
  await expect(discord.makeChannel("100000000000000060", { name: "orders" })).rejects.toMatchObject({ status: 502 });
  expect(asked).toHaveLength(2);
});

it("does not wait ten minutes for another name", async () => {
  await discord.rename("100000000000000051", "Order 5");
  expect(asked).toEqual(["PATCH /v10/channels/100000000000000051 Bot fake"]);
  expect(bodies[0]).toEqual({ name: "Order 5" });
  answers = [400];
  await discord.rename("100000000000000051", "Order 5, paid"); // a closed one is opened with it
  expect(bodies.at(-1)).toEqual({ name: "Order 5, paid", archived: false });
  answers = [429];
  await expect(discord.rename("100000000000000051", "Order 6")).rejects.toHaveProperty("retryAfter");
});
