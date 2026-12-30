import { EventEmitter } from "node:events";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { handleMessage, handleGuestMessage, handleGuestServerMessage } = vi.hoisted(() => ({
  handleMessage: vi.fn(), handleGuestMessage: vi.fn(), handleGuestServerMessage: vi.fn(),
}));
vi.mock("../../src/bot/messages.js", () => ({ handleMessage, setMessageClient: vi.fn() }));
vi.mock("../../src/bot/commands.js", () => ({ handleInteraction: vi.fn(), slashCommands: [] }));
vi.mock("../../src/agent/tools.js", () => ({ setDiscordClient: vi.fn() }));
vi.mock("../../src/guest/handler.js", () => ({ handleGuestMessage }));
vi.mock("../../src/guest/server.js", () => ({ handleGuestServerMessage }));
vi.mock("../../src/shared/config.js", async (original) => {
  const actual = await original<typeof import("../../src/shared/config.js")>();
  const config = actual.parseAppConfig({
    discord: {
      operatorUserId: "100000000000000001",
      allowedUserIds: ["100000000000000003"],
      guestThreads: [{ threadId: "111111111111111111", userIds: ["100000000000000002"], promptFile: "p.md" }],
      guestServers: [{ guildId: "100000000000000020", userIds: ["100000000000000002", "100000000000000003"], promptFile: "p.md" }],
    },
  });
  return { ...actual, getAppConfig: () => config };
});

import { startBot } from "../../src/bot/client.js";

const OPERATOR = "100000000000000001";
const GUEST = "100000000000000002";
const FRIEND = "100000000000000003";
const client = Object.assign(new EventEmitter(), { login: () => new Promise(() => {}) });

let sent = 0;
async function send(authorId: string, channelId: string, guildId: string | null = null): Promise<void> {
  client.emit("messageCreate", {
    id: String(++sent), channelId, guildId, author: { id: authorId, bot: false }, channel: { isDMBased: () => false, isThread: () => false },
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

describe("guest server routing", () => {
  const SERVER = "100000000000000020";

  it("takes a listed member in that server only", async () => {
    await send(GUEST, "222222222222222222", SERVER);
    expect(handleGuestServerMessage).toHaveBeenCalledTimes(1);
    await send(GUEST, "222222222222222222", "100000000000000021");
    await send("100000000000000004", "222222222222222222", SERVER);
    expect(handleGuestServerMessage).toHaveBeenCalledTimes(1);
    expect(handleMessage).not.toHaveBeenCalled();
  });

  it("leaves the operator and the guest threads there as they were", async () => {
    await send(OPERATOR, "222222222222222222", SERVER);
    expect(handleMessage).toHaveBeenCalledTimes(1);
    await send(GUEST, "111111111111111111", SERVER);
    expect(handleGuestMessage).toHaveBeenCalledTimes(1);
    expect(handleGuestServerMessage).not.toHaveBeenCalled();
  });
});

describe("the log about someone who is ignored", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const logged = () => log.mock.calls.flat().join("\n");

  it("says that an allowed user is waiting for a key, not that they are not on the list", async () => {
    await send(FRIEND, "222222222222222222");
    expect(handleMessage).not.toHaveBeenCalled();
    expect(logged()).toContain(
      `Ignored allowed user ${FRIEND}: without an API key, a proxy or a cloud account only the operator is answered`,
    );
    expect(logged()).not.toContain("non-allowlisted");
  });

  it("says when someone is not on the list", async () => {
    await send("100000000000000004", "222222222222222222");
    expect(logged()).toContain("Ignored message from non-allowlisted user 100000000000000004");
  });
});
