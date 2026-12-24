import { EventEmitter } from "node:events";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { handleMessage, handleGuestMessage } = vi.hoisted(() => ({ handleMessage: vi.fn(), handleGuestMessage: vi.fn() }));
vi.mock("../../src/bot/messages.js", () => ({ handleMessage, setMessageClient: vi.fn() }));
vi.mock("../../src/bot/commands.js", () => ({ handleInteraction: vi.fn(), slashCommands: [] }));
vi.mock("../../src/agent/tools.js", () => ({ setDiscordClient: vi.fn() }));
vi.mock("../../src/guest/handler.js", () => ({ handleGuestMessage }));
vi.mock("../../src/shared/config.js", async (original) => {
  const actual = await original<typeof import("../../src/shared/config.js")>();
  const config = actual.parseAppConfig({
    discord: {
      operatorUserId: "100000000000000001",
      guestThreads: [{ threadId: "111111111111111111", userIds: ["100000000000000002"], promptFile: "p.md" }],
    },
  });
  return { ...actual, getAppConfig: () => config };
});

import { startBot } from "../../src/bot/client.js";

const OPERATOR = "100000000000000001";
const GUEST = "100000000000000002";
const client = Object.assign(new EventEmitter(), { login: () => new Promise(() => {}) });

async function send(authorId: string, channelId: string): Promise<void> {
  client.emit("messageCreate", {
    id: "1", channelId, author: { id: authorId, bot: false }, channel: { isDMBased: () => false },
  });
  await new Promise((r) => setTimeout(r, 5));
}

beforeAll(() => {
  process.env.DISCORD_BOT_TOKEN = "test";
  void startBot(client as never);
});
beforeEach(() => vi.clearAllMocks());

describe("guest thread routing", () => {
  it("never starts a normal session in a guest thread, not even for the operator", async () => {
    await send(GUEST, "111111111111111111");
    await send(OPERATOR, "111111111111111111");
    expect(handleGuestMessage).toHaveBeenCalledTimes(2);
    expect(handleMessage).not.toHaveBeenCalled();
  });

  it("gives a guest nothing anywhere else", async () => {
    await send(GUEST, "222222222222222222");
    expect(handleGuestMessage).not.toHaveBeenCalled();
    expect(handleMessage).not.toHaveBeenCalled();
  });

  it("leaves normal channels as they were", async () => {
    await send(OPERATOR, "222222222222222222");
    expect(handleMessage).toHaveBeenCalledTimes(1);
  });
});
