// A guest thread answered by a model server: the real handler, turn and SDK
// client against a local server, so the test sees what leaves the machine.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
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
vi.stubEnv("ANTHROPIC_CUSTOM_HEADERS", "X-Proxy-Key: cloud-secret-2\nauthorization: Bearer cloud-secret-3\nX-Api-Key: cloud-secret-4");

const { getDb, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { handleGuestMessage } = await import("../../src/guest/handler.js");
const { parseAppConfig, resetAppConfigCache } = await import("../../src/shared/config.js");
const { guestWarnings } = await import("../../src/guest/answered-by.js");
const { DATA_DIR } = await import("../../src/shared/paths.js");

const requests: Array<{ url?: string; headers: IncomingHttpHeaders; body: { model: string; max_tokens: number } }> = [];
const said = (content: object[], stop_reason = "end_turn") => ({ id: "m", type: "message", role: "assistant", model: "org/flash", content, stop_reason, usage: { input_tokens: 1, output_tokens: 1 } });
/** What the server does instead of answering. */
let instead: ((req: IncomingMessage, res: ServerResponse) => unknown) | undefined;
const host = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    if (req.method === "GET") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "org/New-Model" }] }));
    requests.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
    if (instead) return void instead(req, res);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(said([{ type: "text", text: "from the server" }])));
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
  const baseUrl = `http://127.0.0.1:${(host.address() as AddressInfo).port}/secret-path-99/anthropic`;
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    modelServers: {
      hosted: { baseUrl, model: "org/flash", apiKey: "server-key-12345", contextTokens: 1_000_000 },
      levels: { baseUrl, model: "org/flash", contextTokens: 1_000_000, efforts: ["low", "high"] },
      none: { baseUrl, model: "org/flash", contextTokens: 1_000_000, efforts: [] },
      listed: { baseUrl, model: "org/flash", apiKey: "server-key-12345", contextTokens: 1_000_000, modelList: {} },
      keyless: { baseUrl, model: "org/flash", apiKey: "${NOT_SET_ANYWHERE}", contextTokens: 1_000_000 },
      responses: { baseUrl, model: "org/other", protocol: "openai-responses", contextTokens: 100_000 },
    },
  }));
  resetAppConfigCache();
});
beforeEach(() => {
  requests.length = 0;
  instead = undefined;
  getDb().exec("DELETE FROM error_log");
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
    expect(requests[0]!.url).toBe("/secret-path-99/anthropic/v1/messages");
    expect(requests[0]!.body).toMatchObject({ model: "org/flash", max_tokens: 8000 });
    expect(requests[0]!.headers["x-api-key"]).toBe("server-key-12345");
    expect(requests[0]!.headers.authorization).toBe("Bearer server-key-12345");
    expect(requests[0]!.headers).not.toHaveProperty("x-proxy-key");
    expect(JSON.stringify(requests[0])).not.toContain("cloud-secret");
  });

  it("asks for a level that the server's model takes", async () => {
    const level = async (server: string) => {
      await handleGuestMessage(mention(), threadWith({ server, effort: "xhigh" }));
      return (requests.at(-1)!.body as { output_config?: { effort: string } }).output_config?.effort;
    };
    expect(await level("levels")).toBe("high");
    expect(await level("none")).toBeUndefined();
    expect(await level("hosted")).toBe("xhigh"); // nobody said what it takes
  });

  /** What the guest reads, and what /logs has. */
  async function ask(server = "hosted") {
    const m = mention();
    await handleGuestMessage(m, threadWith({ server }));
    const errors = getDb().prepare("SELECT message, stack FROM error_log").all();
    return { reply: m.reply.mock.calls[0]?.[0].content as string, errors: JSON.stringify(errors) };
  }
  const json = (status: number, body: object, headers = {}) => (_: IncomingMessage, res: ServerResponse) =>
    res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
  const SORRY = "Sorry, something went wrong. Please try again later.";

  it("shows nobody the server's key or the rest of its address, in an error or in an answer", async () => {
    const quoted = "bad key server-key-12345 for /secret-path-99/anthropic/v1/messages";
    instead = json(401, { error: { message: quoted } });
    const { reply, errors } = await ask();
    expect(reply).toBe(SORRY);
    expect(errors).toContain("bad key …");
    expect(errors).not.toMatch(/server-key|secret-path/);

    instead = json(200, said([{ type: "text", text: quoted }]));
    expect((await ask()).reply).toBe("bad key … for …/v1/messages");
  });

  it("does not follow the server to another address", async () => {
    const other = createServer((req, res) => (requests.push({ url: "elsewhere", headers: req.headers, body: { model: "", max_tokens: 0 } }), res.end("{}")));
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    for (const status of [302, 307]) {
      instead = (_, res) => res.writeHead(status, { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/` }).end();
      expect((await ask()).reply).toBe(SORRY);
    }
    other.close();
    expect(requests.map(({ url }) => url)).not.toContain("elsewhere");
  });

  it("answers at once when the server wants to be asked again in an hour", async () => {
    instead = json(429, { error: { message: "quota" } }, { "retry-after": "3600" });
    expect((await ask()).reply).toBe(SORRY);
    expect(requests).toHaveLength(1);
  });

  it("says that it failed when a model only thought until its tokens were gone, not that it may not help", async () => {
    instead = json(200, said([{ type: "thinking", thinking: "hm", signature: "s" }], "max_tokens"));
    const { reply, errors } = await ask();
    expect(reply).toBe(SORRY);
    expect(errors).toContain("used up its tokens");
  });

  it("takes a name however it is written, and asks the server about a model it does not know yet", async () => {
    expect((await ask("Hosted")).reply).toBe("from the server");
    expect((await ask("listed/org/New-Model")).reply).toBe("from the server");
    expect(requests.at(-1)!.body.model).toBe("org/New-Model");
  });

  it("asks who is named now for a message that came while another one was answered", async () => {
    let finish = () => {};
    const by: unknown[] = [];
    const turn = vi.fn(async (input: { client?: unknown; model: string }) => {
      by.push(input.client ? "server" : input.model);
      if (by.length === 1) await new Promise<void>((resolve) => (finish = resolve));
      return { text: "ok", toolsUsed: [] };
    });
    const first = handleGuestMessage(mention(), threadWith({ model: "claude-x" }), turn);
    await vi.waitFor(() => expect(by).toHaveLength(1));
    await handleGuestMessage(mention(), threadWith({ server: "hosted" }), turn);
    finish();
    await first;
    expect(by).toEqual(["claude-x", "server"]);
  });

  it("tells the operator at the start what would not work", () => {
    const warnings = guestWarnings({ guestThreads: ["hosted", "local", "gone", "responses", "keyless"].map((server) => threadWith({ server })), guestServers: [] });
    expect(warnings).toEqual([
      expect.stringContaining("`gone` is not in `modelServers`"),
      expect.stringContaining("`responses` does not speak the Anthropic API"),
      expect.stringContaining("`keyless` needs `NOT_SET_ANYWHERE`"),
    ]);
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
