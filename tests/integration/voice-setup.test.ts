// /voice setup: the operator gives the bot the key for voice calls in a pop-up.
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const OPERATOR = "100000000000000001";
const FRIEND = "100000000000000002";
const KEY = "bai_an-example-key";

const open = vi.fn();
const loadPackages = vi.fn();
const endAllCalls = vi.fn();
const attendAll = vi.fn();
vi.mock("../../src/voice/realtime.js", () => ({ Realtime: { open } }));
vi.mock("../../src/voice/call.js", async (original) => ({ ...(await original<object>()), loadPackages, endAllCalls }));
vi.mock("../../src/bot/voice.js", async (original) => ({ ...(await original<object>()), attendAll }));

const { handleInteraction } = await import("../../src/bot/commands.js");
const { initDb } = await import("../../src/db/index.js");
const { DATA_DIR } = await import("../../src/shared/paths.js");
const { bosonKey } = await import("../../src/voice/key.js");

const FILE = join(DATA_DIR, "voice", "auth.json");
const no = () => false;
const yes = () => true;

/** What the bot showed, and what it said about it. */
async function send(over: object, userId = OPERATOR) {
  const shown = { modal: undefined as any, replies: [] as any[] };
  const reply = async (message: any) => void shown.replies.push(message);
  await handleInteraction({
    user: { id: userId }, client: {}, channelId: "c1", isAutocomplete: no, isButton: no, isStringSelectMenu: no, isRepliable: yes,
    isModalSubmit: no, isChatInputCommand: no, isMessageContextMenuCommand: no,
    showModal: async (modal: any) => { shown.modal = modal; }, reply, deferReply: reply, editReply: reply, ...over,
  } as never);
  return shown;
}
const command = (userId?: string) =>
  send({ commandName: "voice", isChatInputCommand: yes, options: { getSubcommand: () => "setup" } }, userId);
const submit = async (typed: string, userId?: string) => {
  const { replies } = await send({ customId: "voice-setup", isModalSubmit: yes, fields: { getTextInputValue: () => typed } }, userId);
  return { answer: String(replies.at(-1)?.content ?? replies.at(-1)), isPrivate: replies[0]?.ephemeral === true };
};

const logged: unknown[] = [];
beforeAll(() => initDb());
beforeEach(() => {
  vi.clearAllMocks();
  rmSync(dirname(FILE), { recursive: true, force: true });
  vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
  vi.stubEnv("ALLOWED_USER_IDS", FRIEND);
  vi.stubEnv("ANTHROPIC_API_KEY", "key"); // without one only the operator may use the bot
  vi.stubEnv("BOSON_API_KEY", "");
  open.mockResolvedValue({ close: vi.fn() });
  loadPackages.mockResolvedValue({});
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...line) => void logged.push(...line));
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("/voice setup", () => {
  it("asks for the key in a pop-up, also outside a server", async () => {
    const { modal, replies } = await command();
    expect(modal).toMatchObject({ custom_id: "voice-setup" });
    expect(JSON.stringify(modal)).toContain("boson.ai/workspace/api-key");
    expect(replies).toEqual([]);
  });

  it("saves a key that works, for the bot's user only, and comes to the operator", async () => {
    const { answer, isPrivate } = await submit(` ${KEY}\n`);
    expect(open.mock.calls[0][0]).toBe(KEY);
    expect(bosonKey()).toBe(KEY);
    expect(statSync(FILE).mode & 0o777).toBe(0o600);
    expect(attendAll).toHaveBeenCalledOnce();
    expect(isPrivate).toBe(true);
    expect(answer).toContain("✅");
    expect(answer + String(logged)).not.toContain(KEY);
  });

  it("keeps the old key when the new one does not work", async () => {
    await submit(KEY);
    open.mockRejectedValueOnce(new Error("Boson did not accept the API key"));
    expect((await submit("bai_another-key")).answer).toMatch(/did not accept.*Nothing was changed/);
    expect((await submit("two words")).answer).toContain("Nothing was changed");
    expect(open).toHaveBeenCalledTimes(2);
    expect(bosonKey()).toBe(KEY);
  });

  it("says when the machine cannot make calls", async () => {
    loadPackages.mockRejectedValueOnce(new Error("the voice packages are not installed"));
    expect((await submit(KEY)).answer).toMatch(/saved.*voice packages are not installed/s);
    expect(bosonKey()).toBe(KEY);
  });

  it("removes the saved key with an empty field", async () => {
    expect((await submit("")).answer).toContain("Nothing was changed");
    await submit(KEY);
    expect(JSON.stringify((await command()).modal)).toContain("empty");
    expect((await submit(" ")).answer).toContain("off");
    expect(existsSync(FILE)).toBe(false);
    expect(bosonKey()).toBeUndefined();
    expect(endAllCalls).toHaveBeenCalledOnce();
  });

  it("is for the operator only", async () => {
    const { modal, replies } = await command(FRIEND);
    expect(modal).toBeUndefined();
    expect(replies[0]).toMatchObject({ ephemeral: true, content: expect.stringContaining("operator") });
    expect((await submit(KEY, FRIEND)).answer).toContain("operator");
    expect(open).not.toHaveBeenCalled();
    expect(bosonKey()).toBeUndefined();
  });
});

describe("the key for voice calls", () => {
  it("is the saved one, and else the one in .env", async () => {
    vi.stubEnv("BOSON_API_KEY", "from-env");
    expect(bosonKey()).toBe("from-env");
    await submit(KEY);
    expect(bosonKey()).toBe(KEY);
    expect((await submit("")).answer).toContain(".env");
    expect(bosonKey()).toBe("from-env");
    expect(endAllCalls).not.toHaveBeenCalled();
  });

  it("survives a broken file, and closes one that others could read", async () => {
    vi.stubEnv("BOSON_API_KEY", "from-env");
    await submit(KEY);
    writeFileSync(FILE, "{");
    chmodSync(FILE, 0o644);
    expect(bosonKey()).toBe("from-env");
    await submit(KEY);
    expect(JSON.parse(readFileSync(FILE, "utf8"))).toEqual({ api_key: KEY });
    expect(statSync(FILE).mode & 0o777).toBe(0o600);
  });
});
