// `/btw` as a person sees it, with the real CLI copying a conversation that is at
// work, see helpers/whole-bot.ts. The rules around it are in btw.test.ts.
import { afterEach, expect, it, vi } from "vitest";
import { newest, openServer, OPERATOR, SOON } from "../helpers/whole-bot.js";

let server: Awaited<ReturnType<typeof openServer>> | undefined;
let finishWork = () => {};
afterEach(async () => {
  finishWork(); // else a test that failed halfway leaves the model thinking
  await server?.close();
});

it("/btw is answered while the work goes on, and a reply goes on with it after a restart", async () => {
  const work = new Promise<void>((resolve) => (finishWork = resolve));
  server = await openServer(async (request) => {
    const asked = newest(request);
    if (asked.includes("And why?")) return { text: "It needs no lexer." };
    if (asked.includes("Which grammar?")) return { text: "PEG." };
    if (asked.includes("Now the tests")) return { text: "The tests are written." };
    if (!asked.includes('"tool_result"')) return { tool: "Bash", input: { command: "echo built", description: "Build it" } };
    await work;
    return { text: "The parser is built." };
  });
  const { discord, mention, requests, restart, shown } = server;

  const { id } = await mention("build the parser");
  const thread = discord.thread(id);
  const person = thread.user(OPERATOR);
  await vi.waitFor(() => expect(requests).toHaveLength(2), SOON); // its command has run, and it is thinking

  await person.runSlashCommand({ name: "btw", options: [{ name: "prompt", type: 3, value: "Which grammar?" }] });
  const answer = await thread.waitForMessage({ timeout: SOON.timeout, predicate: ({ content }) => content === "PEG." });
  expect(await shown(id)).not.toContain("The parser is built.");
  finishWork();
  await vi.waitFor(async () => expect(await shown(id)).toContain("📊"), SOON);

  await restart();
  await person.sendMessage({ content: "And why?", messageReference: { message_id: answer.id, channel_id: id } });
  await thread.waitForMessage({ timeout: SOON.timeout, predicate: ({ content }) => content === "It needs no lexer." });
  await person.sendMessage({ content: "Now the tests" });
  await vi.waitFor(async () => expect((await shown(id)).match(/📊/g)).toHaveLength(2), SOON);

  expect(await shown(id)).toMatchInlineSnapshot(`
    "--- from: user (someone)
    <@100000000000000009> build the parser
    --- from: assistant (bot)
    -# 🔵 running on \`opus-5-5\` · Claude (proxy)
    -# ✅ 1 command · Ns
    [user interaction]
    » **someone:** Which grammar?
    [reply to bot: » **someone:** Which grammar?]
    PEG.
    The parser is built.
    -# 📊 usage
    --- from: user (someone)
    [reply to bot: PEG.]
    And why?
    --- from: assistant (bot)
    [reply to someone: And why?]
    It needs no lexer.
    --- from: user (someone)
    Now the tests
    --- from: assistant (bot)
    -# 🔵 running on \`opus-5-5\` · Claude (proxy)
    The tests are written.
    -# 📊 usage"
  `);

  const heardBy = (question: string) => JSON.stringify(requests.find((request) => newest(request).includes(question))!.messages);
  // The copy knows the work up to the question, and what was said on the side.
  expect(heardBy("And why?")).toContain("echo built");
  expect(heardBy("And why?")).toContain("Which grammar?");
  // The thread's own conversation knows nothing of it.
  expect(heardBy("Now the tests")).toContain("The parser is built.");
  expect(heardBy("Now the tests")).not.toContain("Which grammar?");
}, 180_000);
