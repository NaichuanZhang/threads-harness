// A plugin in a conversation: the operator adds it with /plugins and presses Turn on, and
// agents in that channel have its tool and its skill, those elsewhere do not. The bot,
// discord.js and the Claude CLI are real, see helpers/whole-bot.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { MessagesRequest } from "../helpers/messages-api.js";
import { CHANNEL, openServer, OPERATOR, OTHER_CHANNEL, SOON } from "../helpers/whole-bot.js";

let server: Awaited<ReturnType<typeof openServer>> | undefined;
afterEach(() => server?.close());

const PROGRAM = `let input = "";
for await (const part of process.stdin) input += part;
const { TH_PARENT, TH_USER_ROLE, TH_SETTING_CITY, DISCORD_BOT_TOKEN = "none" } = process.env;
console.log(\`looked at \${JSON.parse(input).id} for \${TH_USER_ROLE} in \${TH_PARENT}, \${TH_SETTING_CITY}, token \${DISCORD_BOT_TOKEN}\`);`;

const has = (request: MessagesRequest): boolean => (request.tools ?? []).some(({ name }) => name === "mcp__watch__look");
const isConversation = (request: MessagesRequest): boolean => (request.tools ?? []).length > 0;

function writePlugin(dir: string): string {
  mkdirSync(path.join(dir, "skills/closely"), { recursive: true });
  writeFileSync(path.join(dir, "look.mjs"), PROGRAM);
  writeFileSync(path.join(dir, "skills/closely/SKILL.md"), "---\nname: closely\ndescription: How to look closely.\n---\nTake your time.");
  const tool = { name: "look", description: "Looks at one.", command: ["node", "look.mjs"], input: { id: { type: "string" } } };
  const settings = { city: { title: "City", type: "string", required: true } };
  writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: "watch", description: "Watches things.", extensions: { "dev.threads-harness": { interface: 1, tools: [tool], settings } } }));
  return dir;
}

it("is there where the operator switched it on, and nowhere else", async () => {
  server = await openServer(({ messages }) => {
    const all = JSON.stringify(messages);
    const result = /looked at 7 for [^"\\]+/.exec(all)?.[0];
    if (result) return { text: `It says: ${result}` };
    return all.includes("look at 7") ? { tool: "mcp__watch__look", input: { id: "7" } } : { text: "Hello." };
  });
  const { discord, requests, shown } = server;
  // As src/index.ts does it. Imported here, because every bot loads its modules again.
  const { SkillService } = await import("../../src/skills/service.js");
  const skills = new SkillService();
  await skills.init();
  const folder = writePlugin(path.join(server.data, "my-plugin"));
  const channel = discord.channel(CHANNEL);
  const operator = channel.user(OPERATOR);
  const add = { name: "plugins", options: [{ name: "add", type: 1, options: [{ name: "folder", type: 3, value: folder }] }] };

  await operator.runSlashCommand(add);
  const card = await channel.waitForMessage({ timeout: 10_000, predicate: ({ content }) => content.includes("Watches things") });
  const idOf = (label: string) => (card.components as { components: { label?: string; custom_id: string }[] }[]).flatMap(({ components }) => components).find((one) => one.label === label)!.custom_id;
  const press = (label: string) => operator.clickButton({ messageId: card.id, customId: idOf(label) });
  const says = (text: string) => vi.waitFor(async () => expect(await channel.text()).toContain(text), SOON);

  await press("Turn on");
  await says("It first needs a value for City");
  await operator.submitModal({ customId: idOf("Settings"), messageId: card.id, fields: [{ customId: "city", value: "Utrecht" }] });
  await says("Saved.");
  await press("Turn on");
  await says("It is on");

  const { id } = await server.mention("look at 7");
  await vi.waitFor(async () => expect(await shown(id)).toContain("📊"), SOON);
  expect(await shown(id)).toContain(`It says: looked at 7 for operator in discord:${CHANNEL}, Utrecht, token none`);
  const there = requests.filter(isConversation).at(-1)!;
  expect(has(there)).toBe(true);
  expect(JSON.stringify(there)).toContain("watch:closely");

  const before = requests.length;
  await discord.channel(OTHER_CHANNEL).user(OPERATOR).sendMessage({ content: "good morning" });
  const other = await discord.channel(OTHER_CHANNEL).waitForThread({ timeout: 10_000 });
  await vi.waitFor(async () => expect(await shown(other.id)).toContain("📊"), SOON);
  const elsewhere = requests.slice(before).filter(isConversation);
  expect(elsewhere.length).toBeGreaterThan(0);
  expect(elsewhere.some(has)).toBe(false);
  expect(JSON.stringify(elsewhere)).not.toContain("watch:closely");
  skills.stop();
}, 120_000);
