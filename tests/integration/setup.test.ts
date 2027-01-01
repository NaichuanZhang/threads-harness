import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appIdFromToken } from "../../src/setup/discord-app.js";
import { inviteUrl } from "../../src/shared/invite.js";
import { setEnvValue, unsetEnvValue } from "../../src/setup/env-file.js";
import { terminalPrompts, type Prompts } from "../../src/setup/prompts.js";
import { runSetup, type SetupPaths } from "../../src/setup/run.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const APP_ID = "111111111111111111";
const OWNER_ID = "222222222222222222";
const OTHER_ID = "333333333333333333";
// Built at runtime, so a secret scan does not take them for real ones.
const token = (name: string) => [Buffer.from(APP_ID).toString("base64url"), "fake", name].join(".");
const TOKEN = token("good");
const KEY = ["fake", "anthropic", "key"].join("-");

const INTENT_ON = 1 << 19;

let dir: string;
let paths: SetupPaths;
/** What the stand-in Discord and Anthropic answer. A test changes what it needs. */
let world: {
  tokens: string[];
  keys: string[];
  flags: number[];
  guilds: string[][];
  team: unknown;
  offline: boolean;
  requests: string[];
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-setup-"));
  paths = {
    env: join(dir, ".env"),
    envTemplate: join(ROOT, ".env.example"),
    config: join(dir, "data", "config.json"),
    configTemplate: join(ROOT, "config.example.json"),
  };
  world = { tokens: [TOKEN], keys: [KEY], flags: [INTENT_ON], guilds: [["Home"]], team: null, offline: false, requests: [] };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The next value, staying on the last one. */
const next = <T,>(values: T[]): T => (values.length > 1 ? values.shift()! : values[0]);

const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const headers = new Headers(init?.headers);
  world.requests.push(url.origin + url.pathname);
  if (world.offline) throw new TypeError("fetch failed");
  const reply = (status: number, body: unknown) => Response.json(body, { status });
  if (url.host === "discord.com") {
    const known = world.tokens.some((t) => headers.get("authorization") === `Bot ${t}`);
    if (!known) return reply(401, { message: "401: Unauthorized", code: 0 });
    if (url.pathname.endsWith("/applications/@me")) {
      return reply(200, {
        id: APP_ID,
        name: "Helper",
        flags: next(world.flags),
        owner: { id: OWNER_ID, username: "sam" },
        team: world.team,
      });
    }
    if (url.pathname.endsWith("/users/@me/guilds")) {
      return reply(200, next(world.guilds).map((name, i) => ({ id: String(i), name })));
    }
  }
  if (url.pathname.endsWith("/v1/models")) {
    return world.keys.includes(headers.get("x-api-key") ?? "") ? reply(200, { data: [] }) : reply(401, {});
  }
  return reply(404, {});
}) as typeof fetch;

type Answer = string | boolean | (() => string | boolean);

/** Answers questions in order. Each entry names the question it expects, so a changed order fails loudly. */
function scripted(answers: [RegExp, Answer][]) {
  const left = [...answers];
  const said: string[] = [];
  /** Answers that a terminal would have shown while they were typed. */
  const shown: unknown[] = [];
  const answer = (question: string) => {
    said.push(question);
    const entry = left.shift();
    if (!entry || !entry[0].test(question)) throw new Error(`Unexpected question: ${question}`);
    return typeof entry[1] === "function" ? entry[1]() : entry[1];
  };
  const prompts: Prompts = {
    say: (text) => void said.push(text),
    ask: async (question) => {
      const typed = answer(question) as string;
      shown.push(typed);
      return typed;
    },
    secret: async (question) => answer(question) as string,
    confirm: async (question) => answer(question) as boolean,
  };
  return { prompts, left, shown, output: () => said.join("\n") };
}

async function setup(answers: [RegExp, Answer][], shellEnv: NodeJS.ProcessEnv = {}) {
  const script = scripted(answers);
  await runSetup({ prompts: script.prompts, fetch: fakeFetch, paths, shellEnv });
  expect(script.left).toEqual([]);
  return {
    env: parse(readFileSync(paths.env)),
    config: JSON.parse(readFileSync(paths.config, "utf8")),
    output: script.output(),
    shown: script.shown,
  };
}

describe("first run", () => {
  it("writes both files from a token, a key and one yes", async () => {
    const { env, config, output } = await setup([
      [/bot token/i, TOKEN],
      [/sam.*222222222222222222/s, true],
      [/anthropic api key/i, KEY],
    ]);
    expect(env.DISCORD_BOT_TOKEN).toBe(TOKEN);
    expect(env.ANTHROPIC_API_KEY).toBe(KEY);
    // Those belonged to the dashboard: a new install would be told to remove them.
    expect(Object.keys(env).filter((name) => name.startsWith("GATEWAY_"))).toEqual([]);
    expect(config.discord.operatorUserId).toBe(OWNER_ID);
    // The rest of both templates is still there to edit later.
    expect(readFileSync(paths.env, "utf8")).toContain("# SESSION_TTL_HOURS=24");
    expect(config.localLlm.baseUrl).toBe("http://localhost:8080");
    expect(output).toContain("npm run dev");
  });

  it("keeps the secrets out of the output and the file private", async () => {
    const { output, shown } = await setup([[/bot token/i, TOKEN], [/sam/, true], [/api key/i, KEY]]);
    for (const secret of [TOKEN, KEY]) expect(output).not.toContain(secret);
    expect(shown).toEqual([]);
    expect(statSync(paths.env).mode & 0o777).toBe(0o600);
  });

  it("asks again after a malformed token, a rejected token and a rejected key", async () => {
    const { env, output } = await setup([
      [/bot token/i, "not a token"],
      [/bot token/i, token("revoked")],
      [/bot token/i, TOKEN],
      [/sam/, true],
      [/api key/i, "wrong-key"],
      [/api key/i, KEY],
    ]);
    expect(env.DISCORD_BOT_TOKEN).toBe(TOKEN);
    expect(env.ANTHROPIC_API_KEY).toBe(KEY);
    expect(output).toMatch(/does not look like a bot token/);
    expect(output).toMatch(/Discord rejected/);
    expect(output).toMatch(/rejected that key/);
  });

  it("waits until Message Content Intent is on", async () => {
    world.flags = [0, 0, INTENT_ON];
    const { output } = await setup([
      [/bot token/i, TOKEN],
      [/message content intent.*enter/is, ""],
      [/still off.*enter/is, ""],
      [/sam/, true],
      [/api key/i, KEY],
    ]);
    expect(output).toContain(`https://discord.com/developers/applications/${APP_ID}/bot`);
  });

  it("prints the invite link and waits until the bot is in a server", async () => {
    world.guilds = [[], [], ["Home"]];
    const { output } = await setup([
      [/bot token/i, TOKEN],
      [/sam/, true],
      [/api key/i, KEY],
      [/add the bot.*enter/is, ""],
      [/not in a server yet.*enter/is, ""],
    ]);
    expect(output).toContain(inviteUrl(APP_ID));
    expect(output).toMatch(/is in: Home/);
  });

  it("lets both waits be skipped", async () => {
    world.flags = [0];
    world.guilds = [[]];
    const { output } = await setup([
      [/bot token/i, TOKEN],
      [/message content intent/i, "skip"],
      [/sam/, true],
      [/api key/i, KEY],
      [/add the bot/i, "skip"],
    ]);
    expect(output).toMatch(/will not start until .*Message Content Intent/i);
  });
});

describe("who the operator is", () => {
  it("takes another id when the app's owner is someone else, and refuses the example id", async () => {
    const { config } = await setup([
      [/bot token/i, TOKEN],
      [/sam/, false],
      [/your discord user id/i, "sam"],
      [/your discord user id/i, "100000000000000001"],
      [/your discord user id/i, OTHER_ID],
      [/api key/i, KEY],
    ]);
    expect(config.discord.operatorUserId).toBe(OTHER_ID);
  });

  it("offers the owner of the team, not the team itself", async () => {
    world.team = {
      id: "444444444444444444",
      owner_user_id: OTHER_ID,
      members: [{ user: { id: OTHER_ID, username: "alex" } }],
    };
    const { config } = await setup([[/bot token/i, TOKEN], [/alex.*333333333333333333/s, true], [/api key/i, KEY]]);
    expect(config.discord.operatorUserId).toBe(OTHER_ID);
  });

  it("does not ask when OPERATOR_USER_ID in .env already decides it, read the way the bot reads it", async () => {
    writeFileSync(paths.env, `OPERATOR_USER_ID="nobody, ${OTHER_ID},${OWNER_ID}"\n`);
    const { config, output } = await setup([[/bot token/i, TOKEN], [/api key/i, KEY]]);
    expect(config.discord.operatorUserId).toBe(OTHER_ID);
    expect(output).toMatch(/OPERATOR_USER_ID in \.env.*333333333333333333/);
  });

  it("never lets OPERATOR_USER_ID replace the operator saved in config.json", async () => {
    await setup([[/bot token/i, TOKEN], [/sam/, true], [/api key/i, KEY]]);
    writeFileSync(paths.env, readFileSync(paths.env, "utf8") + `OPERATOR_USER_ID=${OTHER_ID}\n`);
    const { config } = await setup([[/keep.*token/i, true], [/keep.*key/i, true]]);
    expect(config.discord.operatorUserId).toBe(OWNER_ID);
  });

  it("only warns about an OPERATOR_USER_ID that is set in the terminal", async () => {
    const { config, output } = await setup([[/bot token/i, TOKEN], [/sam/, true], [/api key/i, KEY]], {
      OPERATOR_USER_ID: OTHER_ID,
    });
    expect(config.discord.operatorUserId).toBe(OWNER_ID);
    expect(output).toMatch(/This terminal also sets OPERATOR_USER_ID/);
  });

  it("asks when OPERATOR_USER_ID is not an id, which the bot ignores too", async () => {
    writeFileSync(paths.env, "OPERATOR_USER_ID=me\n");
    const { config } = await setup([[/bot token/i, TOKEN], [/sam/, true], [/api key/i, KEY]]);
    expect(config.discord.operatorUserId).toBe(OWNER_ID);
  });
});

describe("Anthropic access", () => {
  it("can be skipped, without leaving the example key behind as if it were real", async () => {
    const { env, output } = await setup([[/bot token/i, TOKEN], [/sam/, true], [/api key/i, "skip"]]);
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(output).toMatch(/cannot answer until/);
  });

  it("knows the bot can answer when a key is skipped but .env has a cloud account", async () => {
    writeFileSync(paths.env, "CLAUDE_CODE_USE_BEDROCK=1\n");
    const skip: [RegExp, Answer][] = [[/bot token/i, TOKEN], [/sam/, true], [/api key/i, "skip"]];
    const { env, output } = await setup(skip);
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBe("1");
    expect(output).toMatch(/cloud account.*type skip/);
    expect(output).not.toMatch(/cannot answer until/);

    rmSync(paths.env);
    writeFileSync(paths.env, "CLAUDE_CODE_USE_BEDROCK=0\n");
    expect((await setup([skip[0], [/keep/i, true], skip[2]])).output).toMatch(/Unless you set up Codex [\s\S]*cannot answer until [\s\S]*cloud account/);
  });

  it("says that a cloud account in .env wins over the key or proxy it just accepted", async () => {
    world.keys = [KEY, "proxy-token"];
    const wins = /accepts it\.\nBut \.env also turns on a cloud account \(CLAUDE_CODE_USE_BEDROCK\)/;
    const start: [RegExp, Answer][] = [[/bot token/i, TOKEN], [/sam/, true]];
    const again: [RegExp, Answer][] = [[/keep.*token/i, true], [/keep.*222222222222222222/i, true]];
    writeFileSync(paths.env, "CLAUDE_CODE_USE_BEDROCK=1\nCLAUDE_CODE_USE_VERTEX=0\n");
    expect((await setup([...start, [/api key/i, KEY]])).output).toMatch(wins);
    expect((await setup([...again, [/keep.*key/i, true]])).output).toMatch(wins);
    const proxy: [RegExp, Answer][] = [[/api key/i, ""], [/proxy url/i, "https://proxy.example.com"], [/proxy token/i, "proxy-token"]];
    expect((await setup([...again, [/keep.*key/i, false], ...proxy])).output).toMatch(wins);

    writeFileSync(paths.env, readFileSync(paths.env, "utf8").replace("BEDROCK=1", "BEDROCK=0"));
    expect((await setup([...again, [/keep.*proxy/i, true]])).output).not.toMatch(/turns on a cloud account/);
  });

  it("takes a proxy instead of a key", async () => {
    world.keys = ["proxy-token"];
    const { env } = await setup([
      [/bot token/i, TOKEN],
      [/sam/, true],
      [/api key/i, ""],
      [/proxy url/i, "proxy.example.com"],
      [/proxy url/i, "https://proxy.example.com"],
      [/proxy token/i, "proxy-token"],
    ]);
    expect(env.ANTHROPIC_BASE_URL).toBe("https://proxy.example.com");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("proxy-token");
    // Not the template's placeholder: a session would see it as a real key.
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(world.requests).toContain("https://proxy.example.com/v1/models");
  });

  it("drops a /v1 at the end of the proxy URL: the clients add it themselves", async () => {
    world.keys = ["proxy-token"];
    const { env } = await setup([
      [/bot token/i, TOKEN],
      [/sam/, true],
      [/api key/i, ""],
      [/proxy url/i, "https://proxy.example.com/llm/v1/"],
      [/proxy token/i, "proxy-token"],
    ]);
    expect(env.ANTHROPIC_BASE_URL).toBe("https://proxy.example.com/llm");
  });

  it("asks before saving what it could not check, and keeps a working key until then", async () => {
    await setup([[/bot token/i, TOKEN], [/sam/, true], [/api key/i, KEY]]);
    const mistyped: [RegExp, Answer][] = [
      [/keep.*token/i, true],
      [/keep.*222222222222222222/i, true],
      [/keep.*key/i, false],
      [/api key/i, ""],
      [/proxy url/i, "https://proxy.example.com"],
      [/proxy token/i, () => ((world.offline = true), "proxy-token")],
      [/could not check.*save it anyway/is, () => ((world.offline = false), false)],
    ];
    const { env, output } = await setup([...mistyped, [/api key/i, "skip"]]);
    expect(env.ANTHROPIC_API_KEY).toBe(KEY);
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    // Skipping leaves the old key in place, so the bot can answer.
    expect(output).not.toMatch(/cannot answer until/);

    mistyped[mistyped.length - 1][1] = () => ((world.offline = false), true);
    expect((await setup(mistyped)).env.ANTHROPIC_BASE_URL).toBe("https://proxy.example.com");
  });

  it("drops the old proxy when a key replaces it, so the key is not sent there", async () => {
    writeFileSync(paths.env, "ANTHROPIC_BASE_URL=https://proxy.example.com\nANTHROPIC_AUTH_TOKEN=old\n");
    const { env } = await setup([
      [/bot token/i, TOKEN],
      [/sam/, true],
      [/keep.*proxy\.example\.com/i, false],
      [/api key/i, KEY],
    ]);
    expect(env.ANTHROPIC_API_KEY).toBe(KEY);
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(world.requests.filter((r) => r.includes("proxy"))).toEqual([]);
  });
});

describe("running it again", () => {
  const own = {
    discord: { operatorUserId: OTHER_ID, allowedUserIds: [OWNER_ID], mentionOnlyGuildIds: [], guestThreads: [] },
    mcpServers: { docs: { type: "http", url: "https://example.com/mcp" } },
  };

  async function configured() {
    await setup([[/bot token/i, TOKEN], [/sam/, true], [/api key/i, KEY]]);
    writeFileSync(paths.config, JSON.stringify(own));
    writeFileSync(paths.env, readFileSync(paths.env, "utf8") + "MY_OWN_SETTING=kept # really\n");
    return readFileSync(paths.env, "utf8");
  }

  it("changes nothing when every answer is keep", async () => {
    const before = await configured();
    const { config, output } = await setup([[/keep.*token/i, true], [/keep.*333333333333333333/i, true], [/keep.*key/i, true]]);
    expect(readFileSync(paths.env, "utf8")).toBe(before);
    expect(config).toEqual(own);
    expect(output).toMatch(/already running, stop it and start it again.*\/restart can keep/);
  });

  it("does not reformat a line whose value stays the same", async () => {
    await configured();
    const own = readFileSync(paths.env, "utf8").replace(`DISCORD_BOT_TOKEN=${TOKEN}`, `DISCORD_BOT_TOKEN="${TOKEN}" # main bot`);
    writeFileSync(paths.env, own);
    await setup([[/keep.*token/i, true], [/keep.*333333333333333333/i, true], [/keep.*key/i, true]]);
    expect(readFileSync(paths.env, "utf8")).toBe(own);
  });

  it("keeps edits made to both files while it was waiting for an answer", async () => {
    const { env, config } = await setup([
      [/bot token/i, TOKEN],
      [
        /sam/,
        () => {
          writeFileSync(paths.env, readFileSync(paths.env, "utf8") + "BROWSER_ENABLED=1\n");
          mkdirSync(join(dir, "data"), { recursive: true });
          writeFileSync(paths.config, JSON.stringify({ mcpServers: own.mcpServers }));
          return true;
        },
      ],
      [/api key/i, KEY],
    ]);
    expect(env).toMatchObject({ BROWSER_ENABLED: "1", ANTHROPIC_API_KEY: KEY });
    expect(config).toEqual({ mcpServers: own.mcpServers, discord: { operatorUserId: OWNER_ID } });
  });

  it("asks for a new token when Discord no longer accepts the saved one", async () => {
    await configured();
    world.tokens = [token("new")];
    const { env } = await setup([
      [/keep.*token/i, true],
      [/bot token/i, token("new")],
      [/keep.*333333333333333333/i, true],
      [/keep.*key/i, true],
    ]);
    expect(env.DISCORD_BOT_TOKEN).toBe(token("new"));
    expect(env.MY_OWN_SETTING).toBe("kept");
  });

  it("picks up after stopping halfway", async () => {
    await expect(setup([[/bot token/i, TOKEN]])).rejects.toThrow(/Unexpected question/);
    const { config } = await setup([[/keep.*token/i, true], [/sam/, true], [/api key/i, KEY]]);
    expect(config.discord.operatorUserId).toBe(OWNER_ID);
  });

  it("stops before asking anything when config.json cannot be read, and leaves it alone", async () => {
    await configured();
    for (const broken of ["{ not json", '{"discord":{"operatorUserID":"1"}}']) {
      writeFileSync(paths.config, broken);
      await expect(setup([])).rejects.toThrow(/config\.json/);
      expect(readFileSync(paths.config, "utf8")).toBe(broken);
    }
  });
});

describe("when something is in the way", () => {
  it("says so when Discord cannot be reached, and saves nothing", async () => {
    world.offline = true;
    await expect(setup([[/bot token/i, TOKEN]])).rejects.toThrow(/Could not reach Discord/);
    expect(() => statSync(paths.env)).toThrow();
  });

  it("warns about settings in the terminal that win over .env", async () => {
    const { output } = await setup([[/bot token/i, TOKEN], [/sam/, true], [/api key/i, KEY]], {
      ANTHROPIC_BASE_URL: "https://proxy.example.com",
      ANTHROPIC_API_KEY: KEY,
    });
    expect(output).toMatch(/This terminal also sets ANTHROPIC_BASE_URL/);
    expect(output).not.toMatch(/also sets.*ANTHROPIC_API_KEY/);
    expect(output).not.toContain("https://proxy.example.com");
  });

  it("warns about a cloud account that only the terminal turns on: it wins over the saved key", async () => {
    writeFileSync(paths.env, "CLAUDE_CODE_USE_VERTEX=1\nCLAUDE_CODE_USE_FOUNDRY=0\n");
    const { output } = await setup([[/bot token/i, TOKEN], [/sam/, true], [/api key/i, KEY]], {
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "true",
      CLAUDE_CODE_USE_FOUNDRY: "1",
      CLAUDE_CODE_USE_MANTLE: "0",
    });
    expect(output).toContain("This terminal also sets CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_USE_FOUNDRY, which wins over");
    expect(output).toContain("unset CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_FOUNDRY");
  });

  it("warns about a model in the terminal, without showing it", async () => {
    const { output } = await setup([[/bot token/i, TOKEN], [/sam/, true], [/api key/i, KEY]], {
      ANTHROPIC_MODEL: "some-model",
      CLAUDE_CODE_USE_BEDROCK: "1",
    });
    expect(output).toMatch(/unset ANTHROPIC_MODEL CLAUDE_CODE_USE_BEDROCK$/m);
    expect(output).not.toContain("some-model");
  });
});

describe("the terminal", () => {
  it("shows what is typed, except for a secret", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const prompts = terminalPrompts(() => {}, { input, output });
    const type = <T,>(text: string, answer: Promise<T>) => (input.write(`${text}\r`), answer);

    expect(await type("visible-1", prompts.ask("Name?"))).toBe("visible-1");
    expect(await type("hidden-1", prompts.secret("Token?"))).toBe("hidden-1");
    expect(await type("visible-2", prompts.ask("Again?"))).toBe("visible-2");
    expect(await type("", prompts.confirm("Sure?"))).toBe(true);
    expect(await type("", prompts.confirm("Really?", false))).toBe(false);
    expect(await type("Y", prompts.confirm("Really?", false))).toBe(true);
    prompts.close();

    const screen = String(output.read());
    for (const text of ["visible-1", "Token?", "visible-2", "Sure? [Y/n]", "Really? [y/N]"]) expect(screen).toContain(text);
    expect(screen).not.toContain("hidden-1");
  });
});

describe("helpers", () => {
  it("reads the app id out of a token", () => {
    expect(appIdFromToken(TOKEN)).toBe(APP_ID);
    for (const bad of ["", "abc", "your_discord_bot_token_here", `${APP_ID}.a.b`, `${TOKEN} x`]) {
      expect(appIdFromToken(bad)).toBeNull();
    }
  });

  it("asks for exactly the permissions docs/configuration.md lists", () => {
    const url = new URL(inviteUrl(APP_ID));
    expect(url.searchParams.get("client_id")).toBe(APP_ID);
    expect(url.searchParams.get("scope")).toBe("bot applications.commands");
    // View Channels, Send Messages, Embed Links, Attach Files, Read Message History,
    // Add Reactions, Manage Threads, Create Public Threads, Send Messages in Threads, Create Polls,
    // Send Voice Messages, Pin Messages, Create Events, Connect, Speak
    const bits = [10, 11, 14, 15, 16, 6, 34, 35, 38, 49, 46, 51, 44, 20, 21].reduce((sum, bit) => sum | (1n << BigInt(bit)), 0n);
    expect(url.searchParams.get("permissions")).toBe(bits.toString());
  });

  it("replaces an active line, else a commented one, else adds one", () => {
    expect(setEnvValue("A=1\n# B=x\n", "A", "2")).toBe("A=2\n# B=x\n");
    expect(setEnvValue("A=1\n# B=x\n", "B", "2")).toBe("A=1\nB=2\n");
    expect(setEnvValue("# A=old\nA=1\n", "A", "2")).toBe("# A=old\nA=2\n");
    expect(setEnvValue("A=1", "C", "3")).toBe("A=1\nC=3\n");
    // The last one wins for dotenv and the first for nobody, so none may stay behind.
    expect(parse(setEnvValue("A=1\nexport A=9\n", "A", "2"))).toEqual({ A: "2" });
    expect(setEnvValue("AB=1\n", "B", "2")).toBe("AB=1\nB=2\n");
  });

  it("removes a value without leaving it in a comment", () => {
    expect(unsetEnvValue("A=secret\nB=1\n", "A")).toBe("# A=\nB=1\n");
    expect(unsetEnvValue("B=1\n", "A")).toBe("B=1\n");
  });

  it("refuses a value that .env, bash and systemd would read differently", () => {
    for (const bad of ["a b", "a#b", "a$b", 'a"b', "a\nB=1", "a;b", "a`b"]) {
      expect(() => setEnvValue("", "A", bad)).toThrow();
    }
  });
});
