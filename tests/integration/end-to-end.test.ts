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
    -# 🔵 running on \`opus-5-5\` · Claude (proxy)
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

it("a conversation with too little room says so before it fails, and then which setting to change", async () => {
  vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "100000");
  // Every request is over the limit of 64,000 tokens, also right after a summary.
  server = await openServer((request) =>
    /detailed summary/i.test(newest(request))
      ? { text: "<summary>We counted.</summary>", tokens: 1_000 }
      : { tool: "Bash", input: { command: "true", description: "Counting" }, tokens: 66_000 });
  const { mention, shown } = server;

  const { id } = await mention("count the files");
  await vi.waitFor(async () => expect(await shown(id)).toContain("📊"), SOON);

  const all = await server.discord.thread(id).text({});
  const setting = "Raise `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (now 100000) in .env and restart the bot, or set a share with `/autocompact`.";
  const lines = all.split("\n").filter((line) => line.includes(setting));
  expect(lines).toEqual([
    expect.stringMatching(/^-# ⚠️ Little room here: right after a summary this conversation still fills 66k of the 64k tokens/),
    expect.stringMatching(/^I stopped, because this conversation has to be summarised again and again/),
  ]);
  expect(all).not.toContain("thrashing");
  expect(all).toMatch(/📊 .* · context 66k of 1M \(7%\) · summarises at 6% · summarised 3×/);
}, 120_000);
