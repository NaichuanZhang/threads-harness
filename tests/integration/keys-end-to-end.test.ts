// An agent asks for a key in its thread, the operator types it into the pop-up, and the same
// turn goes on with it. The bot, discord.js and the Claude CLI are real, see helpers/whole-bot.ts.
// The key must be nowhere but in its file: not in what the model is sent, not in the database,
// not in the CLI's own record, not in the chat.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CHANNEL, GUEST, openServer, OPERATOR } from "../helpers/whole-bot.js";

/** The CLI takes seconds to start. Short, so that a failure is soon known. */
const SOON = { timeout: 25_000, interval: 50 };

let server: Awaited<ReturnType<typeof openServer>> | undefined;
afterEach(() => server?.close());

const VALUE = "fake-speech-key-0123456789";
const ASK = { tool: "mcp__discordclaw__request_key", input: { name: "SPEECH_API_KEY", why: "To read the text aloud." } };
/** Its length only, as a program that uses it would show nothing of it. */
const USE = { tool: "Bash", input: { command: 'echo "it has ${#SPEECH_API_KEY} signs"', description: "Use the key" } };

function filesWith(text: string, dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((one) => {
    const full = path.join(dir, one.name);
    if (one.isDirectory()) return filesWith(text, full);
    return one.isFile() && readFileSync(full).includes(text) ? [full] : [];
  });
}

async function cardIn(threadId: string) {
  const thread = server!.discord.thread(threadId);
  const card = await vi.waitFor(async () => {
    const found = (await thread.getMessages()).find(({ components }) => JSON.stringify(components ?? []).includes("Enter the key"));
    expect(found).toBeDefined();
    return found!;
  }, SOON);
  const idOf = (what: string) => new RegExp(`key:${what}:[A-Z_]+:[0-9a-f]+`).exec(JSON.stringify(card.components))![0];
  const give = (userId = OPERATOR) => thread.user(userId).submitModal({ customId: idOf("ask").replace("ask", "give"), messageId: card.id, fields: [{ customId: "value", value: `SPEECH_API_KEY="${VALUE}"\n` }] });
  return { thread, card, idOf, give };
}

it("goes on in the same turn, and the key is in its file and nowhere else", async () => {
  server = await openServer(({ messages }) => {
    const said = JSON.stringify(messages);
    if (said.includes("once more")) return said.includes("already_there") ? { text: "It is there." } : ASK;
    if (/it has \d+ signs/.test(said)) return { text: `Done: ${/it has \d+ signs/.exec(said)![0]}.` };
    if (said.includes('\\"given\\":true')) return USE;
    return said.includes("read it aloud") ? ASK : { text: "Hello." };
  });
  const { requests, shown, data } = server;
  const { id } = await server.mention("read it aloud");
  const { thread, card, idOf, give } = await cardIn(id);
  await thread.user(OPERATOR).clickButton({ messageId: card.id, customId: idOf("ask") });
  await give(GUEST); // somebody else cannot
  expect(filesWith(VALUE, data)).toEqual([]);
  await give();

  await vi.waitFor(async () => expect(await shown(id)).toContain("📊"), SOON);
  const text = await shown(id);
  expect(text).toContain(`Done: it has ${VALUE.length} signs.`);
  expect(text).not.toContain("Enter the key"); // the card is closed
  expect(text).not.toContain(VALUE);
  expect(JSON.stringify(requests)).not.toContain(VALUE);
  expect(filesWith(VALUE, path.dirname(data))).toEqual([path.join(data, "keys", "keys.json")]); // the home folder too, with the CLI's record
  expect(statSync(path.join(data, "keys", "keys.json")).mode & 0o777).toBe(0o600);

  // The next message starts the agent again, with the key from the start.
  await thread.user(OPERATOR).sendMessage({ content: "once more, read it aloud" });
  await vi.waitFor(async () => expect(await shown(id)).toContain("It is there."), SOON);
}, 120_000);

it("goes on in every thread that waits for the same key, whichever card it was given to", async () => {
  server = await openServer(({ messages }) => {
    const said = JSON.stringify(messages);
    if (/it has \d+ signs/.test(said)) return { text: `Done: ${/it has \d+ signs/.exec(said)![0]}.` };
    return said.includes('\\"given\\":true') ? USE : said.includes("read it aloud") ? ASK : { text: "Hello." };
  });
  const { shown } = server;
  const first = await server.mention("read it aloud");
  await cardIn(first.id);
  await server.mention("read it aloud, and the other one");
  const second = (await vi.waitFor(async () => {
    const all = (await server!.discord.channel(CHANNEL).getMessages()).filter(({ id }) => id !== first.id);
    expect(all.length).toBeGreaterThan(0);
    return all;
  }, SOON)).at(-1)!;
  const { give } = await cardIn(second.id);
  await give();
  for (const { id } of [first, second]) {
    await vi.waitFor(async () => expect(await shown(id)).toContain(`Done: it has ${VALUE.length} signs.`), SOON);
    expect(await shown(id)).not.toContain("Enter the key");
  }
}, 120_000);

it("lets a message through meanwhile, unless it is the key, and goes on when the key comes later", async () => {
  server = await openServer(({ messages }) => {
    const said = JSON.stringify(messages);
    if (/it has \d+ signs/.test(said)) return { text: `Done: ${/it has \d+ signs/.exec(said)![0]}.` };
    if (said.includes("is in your environment now")) return USE;
    if (said.includes('\\"given\\":false') || said.includes("find it first")) return { text: "I wait for it." };
    return said.includes("read it aloud") ? ASK : { text: "Hello." };
  });
  const { requests, shown } = server;
  const { id } = await server.mention("read it aloud");
  const { thread, give } = await cardIn(id);

  await thread.user(OPERATOR).sendMessage({ content: VALUE });
  await vi.waitFor(async () => expect(await shown(id)).toContain("looks like the key itself"), SOON);
  await thread.user(OPERATOR).sendMessage({ content: "I have to find it first" });
  await vi.waitFor(async () => expect(await shown(id)).toContain("I wait for it."), SOON);
  await vi.waitFor(async () => expect(await shown(id)).toContain("📊"), SOON);

  await server.restart(); // the button has to work after that too
  await give();
  await vi.waitFor(async () => expect(await shown(id)).toContain(`Done: it has ${VALUE.length} signs.`), SOON);
  expect(JSON.stringify(requests)).not.toContain(VALUE);
}, 120_000);
