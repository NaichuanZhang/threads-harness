// Which thread edited which file, as the session sees it from its agent's tool
// calls. Real folders and real git; only query() is a stand-in.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const OPERATOR = "100000000000000001";
const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "edits-")));
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(base, "claude"));
vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "test");
vi.stubEnv("THREAD_AUTO_TITLE", "0");
vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");

interface Call { name: string; input: Record<string, unknown>; fails?: boolean }
/** What the agent does on its next turn, given the folder it works in. */
let work: (cwd: string) => Call[] = () => [];

vi.mock("@anthropic-ai/claude-agent-sdk", async (orig) => ({
  ...((await orig()) as object),
  query: ({ prompt, options }: { prompt: AsyncIterable<any>; options: Record<string, any> }) => {
    const said = { session_id: options.resume ?? randomUUID(), parent_tool_use_id: null };
    const gen = (async function* () {
      for await (const _ of prompt) {
        yield { type: "system", subtype: "init", ...said, model: "claude-opus-5-5", tools: [], capabilities: [] };
        for (const { fails, ...call } of work(options.cwd)) {
          const id = randomUUID();
          yield { type: "assistant", ...said, message: { model: "claude-opus-5-5", content: [{ type: "tool_use", id, ...call }] } };
          yield { type: "user", ...said, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: fails === true, content: "x" }] } };
        }
        yield { type: "assistant", ...said, message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Answered." }] } };
        yield { type: "result", subtype: "success", is_error: false, ...said, result: "ok" };
      }
    })();
    return Object.assign(gen, { interrupt: async () => undefined, close: () => {} });
  },
}));

const { getDb, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { findFileEditors, pruneFileEdits, recordFileEdit } = await import("../../src/db/file-edits.js");
const { canonicalPath } = await import("../../src/sdk/file-edits.js");
const { sdkSessionDir } = await import("../../src/sdk/session-dirs.js");
const sdk = await import("../../src/sdk/session.js");

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "ignore" });

function project(name: string): string {
  const dir = path.join(base, name);
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "src/a.ts"), "one");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "first");
  return dir;
}

async function turn(id: string, parentId: string, does: typeof work): Promise<void> {
  work = does;
  const said: string[] = [];
  sdk.submitToSdkSession(
    { id, parentId, guildId: "server", send: async (line) => ({ id: String(said.push(line)), edit: async () => {} }) },
    { text: "go", userId: OPERATOR, userName: "someone" },
  );
  await vi.waitFor(() => expect(said.join("\n")).toMatch(/Answered|⚠️ [^*]/), { timeout: 10_000, interval: 5 });
}
const editors = (file: string) => findFileEditors({ path: file, scope: { guildId: "server" }, self: "none" }).map(({ id, edits }) => [id, edits]);

beforeAll(() => initDb());
afterEach(() => sdk.stopAllSdkSessions());
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("a session", () => {
  it("notes the files its agent edits, however they are named", async () => {
    const dir = project("shared");
    setChannelConfig("chan-1", { settings: { project: { dir, worktrees: false } } });
    await turn("one", "chan-1", (cwd) => [
      { name: "Edit", input: { file_path: path.join(cwd, "src/a.ts") } },
      { name: "Write", input: { file_path: path.join(cwd, "src/new/b.ts") } },
      { name: "NotebookEdit", input: { notebook_path: "src/c.ipynb" } },
      { name: "Read", input: { file_path: path.join(cwd, "src/read.ts") } },
    ]);
    await turn("two", "chan-1", (cwd) => [{ name: "Edit", input: { file_path: path.join(cwd, "src/../src/a.ts") } }]);
    expect(editors(path.join(dir, "src/a.ts"))).toEqual([["two", 1], ["one", 1]]);
    expect(editors(path.join(dir, "src/new/b.ts"))).toEqual([["one", 1]]);
    expect(editors(path.join(dir, "src/c.ipynb"))).toEqual([["one", 1]]);
    expect(editors(path.join(dir, "src/read.ts"))).toEqual([]);
  });

  it("does not count an edit that failed", async () => {
    const dir = project("failed");
    setChannelConfig("chan-2", { settings: { project: { dir, worktrees: false } } });
    const file = path.join(dir, "src/a.ts");
    await turn("three", "chan-2", () => [
      { name: "Edit", input: { file_path: file }, fails: true },
      { name: "Edit", input: { file_path: file } },
    ]);
    expect(editors(file)).toEqual([["three", 1]]);
  });

  it("counts a file as the same one in every worktree of the project", async () => {
    const dir = project("trees");
    setChannelConfig("chan-3", { settings: { project: { dir, worktrees: true } } });
    const cwds: string[] = [];
    for (const id of ["four", "five"]) {
      await turn(id, "chan-3", (cwd) => {
        cwds.push(cwd);
        return [{ name: "Edit", input: { file_path: path.join(cwd, "src/a.ts") } }];
      });
    }
    expect(new Set([dir, ...cwds]).size).toBe(3);
    expect(editors(path.join(dir, "src/a.ts"))).toEqual([["five", 1], ["four", 1]]);
  });

  it("leaves out the notes in its own folder", async () => {
    await turn("six", "chan-4", (cwd) => [{ name: "Edit", input: { file_path: path.join(cwd, "CLAUDE.md") } }]);
    expect(editors(path.join(sdkSessionDir("six", "chan-4"), "CLAUDE.md"))).toEqual([]);
  });
});

describe("the path of a file", () => {
  it("is the real one, also for a file that is not there yet", () => {
    const dir = project("real");
    symlinkSync(dir, path.join(base, "link"));
    expect(canonicalPath("src/a.ts", path.join(base, "link"))).toBe(path.join(dir, "src/a.ts"));
    expect(canonicalPath(path.join(base, "link/src/new/deep.ts"), "/")).toBe(path.join(dir, "src/new/deep.ts"));
  });
});

describe("the record", () => {
  it("keeps every file of one edit, the last 30 days, and a limited number", () => {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const note = (paths: string[], at: number) => recordFileEdit({ channelId: "seven", guildId: "server", paths, at });
    note(["/p/1", "/p/2"], now);
    note(["/p/3"], now - 31 * day);
    expect(editors("/p/2")).toEqual([["seven", 1]]);
    pruneFileEdits(now);
    expect(editors("/p/1")).toEqual([["seven", 1]]);
    expect(editors("/p/3")).toEqual([]);
    note(["/p/4"], now + 1);
    pruneFileEdits(now, 1);
    expect(getDb().prepare("SELECT path FROM file_edits").all()).toEqual([{ path: "/p/4" }]);
  });
});
