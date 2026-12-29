// A guest thread answered by a model server: the real handler, turn and SDK
// client against a local server, so the test sees what leaves the machine.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const BOT = "100000000000000004";
const GUEST = "100000000000000002";
const THREAD = "111111111111111111";
const dir = mkdtempSync(join(tmpdir(), "guest-server-"));
vi.stubEnv("DISCORDCLAW_CONFIG", join(dir, "config.json"));
vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "cloud-secret");

const { initDb, setChannelConfig } = await import("../../src/db/index.js");
const { handleGuestMessage } = await import("../../src/guest/handler.js");
const { parseAppConfig, resetAppConfigCache } = await import("../../src/shared/config.js");
const { DATA_DIR } = await import("../../src/shared/paths.js");

const requests: Array<{ url?: string; headers: IncomingHttpHeaders; body: { model: string; max_tokens: number } }> = [];
const host = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    requests.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", model: "org/flash", content: [{ type: "text", text: "from the server" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
  });
});

const threadWith = (extra: Record<string, unknown>) =>
  parseAppConfig({ discord: { guestThreads: [{ threadId: THREAD, userIds: [GUEST], promptFile: "guest-server/prompt.md", ...extra }] } }).discord.guestThreads[0]!;

function mention() {
  const self: Record<string, unknown> = {
    id: "5", content: `<@${BOT}> hi`, channelId: THREAD, system: false, poll: null, components: [], attachments: new Map(),
    author: { id: GUEST, username: "guest", bot: false },
    createdAt: new Date(0), createdTimestamp: 0,
    client: { user: { id: BOT } },
    reply: vi.fn().mockResolvedValue(undefined),
  };
  self.channel = { sendTyping: vi.fn().mockResolvedValue(undefined), messages: { fetch: vi.fn().mockResolvedValue(new Map([["5", self]])) } };
  return self as never as Parameters<typeof handleGuestMessage>[0] & { reply: ReturnType<typeof vi.fn> };
}

beforeAll(async () => {
  initDb();
  mkdirSync(join(DATA_DIR, "guest-server"), { recursive: true });
  writeFileSync(join(DATA_DIR, "guest-server/prompt.md"), "Collect feedback.");
  await new Promise<void>((done) => host.listen(0, "127.0.0.1", done));
  const baseUrl = `http://127.0.0.1:${(host.address() as AddressInfo).port}/anthropic`;
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    modelServers: {
      hosted: { baseUrl, model: "org/flash", apiKey: "server-key", contextTokens: 1_000_000 },
      responses: { baseUrl, model: "org/other", protocol: "openai-responses", contextTokens: 100_000 },
    },
  }));
  resetAppConfigCache();
});
beforeEach(() => {
  requests.length = 0;
  setChannelConfig(THREAD, { settings: {} });
});
afterAll(() => {
  host.close();
  vi.unstubAllEnvs();
  resetAppConfigCache();
  rmSync(dir, { recursive: true, force: true });
});

describe("a guest thread on a model server", () => {
  it("asks that server with its model and key, and nothing of the bot's", async () => {
    const m = mention();
    await handleGuestMessage(m, threadWith({ server: "hosted" }));
    expect(m.reply.mock.calls[0]![0].content).toBe("from the server");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("/anthropic/v1/messages");
    expect(requests[0]!.body).toMatchObject({ model: "org/flash", max_tokens: 4000 });
    expect(requests[0]!.headers["x-api-key"]).toBe("server-key");
    expect(requests[0]!.headers.authorization).toBe("Bearer server-key");
    expect(JSON.stringify(requests[0])).not.toContain("cloud-secret");
  });

  it.each(["gone", "responses"])("answers with its error notice, not from elsewhere, when the server is %s", async (server) => {
    const thread = threadWith({ server });
    const m = mention();
    const turn = vi.fn();
    await handleGuestMessage(m, thread, turn);
    expect(turn).not.toHaveBeenCalled();
    expect(m.reply.mock.calls[0]![0].content).toBe(thread.notices.error);
  });

  it("refuses a model next to a server", () => {
    expect(() => threadWith({ server: "hosted", model: "claude-x" })).toThrow(/`model` or a `server`/);
  });
});
