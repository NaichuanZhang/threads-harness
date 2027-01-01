// `/fork to:` as a person sees it, with the real CLI copying the conversation, see
// helpers/whole-bot.ts. The rules around it are in fork.test.ts.
import { afterEach, expect, it, vi } from "vitest";
import { openServer, OPERATOR, OTHER_CHANNEL, SOON } from "../helpers/whole-bot.js";

let server: Awaited<ReturnType<typeof openServer>> | undefined;
afterEach(() => server?.close());

it("/fork to another channel goes on there with the conversation, and the original stays as it was", async () => {
  server = await openServer((request) => ({ text: JSON.stringify(request.messages).includes("Now build it") ? "It is built." : "The plan is ready." }));
  const { discord, mention, requests, shown } = server;

  const { id } = await mention("plan the shed");
  await vi.waitFor(async () => expect(await shown(id)).toContain("📊"), SOON);
  const before = await shown(id);

  await discord.thread(id).user(OPERATOR).runSlashCommand({
    name: "fork",
    options: [{ name: "to", type: 7, value: OTHER_CHANNEL }, { name: "prompt", type: 3, value: "Now build it" }],
  });
  const fork = await discord.channel(OTHER_CHANNEL).waitForThread({ timeout: 10_000 });
  await vi.waitFor(async () => expect(await shown(fork.id)).toContain("📊"), SOON);

  expect((await shown(fork.id)).replace(id, "original")).toMatchInlineSnapshot(`
    "--- from: assistant (bot)
    🍴 Forked from <#original> with its conversation so far. The two are separate from here.
    **someone**: Now build it
    -# 🔵 running on \`opus-5-5\` · Claude (proxy)
    It is built.
    -# 📊 usage"
  `);
  expect(JSON.stringify(requests.at(-1)!.messages)).toContain("The plan is ready.");
  expect(JSON.stringify(requests.at(-1)!.system)).toContain("That thread is in another channel.");
  expect(await shown(id)).toContain(before);
  expect(await shown(id)).not.toContain("It is built.");
}, 120_000);
