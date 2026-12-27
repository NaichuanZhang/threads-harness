// A task given in a voice call, with the whole bot at work, see helpers/whole-bot.ts.
// Only the call itself is missing: the voice model's tool call is made here.
import { afterEach, expect, it, vi } from "vitest";
import { newest, openServer, OPERATOR, SOON } from "../helpers/whole-bot.js";

let server: Awaited<ReturnType<typeof openServer>> | undefined;
afterEach(() => server?.close());

it("a spoken task opens a thread, and the call hears its question and its answer", async () => {
  server = await openServer((request) => {
    const asked = newest(request);
    if (asked.includes('"tool_result"')) return { text: asked.includes("Blue") ? "The shed is blue." : "No answer came back." };
    return { tool: "mcp__discordclaw__ask_user", input: { question: "Which color?", options: ["Red", "Blue"] } };
  });
  const { getDiscordClient } = await import("../../src/agent/tools.js");
  const { Secretary } = await import("../../src/bot/voice-secretary.js");
  const guild = getDiscordClient().guilds.cache.first();
  const text = guild.channels.cache.find((one: any) => one.name === "general");
  // Discord works out permissions from roles, which the twin does not have.
  vi.spyOn(Object.getPrototypeOf(text), "permissionsFor").mockReturnValue({ has: () => true });
  const channel: any = { id: "100000000000000040", guild, client: guild.client, send: async () => ({}) };
  const secretary = new Secretary({ channel, member: { id: OPERATOR, displayName: "someone" } as any });
  const news: string[] = [];
  const stop = secretary.watch((line) => news.push(line));

  expect(await secretary.run("start_thread", { task: "paint the shed" })).toMatchObject({ started: true, thread: 1, channel: "general" });
  await vi.waitFor(() => expect(news[0]).toContain("Which color? Choices: Red / Blue"), SOON);
  expect(await secretary.run("send_to_thread", { thread: 1, message: "Blue" })).toEqual({ answered_its_question: true });
  await vi.waitFor(() => expect(news[1]).toContain("The shed is blue."), SOON);
  expect(news).toHaveLength(2);

  const { threads } = (await secretary.run("list_threads", {})) as any;
  expect(threads).toMatchObject([{ thread: 1, title: "paint the shed", channel: "general", status: "idle" }]);
  expect(JSON.stringify(await secretary.run("read_thread", { thread: 1 }))).toContain("The shed is blue.");
  stop();
}, 120_000);
