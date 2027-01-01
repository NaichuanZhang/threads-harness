// A channel's project: where its threads work. Real folders, real git and the
// real command handler. Only query() and the Discord objects are stand-ins.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChannelType } from "discord.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const OPERATOR = "100000000000000001";
const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "project-")));
const home = path.join(base, "home");
mkdirSync(home);
vi.stubEnv("HOME", home);
vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
// Nothing here may reach the network.
vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "test");
vi.stubEnv("THREAD_AUTO_TITLE", "0");
vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");

const children: Array<{ options: Record<string, any>; heard: string[] }> = [];

vi.mock("@anthropic-ai/claude-agent-sdk", async (orig) => ({
  ...((await orig()) as object),
  query: ({ prompt, options }: { prompt: AsyncIterable<any>; options: Record<string, any> }) => {
    const child = { options, heard: [] as string[] };
    children.push(child);
    const said = { session_id: options.resume ?? randomUUID(), parent_tool_use_id: null };
    const gen = (async function* () {
      for await (const message of prompt) {
        child.heard.push(JSON.stringify(message.message.content));
        yield { type: "system", subtype: "init", ...said, model: "claude-opus-5-5", tools: [], capabilities: [] };
        yield { type: "assistant", ...said, message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Answered." }] } };
        yield { type: "result", subtype: "success", is_error: false, ...said, result: "ok" };
      }
    })();
    return Object.assign(gen, { interrupt: async () => undefined, close: () => {} });
  },
}));

/** Set to keep `git worktree add` waiting, as with a large repository. */
let hold: Promise<void> | undefined;
let adding = 0;
vi.mock("../../src/sdk/git.js", async (orig) => {
  const { git } = (await orig()) as typeof import("../../src/sdk/git.js");
  return {
    git: async (dir: string, ...args: string[]) => {
      if (args[1] === "add") {
        adding++;
        await hold;
      }
      return git(dir, ...args);
    },
  };
});

const { getChannelConfig, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { handleInteraction } = await import("../../src/bot/commands.js");
const { claudeProjectDir } = await import("../../src/providers/claude/transcripts.js");
const { sdkSessionDir, seedNotes } = await import("../../src/sdk/session-dirs.js");
const { PROJECT_ROOT } = await import("../../src/shared/paths.js");
const sdk = await import("../../src/sdk/session.js");
const { withoutPaths } = await import("../../src/sdk/work-dir.js");

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** A folder with one file in it, in git when `repo` is set. */
function folder(name: string, repo = true): string {
  const dir = path.join(base, name);
  // Committed once and copied: a commit can take seconds where hooks are set for the whole machine.
  if (repo && name !== "template") {
    const template = path.join(base, "template");
    cpSync(existsSync(template) ? template : folder("template"), dir, { recursive: true });
    return dir;
  }
  mkdirSync(path.join(dir, "packages/web"), { recursive: true });
  writeFileSync(path.join(dir, "packages/web/page.txt"), "one");
  if (repo) {
    git(dir, "init", "-q", "-b", "main");
    commit(dir, "first");
    git(dir, "checkout", "-q", "-b", "work");
    writeFileSync(path.join(dir, "new.txt"), "work");
    commit(dir, "work");
    git(dir, "checkout", "-q", "main");
  }
  return dir;
}
function commit(dir: string, message: string): void {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
}
/** As if someone had committed new.txt in a worktree. Returns that commit. */
function addWork(dir: string): string {
  git(dir, "merge", "-q", "--ff-only", "work");
  git(dir, "branch", "-q", "-D", "work");
  return git(dir, "rev-parse", "HEAD");
}

let n = 0;
let channelId: string;
let said: string[];
const thread = (name: string) => `${channelId}-${name}`;
const settings = (id: string) => getChannelConfig(id)?.settings as Record<string, any> | undefined;

function submit(name: string, text = "hello", parentId = channelId): void {
  sdk.submitToSdkSession(
    { id: thread(name), parentId, send: async (line) => ({ id: String(said.push(line)), edit: async () => {} }) },
    { text, userId: OPERATOR, userName: "someone" },
  );
}

/** Say something in a thread, and return the agent that heard it. */
async function say(name: string, text = "hello", parentId = channelId) {
  const count = children.length;
  const lines = said.length;
  submit(name, text, parentId);
  await vi.waitFor(() => {
    if (!said.slice(lines).some((line) => /Answered|⚠️/.test(line))) throw new Error(`no answer: ${said.join(" | ")}`);
  }, { timeout: 10_000, interval: 5 });
  return children.slice(count).at(-1);
}
const close = (name: string) => sdk.stopSdkSession(thread(name));

interface Reply { content?: string; embeds?: Array<{ toJSON(): { fields?: Array<{ name: string; value: string }> } }> }

async function command(commandName: string, options: Record<string, unknown> = {}, place: Record<string, unknown> = {}): Promise<Reply> {
  let reply: Reply = {};
  const get = (name: string) => options[name] ?? null;
  const no = () => false;
  const record = async (r: Reply | string) => void (reply = typeof r === "string" ? { content: r } : r);
  await handleInteraction({
    commandName, guildId: "100000000000000003", channelId, inGuild: () => true,
    user: { id: OPERATOR, tag: "someone", username: "someone" },
    channel: { isThread: no },
    isAutocomplete: no, isButton: no, isStringSelectMenu: no, isModalSubmit: no, isRepliable: () => true, isChatInputCommand: () => true,
    options: { getString: get, getBoolean: get, getInteger: get, getAttachment: get, getChannel: get, getSubcommand: () => options.subcommand },
    deferReply: async () => {}, reply: record, editReply: record,
    ...place,
  } as never);
  return reply;
}
const setProject = async (project: { path?: string; worktrees?: boolean }, place?: Record<string, unknown>) =>
  (await command("config", { subcommand: "set-project", ...project }, place)).content!;
const inThread = (name: string) => ({ channelId: thread(name), channel: { isThread: () => true, parentId: channelId } });

beforeAll(() => initDb());
afterAll(() => rmSync(base, { recursive: true, force: true }));
beforeEach(() => {
  channelId = `project-${++n}`;
  said = [];
});
afterEach(() => sdk.stopAllSdkSessions());

describe("a channel without a project", () => {
  it("leaves each thread in its own folder", async () => {
    expect((await say("a"))!.options.cwd).toBe(sdkSessionDir(thread("a"), channelId));
    expect(settings(thread("a"))).not.toHaveProperty("workDir");
    expect(said.join()).not.toContain("working in");
  });
});

describe("a project folder shared by the threads", () => {
  it("is where they all work, with notes and uploads kept apart", async () => {
    const site = folder("site-1", false);
    expect(await setProject({ path: site })).toContain(site);
    const [a, b] = [await say("a"), await say("b")];
    expect([a!.options.cwd, b!.options.cwd]).toEqual([site, site]);

    const own = sdkSessionDir(thread("a"), channelId);
    expect(existsSync(path.join(own, "CLAUDE.md"))).toBe(true);
    expect(existsSync(path.join(site, "CLAUDE.md"))).toBe(false);
    const told = a!.options.systemPrompt.append;
    expect(told).toContain(site);
    expect(told).toContain(own);
    expect(told).toMatch(/other threads/);
    for (const tool of ["list_threads", "search_threads", "who_edited"]) expect(told).toContain(tool);
    expect(told).not.toContain("Read these instructions");
  });

  it("does not hide the notes of an app that opened the thread", async () => {
    await setProject({ path: folder("site-31", false) });
    seedNotes(thread("noted"), channelId, "Order 5", "The order is a red kite.");
    const told = (await say("noted"))!.options.systemPrompt.append;
    expect(told).toContain(`Read these instructions before you start:\n  ${path.join(sdkSessionDir(thread("noted"), channelId), "CLAUDE.md")}`);
  });

  it("is named in the channel once per thread, without the full path", async () => {
    await setProject({ path: folder("site-2", false) });
    await say("a");
    await close("a");
    await say("a");
    const lines = said.filter((line) => line.includes("working in"));
    expect(lines).toEqual([expect.stringContaining("`site-2`")]);
    expect(lines[0]).not.toContain(base);
  });

  it("does not move a conversation that has begun, until /clear", async () => {
    await say("old");
    await close("old");
    const [first, second] = [folder("site-3", false), folder("site-4", false)];
    await setProject({ path: first });
    expect((await say("old"))!.options.cwd).toBe(sdkSessionDir(thread("old"), channelId));
    await say("a");
    await close("a");
    await setProject({ path: second });
    const resumed = await say("a");
    expect(resumed!.options).toMatchObject({ cwd: first, resume: expect.any(String) });

    await sdk.resetSdkSessionScope(channelId);
    for (const name of ["old", "a"]) expect((await say(name))!.options.cwd).toBe(second);
  });

  it("stops with the reason when the folder is gone, and does not work elsewhere", async () => {
    const site = folder("site-5", false);
    await setProject({ path: site });
    rmSync(site, { recursive: true });
    expect(await say("a")).toBeUndefined();
    expect(said.at(-1)).toMatch(/⚠️ .*`site-5` is not there.*`\/clear`/);
    expect(said.join()).not.toContain(base);
    mkdirSync(site);
    expect((await say("a"))!.options.cwd).toBe(site);
  });

  it("can be one the bot makes", async () => {
    expect(await setProject({})).toMatch(/same folder/);
    const { cwd } = (await say("a"))!.options;
    expect(cwd).toBe(path.join(sdkSessionDir(channelId), "project"));
    expect((await say("b"))!.options.cwd).toBe(cwd);
  });
});

describe("a worktree for each thread", () => {
  it("is made from the project, which itself stays as it was", async () => {
    const repo = folder("app-1");
    expect(await setProject({ path: repo, worktrees: true })).toMatch(/worktree/);
    const [a, b] = [await say("a"), await say("b")];
    expect(a!.options.cwd).not.toBe(b!.options.cwd);
    for (const [name, child] of [["a", a], ["b", b]] as const) {
      const { cwd } = child!.options;
      expect(path.relative(sdkSessionDir(thread(name), channelId), cwd)).toBe(path.join("worktrees", "app-1"));
      expect(readFileSync(path.join(cwd, "packages/web/page.txt"), "utf8")).toBe("one");
      expect(git(cwd, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"));
      const branch = git(cwd, "branch", "--show-current");
      expect(branch).toMatch(/^thread\/[0-9a-f]{10}$/); // no Discord id: it may be pushed
      expect(child!.options.systemPrompt.append).toContain(branch);
      expect(child!.options.systemPrompt.append).toContain("list_threads");
    }
    expect(git(repo, "branch", "--show-current")).toBe("main");
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("keeps the part of the repository that is the project", async () => {
    const repo = folder("app-2");
    await setProject({ path: path.join(repo, "packages/web"), worktrees: true });
    const { cwd } = (await say("a"))!.options;
    expect(cwd.endsWith(path.join("worktrees", "app-2", "packages/web"))).toBe(true);
    expect(existsSync(path.join(cwd, "page.txt"))).toBe(true);
  });

  it("comes back with its commits when someone deleted the folder", async () => {
    await setProject({ path: folder("app-3"), worktrees: true });
    const { cwd } = (await say("a"))!.options;
    addWork(cwd);
    await close("a");
    rmSync(cwd, { recursive: true });
    expect((await say("a"))!.options.cwd).toBe(cwd);
    expect(readFileSync(path.join(cwd, "new.txt"), "utf8")).toBe("work");
  });

  it("gives the same instructions when the conversation goes on, or its cache would be lost", async () => {
    await setProject({ path: folder("app-18"), worktrees: true });
    const first = (await say("a"))!.options;
    git(first.cwd, "branch", "-m", "fix/typo");
    await close("a");
    const next = (await say("a"))!.options;
    expect(next.resume).toEqual(expect.any(String));
    expect(next.systemPrompt).toEqual(first.systemPrompt);
  });

  it("comes back on the branch the agent renamed it to", async () => {
    await setProject({ path: folder("app-9"), worktrees: true });
    const { cwd } = (await say("a"))!.options;
    git(cwd, "branch", "-m", "fix/typo");
    await close("a");
    rmSync(cwd, { recursive: true });
    await say("a");
    expect(git(cwd, "branch", "--show-current")).toBe("fix/typo");
  });

  it("is found again when the project was moved", async () => {
    const before = folder("app-10");
    await setProject({ path: before, worktrees: true });
    const { cwd } = (await say("a"))!.options;
    await close("a");
    const after = path.join(base, "moved", "app-10");
    mkdirSync(path.dirname(after));
    renameSync(before, after);
    expect(await say("a")).toBeUndefined();
    expect(said.at(-1)).toMatch(/⚠️ .*`\/config set-project`/);
    await setProject({ path: after, worktrees: true });
    await sdk.resetSdkSessionScope(channelId);
    expect((await say("a"))!.options.cwd).toBe(cwd);
    expect(git(cwd, "status", "--porcelain")).toBe("");
  });

  it("is used again after /clear, with what was not committed", async () => {
    await setProject({ path: folder("app-4"), worktrees: true });
    const { cwd } = (await say("a"))!.options;
    writeFileSync(path.join(cwd, "draft.txt"), "draft");
    await sdk.resetSdkSessionScope(channelId);
    const next = await say("a");
    expect(next!.options).toMatchObject({ cwd });
    expect(next!.options.resume).toBeUndefined();
    expect(existsSync(path.join(cwd, "draft.txt"))).toBe(true);
  });

  it("is not replaced by the project itself when something else took its place", async () => {
    await setProject({ path: folder("app-5"), worktrees: true });
    const root = (await say("a"))!.options.cwd;
    await close("a");
    rmSync(root, { recursive: true });
    mkdirSync(root);
    writeFileSync(path.join(root, "mine.txt"), "keep");
    expect(await say("a")).toBeUndefined();
    expect(said.at(-1)).toMatch(/⚠️ .*could not make a worktree.*something else/);
    expect(said.at(-1)).not.toContain(root);
    expect(readFileSync(path.join(root, "mine.txt"), "utf8")).toBe("keep");
  });

  it("goes next to the one of an earlier project with the same name", async () => {
    const [first, second] = [folder("one/app"), folder("two/app")];
    const cwds: string[] = [];
    for (const repo of [first, second, first, second]) {
      await setProject({ path: repo, worktrees: true });
      await sdk.resetSdkSessionScope(channelId);
      const { cwd } = (await say("a"))!.options;
      expect(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")).toBe(path.join(repo, ".git"));
      cwds.push(cwd);
    }
    expect(cwds.map((cwd) => path.basename(cwd))).toEqual(["app", "app-2", "app", "app-2"]);
  });

  it("leaves the worktrees of the original alone when the project is now a copy of it", async () => {
    const original = folder("three/app");
    const mine = path.join(base, "mine");
    git(original, "worktree", "add", "-q", mine);
    await setProject({ path: original, worktrees: true });
    const { cwd } = (await say("a"))!.options;
    await close("a");
    const head = addWork(cwd);
    const copy = path.join(base, "copy/app");
    cpSync(original, copy, { recursive: true });

    await setProject({ path: copy, worktrees: true });
    await sdk.resetSdkSessionScope(channelId);
    const next = (await say("a"))!.options.cwd;
    const home = (dir: string) => git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
    expect([cwd, mine, next].map(home)).toEqual([original, original, copy].map((repo) => path.join(repo, ".git")));
    // The copy has the thread's branch on record as checked out in the first worktree.
    expect(git(next, "rev-parse", "HEAD")).toBe(head);
    expect(git(next, "branch", "--show-current")).toBe(`${git(cwd, "branch", "--show-current")}-2`);
  });

  it("goes on from its branch when that is checked out somewhere else", async () => {
    const repo = folder("app-17");
    await setProject({ path: repo, worktrees: true });
    const { cwd } = (await say("a"))!.options;
    await close("a");
    const branch = git(cwd, "branch", "--show-current");
    const head = addWork(cwd);
    git(repo, "worktree", "remove", cwd);
    git(repo, "checkout", "-q", branch);
    await say("a");
    expect([git(cwd, "rev-parse", "HEAD"), git(cwd, "branch", "--show-current")]).toEqual([head, `${branch}-2`]);
    expect(git(repo, "branch", "--show-current")).toBe(branch);
  });

  it("comes back with commits that were on no branch", async () => {
    await setProject({ path: folder("app-12"), worktrees: true });
    const { cwd } = (await say("a"))!.options;
    git(cwd, "checkout", "-q", "--detach");
    const head = addWork(cwd);
    await close("a");
    rmSync(cwd, { recursive: true });
    await say("a");
    expect(git(cwd, "rev-parse", "HEAD")).toBe(head);
  });

  it("is named by the branch it is on by now", async () => {
    await setProject({ path: folder("app-13"), worktrees: true });
    const { cwd } = (await say("a"))!.options;
    git(cwd, "branch", "-m", "fix/typo");
    await sdk.resetSdkSessionScope(channelId);
    const next = await say("a");
    expect(said.filter((line) => line.includes("working in")).at(-1)).toContain("`fix/typo`");
    expect(next!.options.systemPrompt.append).toContain("`fix/typo`");
  });

  it("does not hold up a /clear while it is being made, or undo it", async () => {
    let release = () => {};
    hold = new Promise((resolve) => (release = resolve));
    try {
      await setProject({ path: folder("app-14"), worktrees: true });
      const before = adding;
      submit("a");
      await vi.waitFor(() => expect(adding).toBe(before + 1), { timeout: 10_000 });
      const site = folder("site-12", false);
      await setProject({ path: site });
      await sdk.resetSdkSessionScope(channelId); // would wait for ever
      expect((await say("a"))!.options.cwd).toBe(site);
      release();
      const root = path.join(sdkSessionDir(thread("a"), channelId), "worktrees", "app-14");
      await vi.waitFor(() => expect(existsSync(path.join(root, "packages/web/page.txt"))).toBe(true), { timeout: 5_000 });
      expect(settings(thread("a"))!.workDir).toEqual({ dir: site });
    } finally {
      release();
      hold = undefined;
    }
  });

  it("is made once when the next session starts before it is ready", async () => {
    let release = () => {};
    hold = new Promise((resolve) => (release = resolve));
    try {
      await setProject({ path: folder("app-15"), worktrees: true });
      const before = adding;
      submit("a");
      await vi.waitFor(() => expect(adding).toBe(before + 1), { timeout: 10_000 });
      await close("a");
      const answer = say("a");
      setTimeout(release, 300);
      expect((await answer)!.options.cwd.endsWith(path.join("worktrees", "app-15"))).toBe(true);
      expect(adding).toBe(before + 1);
    } finally {
      release();
      hold = undefined;
    }
  });
});

describe("/fork in a channel with a project", () => {
  let opener: string;
  const other = () => `${channelId}-other`;
  const setOther = (project: { path?: string; worktrees?: boolean }) => setProject(project, { channelId: other() });
  /** `to`: the other channel instead of the thread's own. */
  async function tryFork({ to = false } = {}): Promise<string> {
    const guildId = "100000000000000003";
    opener = "";
    const channel = (id: string) => ({
      id, name: "general", type: ChannelType.GuildText, guildId, permissionsFor: () => ({ has: () => true }),
      threads: {
        create: async () => ({
          id: thread("fork"), parentId: id, name: "Fork", members: { add: async () => {} },
          send: async ({ content }: { content: string }) => ({ id: (opener = content) && "m" }),
        }),
      },
    });
    const place = {
      channelId: thread("a"), inCachedGuild: () => true, guild: { id: guildId, members: { me: {} } }, member: { displayName: "someone" },
      channel: { id: thread("a"), name: "A", type: ChannelType.PublicThread, parent: channel(channelId), parentId: channelId, guildId, isThread: () => true },
    };
    return (await command("fork", { to: to ? channel(other()) : null }, place)).content!;
  }
  const fork = async (options?: { to: boolean }) => expect(await tryFork(options)).toContain("Forked into");
  /** What the CLI would have written, so there is something to copy. */
  async function talk(): Promise<string> {
    const { cwd } = (await say("a"))!.options;
    await close("a");
    const sessionId = settings(thread("a"))!.sdkSessionId;
    const line = { type: "user", uuid: randomUUID(), parentUuid: null, sessionId, cwd, isSidechain: false, userType: "external", version: "2.0.0", timestamp: new Date().toISOString(), message: { role: "user", content: "marzipan" } };
    mkdirSync(claudeProjectDir(cwd), { recursive: true });
    writeFileSync(path.join(claudeProjectDir(cwd), `${sessionId}.jsonl`), `${JSON.stringify(line)}\n`);
    return cwd;
  }

  it("works in the same shared folder", async () => {
    const site = folder("site-6", false);
    await setProject({ path: site });
    await talk();
    await fork();
    const child = await say("fork");
    expect(child!.options).toMatchObject({ cwd: site, resume: expect.any(String) });
    expect(child!.options.systemPrompt.append).toMatch(/same folder/);
  });

  it("of a thread from before the project stays in a folder of its own", async () => {
    await talk();
    await setProject({ path: folder("site-13", false) });
    await fork();
    expect((await say("fork"))!.options.cwd).toBe(sdkSessionDir(thread("fork"), channelId));
  });

  it("has the commits of an original whose worktree was deleted", async () => {
    await setProject({ path: folder("app-16"), worktrees: true });
    const original = await talk();
    const head = addWork(original);
    rmSync(original, { recursive: true });
    await fork();
    expect(git((await say("fork"))!.options.cwd, "rev-parse", "HEAD")).toBe(head);
  });

  it("gets a worktree of its own from the original's last commit", async () => {
    await setProject({ path: folder("app-6"), worktrees: true });
    const original = await talk();
    const head = addWork(original);
    await fork();
    const child = await say("fork");
    const { cwd, resume, systemPrompt } = child!.options;
    expect(cwd).not.toBe(original);
    expect(git(cwd, "rev-parse", "HEAD")).toBe(head);
    expect(git(cwd, "branch", "--show-current")).not.toBe(git(original, "branch", "--show-current"));
    expect(systemPrompt.append).toContain(original);
    // Where the CLI looks for the copied conversation.
    expect(readFileSync(path.join(claudeProjectDir(cwd), `${resume}.jsonl`), "utf8")).toContain("marzipan");
  });

  describe("to another channel", () => {
    const sayThere = async () => (await say("fork", "hello", other()))!.options;

    it("works in that channel's project folder, and knows where the original's is", async () => {
      const [old, site] = [folder("site-20", false), folder("site-21", false)];
      await setProject({ path: old });
      await setOther({ path: site });
      await talk();
      await fork({ to: true });
      expect(opener).toContain("working in the project folder `site-21`");
      const { cwd, resume, systemPrompt } = await sayThere();
      expect(cwd).toBe(site);
      expect(readFileSync(path.join(claudeProjectDir(cwd), `${resume}.jsonl`), "utf8")).toContain("marzipan");
      expect(systemPrompt.append).toContain(old);
      expect(systemPrompt.append).not.toMatch(/same folder/);
    });

    it("works in it also when the original has a folder of its own", async () => {
      const site = folder("site-22", false);
      await setOther({ path: site });
      await talk();
      await fork({ to: true });
      const { cwd, systemPrompt } = await sayThere();
      expect(cwd).toBe(site);
      expect(systemPrompt.append).toContain(sdkSessionDir(thread("a"), channelId));
    });

    it("gets a worktree there, from the original's last commit when it is the same repository", async () => {
      const app = folder("app-20");
      await setProject({ path: app, worktrees: true });
      await setOther({ path: path.join(app, "packages/web"), worktrees: true });
      const head = addWork(await talk());
      await fork({ to: true });
      const { cwd } = await sayThere();
      expect(cwd).toBe(path.join(sdkSessionDir(thread("fork"), other()), "worktrees/app-20/packages/web"));
      expect(git(cwd, "rev-parse", "HEAD")).toBe(head);
    });

    it("starts from that channel's last commit when the original's does not have its folder", async () => {
      const app = folder("app-22");
      await setProject({ path: app, worktrees: true });
      addWork(await talk());
      mkdirSync(path.join(app, "packages/api"));
      writeFileSync(path.join(app, "packages/api/main.txt"), "new");
      commit(app, "api");
      await setOther({ path: path.join(app, "packages/api"), worktrees: true });
      await fork({ to: true });
      const { cwd, systemPrompt } = await sayThere();
      expect(readFileSync(path.join(cwd, "main.txt"), "utf8")).toBe("new");
      expect(systemPrompt.append).not.toContain("starts from the last commit in the original's");
    });

    it("gets a worktree of that channel's repository when it is another one", async () => {
      await setProject({ path: folder("app-21"), worktrees: true });
      const library = folder("library-21");
      await setOther({ path: library, worktrees: true });
      const original = await talk();
      addWork(original);
      await fork({ to: true });
      const { cwd, systemPrompt } = await sayThere();
      expect(git(cwd, "rev-parse", "HEAD")).toBe(git(library, "rev-parse", "HEAD"));
      expect(path.basename(cwd)).toBe("library-21");
      expect(systemPrompt.append).toContain(original);
      expect(systemPrompt.append).not.toContain("starts from the last commit in the original's");
    });

    it("stays in the original's folder when that channel has no project, and says so", async () => {
      const site = folder("site-23", false);
      await setProject({ path: site });
      await talk();
      await fork({ to: true });
      expect(opener).toContain("`site-23`");
      const { cwd, systemPrompt } = await sayThere();
      expect(cwd).toBe(site);
      expect(systemPrompt.append).toMatch(/same folder/);
    });

    it("opens no thread when that channel's project cannot be used", async () => {
      const site = folder("site-24", false);
      await setOther({ path: site });
      await talk();
      rmSync(site, { recursive: true });
      expect(await tryFork({ to: true })).toContain("Couldn't fork");
      expect(opener).toBe("");
      expect(settings(thread("fork"))).toBeUndefined();
    });
  });
});

describe("an error for the channel", () => {
  it.each([
    ["`/home/bot/Tom's site` is not there", "`Tom's site` is not there"],
    ["'/home/bot/site' already exists", "`site` already exists"],
    ["not a git repository: /home/bot/app/.git/worktrees/x", "not a git repository: x"],
    ["use `/config set-project` and then `/clear` here", "use `/config set-project` and then `/clear` here"],
  ])("names folders without their path: %s", (text, shown) => {
    expect(withoutPaths(text)).toBe(shown);
  });
});

describe("/config set-project", () => {
  it.each([
    ["a relative path", () => ({ path: "site" }), /full path/],
    ["a folder that is not there", () => ({ path: path.join(base, "nowhere") }), /cannot use/],
    ["a file", () => ({ path: path.join(folder("site-7", false), "packages/web/page.txt") }), /cannot use/],
    ["the home folder", () => ({ path: "~" }), /whole home folder/],
    ["everything", () => ({ path: "/" }), /whole home folder|cannot use/],
    ["the folder the bot runs from", () => ({ path: path.join(PROJECT_ROOT, "src") }), /I run from that folder.*worktrees:True/],
    ["a folder with the bot's own in it", () => ({ path: path.dirname(PROJECT_ROOT) }), /I run from a folder inside/],
    ["worktrees of a folder that is not in git", () => ({ path: folder("site-8", false), worktrees: true }), /need a git repository/],
    ["worktrees of a folder the bot makes", () => ({ worktrees: true }), /need a git repository/],
  ])("refuses %s and changes nothing", async (_name, project, reason) => {
    setChannelConfig(channelId, { settings: { monitor: true } });
    expect(await setProject(project())).toMatch(reason);
    expect(settings(channelId)).toEqual({ monitor: true });
  });

  it("refuses worktrees of a repository without a commit", async () => {
    const dir = path.join(base, "fresh");
    mkdirSync(dir);
    git(dir, "init", "-q");
    expect(await setProject({ path: dir, worktrees: true })).toMatch(/last commit/);
  });

  it.skipIf(process.getuid?.() === 0)("refuses worktrees when the history cannot be written to", async () => {
    const repo = folder("app-11");
    chmodSync(path.join(repo, ".git"), 0o555);
    expect(await setProject({ path: repo, worktrees: true })).toMatch(/may not write.*\.git/);
    chmodSync(path.join(repo, ".git"), 0o755);
  });

  it("allows worktrees of the folder the bot runs from", async () => {
    expect(await setProject({ path: PROJECT_ROOT, worktrees: true })).toMatch(/worktree/);
  });

  it("sets the channel when used in a thread, and keeps the other settings", async () => {
    setChannelConfig(channelId, { settings: { monitor: true } });
    const site = folder("site-9", false);
    expect(await setProject({ path: site }, inThread("a"))).toContain(`<#${channelId}>`);
    expect(settings(channelId)).toEqual({ monitor: true, project: { dir: site, worktrees: false } });
    expect(settings(thread("a"))).toBeUndefined();
  });

  it("switches worktrees on and off without naming the folder again", async () => {
    const repo = folder("app-7");
    await setProject({ path: repo });
    await setProject({ worktrees: true });
    expect(settings(channelId)!.project).toEqual({ dir: repo, worktrees: true });
    await setProject({ worktrees: false });
    expect(settings(channelId)!.project).toEqual({ dir: repo, worktrees: false });
    await setProject({ worktrees: true });
    await setProject({ path: repo }); // as the docs have it: all in that folder
    expect(settings(channelId)!.project).toEqual({ dir: repo, worktrees: false });
  });

  it("clear-project puts new threads back in their own folders", async () => {
    setChannelConfig(channelId, { settings: { monitor: true } });
    await setProject({ path: folder("site-10", false) });
    expect((await command("config", { subcommand: "clear-project" })).content).toMatch(/own folder/);
    expect(settings(channelId)).toEqual({ monitor: true });
    expect((await say("a"))!.options.cwd).toBe(sdkSessionDir(thread("a"), channelId));
    expect((await command("config", { subcommand: "clear-project" })).content).toMatch(/no project/);
  });
});

describe("/config show", () => {
  const shown = async (place?: Record<string, unknown>) =>
    (await command("config", { subcommand: "show" }, place)).embeds![0].toJSON().fields!.find((field) => field.name === "Project")?.value;

  it("says where a channel's new threads work, and where this thread does", async () => {
    expect(await shown()).toMatch(/Not set/);
    const [first, second] = [folder("site-11", false), folder("app-8")];
    await setProject({ path: first });
    await say("a");
    await setProject({ path: second, worktrees: true });
    expect(await shown()).toMatch(new RegExp(`${second}.*worktree`, "s"));
    expect(await shown(inThread("a"))).toContain(first);
    expect(await shown(inThread("new"))).toContain(second);
  });
});
