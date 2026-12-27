// A task given in a voice call, with the whole bot at work, see helpers/whole-bot.ts.
// Only the call itself is missing (voice-call.test.ts): the voice model's tool calls are made here.
import { afterEach, expect, it, vi } from "vitest";
import { newest, openServer, OPERATOR, SOON } from "../helpers/whole-bot.js";

let server: Awaited<ReturnType<typeof openServer>> | undefined;
afterEach(() => server?.close());

async function secretary() {
  const { getDiscordClient } = await import("../../src/agent/tools.js");
  const { Secretary } = await import("../../src/bot/voice-secretary.js");
  const guild = getDiscordClient().guilds.cache.first();
  const text = guild.channels.cache.find((one: any) => one.name === "general");
  // Discord works out permissions from roles, which the twin does not have.
  vi.spyOn(Object.getPrototypeOf(text), "permissionsFor").mockReturnValue({ has: () => true });
  const channel: any = { id: "100000000000000040", guild, client: guild.client, send: async () => ({}) };
  const one = new Secretary({ channel, member: { id: OPERATOR, displayName: "someone" } as any });
  const news: string[] = [];
  const stop = one.watch((line) => news.push(line));
  return { run: one.run.bind(one), news, stop, text };
}

it("a spoken task opens a thread, and the call hears its question and its answer", async () => {
  server = await openServer((request) => {
    const asked = newest(request);
    if (asked.includes('"tool_result"')) return { text: asked.includes("Blue") ? "The shed is blue." : "No answer came back." };
    return { tool: "mcp__discordclaw__ask_user", input: { question: "Which color?", options: ["Red", "Blue"] } };
  });
  const { run, news, stop } = await secretary();

  expect(await run("start_thread", { task: "paint the shed" })).toMatchObject({ started: true, thread: 1, channel: "general" });
  await vi.waitFor(() => expect(news[0]).toContain("Which color? Choices: Red / Blue"), SOON);
  expect(await run("send_to_thread", { thread: 1, message: "Blue" })).toMatchObject({ answered_its_question: true });
  await vi.waitFor(() => expect(news[1]).toContain("The shed is blue."), SOON);
  expect(news).toHaveLength(2);

  const { threads } = (await run("list_threads", {})) as any;
  expect(threads).toMatchObject([{ thread: 1, title: "paint the shed", channel: "general", status: "idle" }]);
  expect(JSON.stringify(await run("read_thread", { thread: 1 }))).toContain("The shed is blue.");
  stop();
}, 120_000);

it("a thread that was stopped is not reported as finished", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let asked = 0;
  server = await openServer(async (request) => {
    asked++;
    if (JSON.stringify(request.messages).includes("go on")) return { text: "Done after all." };
    await held;
    return { text: "too late" };
  });
  const { run, news, stop } = await secretary();
  const { interruptSdkSession, isSdkSessionBusy } = await import("../../src/sdk/index.js");
  const { getDiscordClient } = await import("../../src/agent/tools.js");

  await run("start_thread", { task: "long work" });
  await vi.waitFor(() => expect(asked).toBe(1), SOON);
  expect(await run("read_thread", { thread: 1 })).toMatchObject({ status: "busy", next: expect.stringContaining("wait") });
  expect(await run("stop_thread", { thread: 1 })).toEqual({ stopped: true });
  // By voice they know. When somebody else does it, or it ran too long, they do not.
  expect(await run("send_to_thread", { thread: 1, message: "try again" })).toMatchObject({ sent: true });
  await vi.waitFor(() => expect(asked).toBe(2), SOON);
  const thread = getDiscordClient().channels.cache.find((one: any) => one.isThread());
  expect(isSdkSessionBusy(thread.id)).toBe(true);
  await interruptSdkSession(thread.id);
  await vi.waitFor(() => expect(news).toHaveLength(1), SOON);
  expect(news[0]).toContain("was stopped");

  await run("send_to_thread", { thread: 1, message: "go on" });
  await vi.waitFor(() => expect(news[1]).toContain("Done after all."), SOON);
  release();
  stop();
}, 120_000);

it("a thread on a model server stays out of the call", async () => {
  server = await openServer(() => ({ text: "only for the server at home" }));
  const { run, news, stop, text } = await secretary();
  const { setChannelConfig } = await import("../../src/db/index.js");
  expect(await run("start_thread", { task: "in the open" })).toMatchObject({ thread: 1 });
  await vi.waitFor(() => expect(news).toHaveLength(1), SOON);

  // Its next answer would come from there.
  const { getDiscordClient } = await import("../../src/agent/tools.js");
  const thread = getDiscordClient().channels.cache.find((one: any) => one.isThread());
  setChannelConfig(thread.id, { settings: { localModel: true } });
  expect(await run("read_thread", { thread: 1 })).toHaveProperty("error");
  expect(await run("send_to_thread", { thread: 1, message: "hello" })).toHaveProperty("error");
  const { threadEvents } = await import("../../src/shared/thread-events.js");
  threadEvents.emit("answered", { channelId: thread.id, reply: "hidden" });

  setChannelConfig(text.id, { settings: { localModel: true } });
  expect(await run("start_thread", { task: "at home" })).toMatchObject({ error: expect.stringContaining("model server") });
  await new Promise((r) => setTimeout(r, 200));
  expect(news).toHaveLength(1);
  stop();
}, 120_000);
