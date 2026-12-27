// One conversation as a person sees it, see helpers/whole-bot.ts.
import { afterEach, expect, it, vi } from "vitest";
import { newest, openServer, OPERATOR, SOON } from "../helpers/whole-bot.js";

let server: Awaited<ReturnType<typeof openServer>> | undefined;
afterEach(() => server?.close());

it("a mention opens a thread, where the agent asks, gets a click and answers", async () => {
  server = await openServer((request) => {
    const asked = newest(request);
    if (asked.includes("and why?")) return { text: "Because you clicked it." };
    if (asked.includes('"tool_result"')) return { text: asked.includes("Blue") ? "Blue it is." : "No answer came back." };
    return { tool: "mcp__discordclaw__ask_user", input: { question: "Which color?", options: ["Red", "Blue"] } };
  });
  const { discord, mention, shown } = server;

  const { id, name } = await mention("paint the shed");
  expect(name).toBe("paint the shed");
  const thread = discord.thread(id);
  const person = thread.user(OPERATOR);

  const question = await thread.waitForMessage({ timeout: SOON.timeout, predicate: ({ components }) => (components?.length ?? 0) > 0 });
  const row = question.components![0] as { components: { label: string; custom_id: string }[] };
  await person.clickButton({ messageId: question.id, customId: row.components.find(({ label }) => label === "Blue")!.custom_id });
  await vi.waitFor(async () => expect(await shown(id)).toContain("📊"), SOON);

  // In its own thread the bot needs no mention.
  await person.sendMessage({ content: "and why?" });
  await vi.waitFor(async () => expect((await shown(id)).match(/📊/g)).toHaveLength(2), SOON);

  // The tool's status line and the card go out separately, so either can be first.
  const all = await shown(id), status = "-# ✅ 1 message · Ns\n";
  expect(all).toContain(status);
  expect(all.replace(status, "")).toMatchInlineSnapshot(`
    "--- from: user (someone)
    <@100000000000000009> paint the shed
    --- from: assistant (bot)
    -# 🔵 running on \`opus-5-5\` · Claude
    <@100000000000000001>
    [embed: "❓ Question"]
    [user clicks button]
    Blue it is.
    -# 📊 usage
    --- from: user (someone)
    and why?
    --- from: assistant (bot)
    Because you clicked it.
    -# 📊 usage"
  `);
}, 120_000);
