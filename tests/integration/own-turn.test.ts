// Turns that no message starts: the CLI begins one by itself when a command it left
// running ends, and one for a message that came too late for the turn before. The bot
// has to know that the agent is at work then, or it closes it in the middle.
import { afterEach, expect, it, vi } from "vitest";
import { newest, openServer, OPERATOR, SOON } from "../helpers/whole-bot.js";

let server: Awaited<ReturnType<typeof openServer>> | undefined;
afterEach(() => server?.close());

/** Something that takes until it is told to go on. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

it("the session is busy while the agent reports on a command it had left running, and a new setting waits", async () => {
  const thinking = gate(), report = gate();
  server = await openServer(async (request) => {
    const asked = newest(request);
    if (asked.includes("task-notification")) {
      thinking.open();
      await report.opened;
      return { text: "The build is green." };
    }
    if (asked.includes('"tool_result"')) return { text: "Started it." };
    return { tool: "Bash", input: { command: "sleep 2", description: "Building", run_in_background: true } };
  });
  const { applySdkTuning, isSdkSessionBusy } = await import("../../src/sdk/index.js");
  const { setTuning } = await import("../../src/sdk/tuning.js");

  const { id } = await server.mention("build it");
  await thinking.opened;
  await vi.waitFor(() => expect(isSdkSessionBusy(id)).toBe(true), { timeout: 5_000 });

  // The CLI takes a limit this low only when it starts. Until then it keeps the old one.
  setTuning("compactAt", "10", { channelId: id });
  expect(await applySdkTuning()).toEqual({ updated: 0, reopened: 0, later: 1 });

  report.open();
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("The build is green."), SOON);
  await vi.waitFor(() => expect(isSdkSessionBusy(id)).toBe(false), SOON);
}, 120_000);

it("the session is busy from the start of the turn for a message that came too late", async () => {
  const thinking = gate(), second = gate();
  let sayMore = async () => {};
  server = await openServer(async (request) => {
    if (newest(request).includes("and this")) {
      thinking.open();
      await second.opened;
      return { text: "the second" };
    }
    await sayMore();
    return { text: "the first" };
  });
  const { isSdkSessionBusy } = await import("../../src/sdk/index.js");
  const { discord } = server;
  let id = "";
  const opened = gate();
  sayMore = async () => {
    await opened.opened;
    await discord.thread(id).user(OPERATOR).sendMessage({ content: "and this" });
    await new Promise((resolve) => setTimeout(resolve, 500)); // the CLI has it now
  };

  ({ id } = await server.mention("do that"));
  opened.open();
  await thinking.opened;
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("the first"), SOON);
  await vi.waitFor(() => expect(isSdkSessionBusy(id)).toBe(true), { timeout: 5_000 });

  second.open();
  await vi.waitFor(async () => expect(await server!.shown(id)).toContain("the second"), SOON);
  await vi.waitFor(() => expect(isSdkSessionBusy(id)).toBe(false), SOON);
}, 120_000);
