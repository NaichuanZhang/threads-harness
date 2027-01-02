// The key box: what is a key's name, who gets which, and what /keys shows and changes.
// An agent that asks for one is in keys-end-to-end.test.ts.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleKeyClick, handleKeys, keyChoices, listText } from "../../src/bot/keys.js";
import { allKeys, KEYS_FILE, keysForAgents, looksLikeKey, nameProblem, saveKey, valueFrom } from "../../src/keys/box.js";
import { HeldKeys } from "../../src/keys/held.js";
import { claudeOptions } from "../../src/providers/claude/session.js";
import { startAppServer } from "../../src/providers/codex/app-server.js";
import type { StartOptions } from "../../src/providers/types.js";
import { resetAppConfigCache } from "../../src/shared/config.js";
import { currentEnv } from "../../src/shared/current-env.js";
import { DATA_DIR, SKILLS_DIR } from "../../src/shared/paths.js";
import { bosonKey } from "../../src/voice/key.js";

const OPERATOR = "100000000000000001", ALLOWED = "100000000000000002";
const VALUE = "fake-value-0123456789";
let folder: string;
let version = 0;

function configure(more: object = {}): void {
  const file = path.join(folder, "config.json");
  writeFileSync(file, JSON.stringify({ discord: { operatorUserId: OPERATOR, allowedUserIds: [ALLOWED] }, ...more }) + " ".repeat(++version));
  vi.stubEnv("DISCORDCLAW_CONFIG", file);
  resetAppConfigCache();
}

beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "harness-keys-"));
  for (const name of ["OPERATOR_USER_ID", "ALLOWED_USER_IDS", "SPEECH_API_KEY", "BOSON_API_KEY"]) vi.stubEnv(name, undefined);
  vi.stubEnv("HOME", folder);
  rmSync(path.dirname(KEYS_FILE), { recursive: true, force: true });
  configure();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetAppConfigCache();
  rmSync(folder, { recursive: true, force: true });
});

describe("a key", () => {
  it.each(["OPENAI_API_KEY", "GITHUB_TOKEN", "STRAVA_CLIENT_ID", "DATABASE_URL", "AWS_SECRET_ACCESS_KEY", "GMAIL_APP_PASSWORD", "TWILIO_ACCOUNT_SID", "PGPASSWORD", "JIRA_PAT", "SMTP_PWD"])("can be called %s", (name) => expect(nameProblem(name)).toBeUndefined());

  it.each(["PATH", "NODE_OPTIONS", "LD_PRELOAD", "HTTPS_PROXY", "BASH_ENV", "openai_api_key", "KEY", "X=1_KEY", "DISCORD_BOT_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_BASE_URL", "PIP_INDEX_URL", "AWS_ENDPOINT_URL", `${"A".repeat(70)}_KEY`])(
    "cannot be called %s, which steers programs or the bot", (name) => expect(nameProblem(name)).toBeDefined());

  it("is taken as it was meant", () => {
    for (const typed of [VALUE, ` ${VALUE}\n`, `"${VALUE}"`, `SPEECH_API_KEY=${VALUE}`, `export SPEECH_API_KEY='${VALUE}'`]) expect(valueFrom("SPEECH_API_KEY", typed)).toBe(VALUE);
    expect(valueFrom("X_KEY", '{"a": "b"}')).toBe('{"a": "b"}');
    for (const typed of ["", "  ", '""', "a\0b", "x".repeat(9000)]) expect(() => valueFrom("X_KEY", typed)).toThrow();
  });

  it("is noticed when somebody pastes it into the chat, and a sentence or an address is not", () => {
    for (const text of [VALUE, `SPEECH_API_KEY=${VALUE}`, `SPEECH_API_KEY = ${VALUE}`, `key: ${VALUE}`, "aB3/dE5+gH7jK9mN1pQ3rS5tU7vW9xY1zA3bC5dE", "0123456789abcdef0123456789abcdef"]) expect(looksLikeKey(text), text).toBe(true);
    for (const text of ["I have to find it first", "https://example.com/some/long/address/1", "/home/bot/some/folder/file1", "~/some/folder/with/file1", "short1", "averyveryverylongwordindeed",
      "先用GPT4的结果继续做下去吧,等我找到了再给你谢谢", "screenshot-2027-01-01.png", "<:party_parrot:100000000000000001>", "the key is in 0123456789abcdef0123456789abcdef"]) expect(looksLikeKey(text), text).toBe(false);
  });
});

describe("who gets it", () => {
  it("agents and the bot, before one of the same name in .env, and nobody else on the machine can read it", () => {
    vi.stubEnv("SPEECH_API_KEY", "old");
    expect(currentEnv().SPEECH_API_KEY).toBe("old");
    saveKey("SPEECH_API_KEY", VALUE, true);
    expect(currentEnv().SPEECH_API_KEY).toBe(VALUE);
    expect(keysForAgents()).toEqual({ SPEECH_API_KEY: VALUE });
    expect(statSync(KEYS_FILE).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(KEYS_FILE)).mode & 0o777).toBe(0o700);
  });

  it("only the bot when it is for the bot, also when .env has one of that name", () => {
    saveKey("SPEECH_API_KEY", VALUE, false);
    saveKey("BOSON_API_KEY", VALUE, false);
    expect(currentEnv().SPEECH_API_KEY).toBe(VALUE);
    expect(keysForAgents()).toEqual({ SPEECH_API_KEY: undefined, BOSON_API_KEY: undefined });
    expect(bosonKey()).toBe(VALUE);
  });

  const start = { cwd: "/tmp", workspace: "/tmp", model: "claude-opus-5-5", instructions: "", tools: {}, tuning: {}, abort: new AbortController() } as unknown as StartOptions;

  it("Claude has it in its environment and nowhere that is written down or on a command line", () => {
    vi.stubEnv("OTHER_KEY", "of the bot");
    const { env, ...rest } = claudeOptions({ ...start, keys: { SPEECH_API_KEY: VALUE, OTHER_KEY: undefined } });
    expect(env).toMatchObject({ SPEECH_API_KEY: VALUE });
    expect(env!.OTHER_KEY).toBeUndefined();
    expect(JSON.stringify(rest)).not.toContain(VALUE);
  });

  it("Codex has it in its environment, and not what it is not to have", async () => {
    vi.stubEnv("OTHER_KEY", "of the bot");
    const [bin, seen] = [path.join(folder, "codex"), path.join(folder, "seen")];
    writeFileSync(bin, `#!/bin/sh\necho "[$SPEECH_API_KEY] [$OTHER_KEY]" > ${seen}\nexit 1\n`);
    chmodSync(bin, 0o755);
    vi.stubEnv("CODEX_BIN", bin);
    await startAppServer({ cwd: folder, keys: { SPEECH_API_KEY: VALUE, OTHER_KEY: undefined } }).catch(() => {});
    expect(readFileSync(seen, "utf8")).toBe(`[${VALUE}] []\n`);
  });

  it("nobody while the file cannot be read, which is said once and never overwrites it", () => {
    saveKey("SPEECH_API_KEY", VALUE, true);
    writeFileSync(KEYS_FILE, `{"SPEECH_API_KEY": ${VALUE}`);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    expect([keysForAgents(), keysForAgents()]).toEqual([{}, {}]);
    expect(said).toHaveBeenCalledTimes(1);
    expect(String(said.mock.calls)).not.toContain(VALUE);
    expect(() => saveKey("X_KEY", "1", true)).toThrow(/keys\.json in the data folder cannot be read/);
    expect(readFileSync(KEYS_FILE, "utf8")).toContain(VALUE);
  });

  it("Claude on a cloud account keeps its own sign-in, also with one from before", () => {
    saveKey("AWS_SECRET_ACCESS_KEY", VALUE, true);
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
    expect(nameProblem("AWS_SECRET_ACCESS_KEY")).toContain("cloud account");
    expect(keysForAgents()).toEqual({});
    expect(listText()).toContain("**Not used, because of what their name means to the bot:** `AWS_SECRET_ACCESS_KEY`");
    expect(() => saveKey("AWS_ACCESS_KEY_ID", VALUE, true)).toThrow();
  });
});

describe("an agent that runs", () => {
  const given: object[] = [];
  const live = { giveKeys: async (keys: object) => void given.push(keys) };
  beforeEach(() => void given.splice(0));

  it("gets what is new and does not have to start again for it", async () => {
    vi.stubEnv("IN_ENV_KEY", "from .env");
    const held = new HeldKeys();
    expect(held.isOld).toBe(false);
    expect([held.has("IN_ENV_KEY"), held.has("SPEECH_API_KEY")]).toEqual([true, false]);
    saveKey("SPEECH_API_KEY", VALUE, true);
    saveKey("SERVER_KEY", VALUE, false); // nothing of it changes for the agent
    expect(held.isOld).toBe(true);
    await held.giveTo(live);
    await held.giveTo(live); // nothing new
    expect(given).toEqual([{ SPEECH_API_KEY: VALUE }]);
    expect([held.isOld, held.has("SPEECH_API_KEY")]).toEqual([false, true]);
  });

  it("starts again when it cannot take one, when one is taken away, and when a server of the config reads it", async () => {
    saveKey("SPEECH_API_KEY", VALUE, true);
    const codex = new HeldKeys();
    saveKey("OTHER_KEY", VALUE, true);
    await codex.giveTo({});
    expect(codex.isOld).toBe(true);

    const claude = new HeldKeys();
    saveKey("SPEECH_API_KEY", VALUE, false);
    await claude.giveTo(live);
    expect(claude.isOld).toBe(true);

    configure({ mcpServers: { notes: { command: "true", env: { TOKEN: "${NOTES_TOKEN}" } } } });
    const withServer = new HeldKeys();
    saveKey("NOTES_TOKEN", VALUE, true);
    await withServer.giveTo(live);
    expect(withServer.isOld).toBe(true);
  });

  it("does not hold up the others when it hangs", async () => {
    vi.useFakeTimers();
    const held = new HeldKeys();
    saveKey("SPEECH_API_KEY", VALUE, true);
    const done = held.giveTo({ giveKeys: () => new Promise(() => {}) }).then(() => "given", (err: Error) => err.message);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await done).toBe("it does not answer");
    expect(held.isOld).toBe(true);
    vi.useRealTimers();
  });
});

describe("/keys", () => {
  function command(what: string, options: Record<string, string> = {}, userId = OPERATOR) {
    return { user: { id: userId }, options: { getSubcommand: () => what, getString: (name: string) => options[name] ?? null }, reply: vi.fn(), showModal: vi.fn() };
  }
  const say = async (...args: Parameters<typeof command>) => {
    const one = command(...args);
    await handleKeys(one as never);
    return String(one.reply.mock.calls[0]?.[0].content ?? "");
  };
  /** Opens the pop-up of /keys set and sends it in. */
  async function set(options: Record<string, string>, typed: string): Promise<string> {
    const one = command("set", options);
    await handleKeys(one as never);
    const popUp = one.showModal.mock.calls[0]![0];
    const click = { customId: popUp.custom_id, user: { id: OPERATOR }, isButton: () => false, fields: { getTextInputValue: () => typed }, deferReply: vi.fn(), editReply: vi.fn() };
    await handleKeyClick(click as never);
    return String(click.editReply.mock.calls[0]![0]);
  }

  it("is for the operator only, the suggestions too", async () => {
    saveKey("SPEECH_API_KEY", VALUE, true);
    for (const what of ["list", "set", "remove"]) expect(await say(what, { name: "SPEECH_API_KEY" }, ALLOWED)).toContain("for the operator");
    expect(keyChoices(ALLOWED, "", "remove")).toEqual([]);
    expect(keyChoices(OPERATOR, "spe", "remove")).toEqual([{ name: "SPEECH_API_KEY", value: "SPEECH_API_KEY" }]);
    expect(allKeys()).toHaveProperty("SPEECH_API_KEY");
  });

  it("adds, replaces, changes who gets it, and removes, and never shows a value", async () => {
    const said = [
      await set({ name: "speech_api_key" }, VALUE),
      await set({ name: "SPEECH_API_KEY", for: "bot" }, ""), // empty keeps the one that is there
      listText(),
    ];
    expect(allKeys().SPEECH_API_KEY).toMatchObject({ value: VALUE, agents: false });
    said.push(await set({ name: "SPEECH_API_KEY" }, `${VALUE}-2`));
    expect(allKeys().SPEECH_API_KEY).toMatchObject({ value: `${VALUE}-2`, agents: false }); // as it was
    said.push(await set({ name: "OTHER_KEY" }, ""));
    expect(said.at(-1)).toContain("Nothing was entered");
    said.push(await say("remove", { name: "SPEECH_API_KEY" }), await say("remove", { name: "SPEECH_API_KEY" }));
    expect(said.at(-1)).toContain("There is no key");
    expect(allKeys()).toEqual({});
    expect(said.join("\n")).not.toContain(VALUE);
    expect(said[1]).toContain("one that goes looking can still find it");
    expect(await say("set", { name: "NODE_OPTIONS" })).toContain("A key's name");
  });

  it("finds what nobody has registered: in skills, in sign-ins, and what is missing", () => {
    const files = { "mail/creds.json": "{}", "shop/cookies.json": "[]", "shop/node_modules/x/token": "1", "art/design-tokens.css": "1", "art/SKILL.md": "1", "shop/auth.json": "" };
    for (const [name, text] of Object.entries({ ...files })) {
      mkdirSync(path.dirname(path.join(SKILLS_DIR, name)), { recursive: true });
      writeFileSync(path.join(SKILLS_DIR, name), text);
    }
    configure({ mcpServers: { notes: { command: "true", env: { TOKEN: "${NOTES_TOKEN}" } } } });
    const text = listText();
    for (const folderName of ["mail", "shop", "art"]) rmSync(path.join(SKILLS_DIR, folderName), { recursive: true });
    expect(text).toContain("**Missing:** `NOTES_TOKEN` (notes)");
    expect(text).toContain("**Files in skills that look like keys:** `mail/creds.json`, `shop/cookies.json`\n".trim());
    expect(text).not.toMatch(/node_modules|design-tokens|auth\.json/);
    expect(keyChoices(OPERATOR, "", "set")).toEqual([{ name: "NOTES_TOKEN", value: "NOTES_TOKEN" }]);
    saveKey("NOTES_TOKEN", VALUE, false);
    expect(listText()).not.toContain("Missing");
  });

  it("fits into a message, however many there are", () => {
    for (let n = 0; n < 60; n++) saveKey(`A_RATHER_LONG_NAME_FOR_A_SERVICE_${n}_API_KEY`, "1", n % 2 === 0);
    expect(listText().length).toBeLessThanOrEqual(2000);
    expect(DATA_DIR).toBeTruthy();
  });
});
