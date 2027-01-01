// A model server that refuses its key, with the real CLI, which then tries again for
// minutes. See helpers/whole-bot.ts.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { messagesApi } from "../helpers/messages-api.js";
import { openServer, OPERATOR, SOON } from "../helpers/whole-bot.js";

const host = messagesApi(() => ({ text: "Hello from the host." }), undefined, { token: "right-key-1" });
const setKey = (key: string) => writeFileSync(join(folder, ".env"), `HOST_KEY=${key}\n`);
let folder: string;
let server: Awaited<ReturnType<typeof openServer>> | undefined;

beforeEach(async () => {
  await host.listen();
  folder = mkdtempSync(join(tmpdir(), "harness-refused-key-"));
  const entry = { baseUrl: host.url(), model: "org/flash", apiKey: "${HOST_KEY}", contextTokens: 200_000 };
  writeFileSync(join(folder, "config.json"), JSON.stringify({ modelServers: { host: entry } }));
  vi.stubEnv("DISCORDCLAW_CONFIG", join(folder, "config.json"));
  vi.stubEnv("DOTENV_CONFIG_PATH", join(folder, ".env"));
});
afterEach(async () => {
  await server?.close();
  host.close();
  rmSync(folder, { recursive: true, force: true });
});

it("is said while the agent still tries, and the right key counts after a /stop", async () => {
  setKey("wrong-key-1");
  server = await openServer(() => ({ text: "Hello from the main model." }));
  const { discord, mention, requests, shown } = server;

  const { id } = await mention("[host] hello");
  await vi.waitFor(async () => expect(await shown(id)).toContain("refused"), SOON);
  const said = await shown(id);
  expect(said).toContain(
    "-# ⚠️ Model server `host` refused the key. Check its `apiKey` in data/config.json and .env. " +
      "Then `/stop` and write again, because a session keeps the key it started with.",
  );
  expect(said).not.toContain("📊"); // the turn goes on
  expect(said).not.toContain("wrong-key-1");

  setKey("right-key-1");
  const person = discord.thread(id).user(OPERATOR);
  await person.runSlashCommand({ name: "stop" });
  await person.sendMessage({ content: "again" });
  await vi.waitFor(async () => expect(await shown(id)).toContain("Hello from the host."), SOON);
  expect((await shown(id)).match(/refused the key/g)).toHaveLength(1);
  expect(requests).toEqual([]); // nothing went to the main model
}, 120_000);

it("ends a side question at once, and the thread is left alone", async () => {
  setKey("right-key-1");
  server = await openServer(() => ({ text: "Hello from the main model." }));
  const { discord, mention, shown } = server;
  const { id } = await mention("[host] hello");
  await vi.waitFor(async () => expect(await shown(id)).toContain("📊"), SOON);

  setKey("wrong-key-1");
  await discord.thread(id).user(OPERATOR).sendMessage({ content: "Which host? . btw" });
  await vi.waitFor(async () => expect(await shown(id)).toContain("btw failed"), SOON);
  expect(await shown(id)).toContain("-# ✗ btw failed: Model server `host` refused the key. Check its `apiKey` in data/config.json and .env.");
}, 120_000);
