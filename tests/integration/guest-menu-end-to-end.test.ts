// A question in a guest thread as a guest sees it, see helpers/whole-bot.ts: a menu
// and a button, posted and kept up to date by a real program of the operator's.
// The rules around it are in guest-buttons.test.ts.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { ButtonStyle, ComponentType, REST, Routes, type APIMessage } from "discord.js";
import { afterEach, expect, it, vi } from "vitest";
import { GUEST, openServer, OPERATOR } from "../helpers/whole-bot.js";

let server: Awaited<ReturnType<typeof openServer>> | undefined;
afterEach(() => server?.close());

const COLORS = ["red", "green", "blue"];
const question = (picked: string[]) => [
  {
    type: ComponentType.ActionRow,
    components: [{
      type: ComponentType.StringSelect, custom_id: "guest-select:colors", min_values: 0, max_values: 3,
      options: COLORS.map((color) => ({ label: color, value: color, default: picked.includes(color) })),
    }],
  },
  { type: ComponentType.ActionRow, components: [{ type: ComponentType.Button, style: ButtonStyle.Primary, custom_id: "guest:send", label: "Send" }] },
];

/** Notes what it was given. A pick it shows in the message; a click takes it until `go` exists. */
const PROGRAM = `
const fs = require("node:fs");
const [folder, api, token] = process.argv.slice(2);
const input = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(folder + "/given.jsonl", JSON.stringify(input) + "\\n");
(async () => {
  if (input.picked === undefined) {
    while (!fs.existsSync(folder + "/go")) await new Promise((r) => setTimeout(r, 20));
    return console.log("Sent, thank you.");
  }
  const components = JSON.parse(fs.readFileSync(folder + "/question.json", "utf8"));
  for (const option of components[0].components[0].options) option.default = input.picked.split("\\n").includes(option.value);
  const { GUEST_THREAD_ID, GUEST_MESSAGE_ID } = process.env;
  const answer = await fetch(api + "/v10/channels/" + GUEST_THREAD_ID + "/messages/" + GUEST_MESSAGE_ID, {
    method: "PATCH", headers: { authorization: "Bot " + token, "content-type": "application/json" }, body: JSON.stringify({ components }),
  });
  if (!answer.ok) throw new Error(await answer.text());
})();
`;

it("a guest changes a pick, sends it, and nothing after that counts", async () => {
  server = await openServer(() => ({ text: "The model has no part in this." }));
  const { discord, requests } = server;
  const rest = new REST({ api: discord.restUrl }).setToken(discord.botToken);
  const channel = (await discord.getGuildChannels()).find(({ name }) => name === "general")!;
  const start = (await rest.post(Routes.channelMessages(channel.id), { body: { content: "Colors" } })) as APIMessage;
  const { id } = await discord.simulateUserThreadFromMessage({ channelId: channel.id, messageId: start.id, userId: OPERATOR, name: "Colors" });

  const data = process.env.DISCORDCLAW_DATA_DIR!;
  const file = (name: string) => path.join(data, name);
  writeFileSync(file("program.cjs"), PROGRAM);
  writeFileSync(file("question.json"), JSON.stringify(question([])));
  vi.stubEnv("DISCORDCLAW_CONFIG", file("config.json"));
  writeFileSync(file("config.json"), JSON.stringify({
    discord: {
      guestThreads: [{
        threadId: id, userIds: [GUEST], promptFile: "guest.md",
        buttonCommand: [process.execPath, file("program.cjs"), data, discord.restUrl, discord.botToken],
      }],
    },
  }));

  const asked = (await rest.post(Routes.channelMessages(id), { body: { content: "Which colors?", components: question([]) } })) as APIMessage;
  const thread = discord.thread(id);
  const menu = { messageId: asked.id, customId: "guest-select:colors" };
  const pick = (values: string[], who = GUEST) => thread.user(who).selectMenu({ ...menu, values });
  const given = () => (existsSync(file("given.jsonl")) ? readFileSync(file("given.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  /** The menu's picks and whether everything is locked, as Discord has it. */
  const shown = async () => {
    const { components } = (await rest.get(Routes.channelMessage(id, asked.id))) as { components: ReturnType<typeof question> };
    const parts = components.flatMap((row) => row.components) as { disabled?: boolean; options?: { value: string; default?: boolean }[] }[];
    return { picked: parts[0]!.options!.filter((o) => o.default).map((o) => o.value), locked: parts.map((part) => part.disabled ?? false) };
  };
  const soon = { timeout: 15_000, interval: 50 };

  await pick(["red"]);
  await vi.waitFor(async () => expect(await shown()).toEqual({ picked: ["red"], locked: [false, false] }), soon);
  await pick(["green", "blue"]);
  await vi.waitFor(async () => expect(await shown()).toEqual({ picked: ["green", "blue"], locked: [false, false] }), soon);

  // Not a guest there, so it does not count, although they may use the bot.
  const refused = await pick(["red"], OPERATOR);
  await thread.waitForInteractionAck({ interactionId: refused.id });

  // The program is still busy with the click when the guest picks something else.
  await thread.user(GUEST).clickButton({ messageId: asked.id, customId: "guest:send" });
  await vi.waitFor(() => expect(given()).toHaveLength(3), soon);
  const late = await pick(["red"]);
  await thread.waitForInteractionAck({ interactionId: late.id });
  writeFileSync(file("go"), "");
  await thread.waitForMessage({ timeout: soon.timeout, predicate: ({ content }) => content === "Sent, thank you." });
  await wait(1000); // for a program that should not start

  expect(await shown()).toEqual({ picked: ["green", "blue"], locked: [true, true] });
  expect(given()).toEqual([
    { value: "colors", picked: "red" },
    { value: "colors", picked: "green\nblue" },
    { value: "send" },
  ]);
  expect(requests).toEqual([]);
}, 60_000);
