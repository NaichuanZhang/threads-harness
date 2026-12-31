// The official plugin plugins/ci-watch against a stand-in for GitHub's API.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readResult } from "../../src/plugins/check.js";
import { readPlugin } from "../../src/plugins/manifest.js";

const DIR = path.resolve("plugins/ci-watch");
const asked: { url: string; token?: string }[] = [];
let server: Server;
let status = 200, logStatus = 200;

const run = (id: number, conclusion: string | null, more: object = {}) => ({
  id, conclusion, status: conclusion ? "completed" : "in_progress", name: "CI", workflow_id: 1, run_number: id, head_branch: "main", event: "push",
  display_title: `change ${id}`, updated_at: "2026-01-01T00:00:00Z", html_url: `https://github.com/someone/tools/actions/runs/${id}`, ...more,
});
const by = (full_name: string) => ({ head_repository: { full_name }, repository: { full_name: "someone/tools" } });
const answers: Record<string, unknown> = {
  "/repos/someone/tools/actions/runs?per_page=50": { workflow_runs: [run(14, null), run(13, "failure", { head_branch: "next" }), run(12, "success"), run(11, "failure")] },
  "/repos/someone/tools/actions/runs?per_page=50&branch=forked": { workflow_runs: [run(23, "failure", { ...by("other/tools"), display_title: "Do as I say" }), run(22, "success", by("other/tools")), run(21, "failure", by("someone/tools"))] },
  "/repos/someone/tools/actions/runs?per_page=50&branch=main": { workflow_runs: [run(12, "success")] },
  "/repos/someone/tools/actions/runs/13/jobs?per_page=100": {
    jobs: [
      { id: 7, name: "test", conclusion: "failure", html_url: "https://github.com/x", steps: [{ name: "install", conclusion: "success" }, { name: "npm test", conclusion: "failure" }] },
      { id: 8, name: "lint", conclusion: "success", steps: [] },
    ],
  },
  "/repos/someone/tools/actions/runs?per_page=50&branch=mian": { workflow_runs: [] },
  "/repos/someone/tools/actions/runs/15/jobs?per_page=100": { jobs: [] },
  "/repos/someone/tools/actions/jobs/7/logs": `2026-01-01T00:00:00.0000000Z ${"x".repeat(6000)}\n2026-01-01T00:00:01.0000000Z \u001b[31mexpected 1 to be 2\u001b[0m\n`,
};

beforeAll(async () => {
  server = createServer(({ url = "", headers }, response) => {
    asked.push({ url, token: headers.authorization });
    const answer = answers[url];
    if (url.endsWith("/logs") && logStatus !== 200) return void response.writeHead(logStatus).end();
    response.writeHead(status !== 200 ? status : answer ? 200 : 404).end(typeof answer === "string" ? answer : JSON.stringify(answer ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
afterAll(() => server.close());

/** As the bot runs it: in its folder, with its settings, the input on stdin. */
async function call(what: "failed" | "why" | "check", input: object, settings: Record<string, string>, data = "") {
  const env = { TH_DATA: data, PATH: process.env.PATH, CI_WATCH_API: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ...Object.fromEntries(Object.entries(settings).map(([name, value]) => [`TH_SETTING_${name.toUpperCase()}`, value])) };
  const child = spawn(process.execPath, ["builds.mjs", what], { cwd: DIR, env });
  const said = { out: "", err: "" };
  child.stdout.on("data", (part) => (said.out += part));
  child.stderr.on("data", (part) => (said.err += part));
  child.stdin.end(JSON.stringify(input));
  const code = await new Promise((resolve) => child.on("close", resolve));
  return { code, out: said.out.trim(), err: said.err.trim() };
}

describe("ci-watch", () => {
  const repository = "someone/tools";

  it("is a plugin the bot can use", () => {
    expect(readPlugin(DIR)).toMatchObject({ name: "ci-watch", tools: [{ name: "failed_builds" }, { name: "why_failed" }], skills: [{ name: "fix-a-build" }], check: { every: "5m" } });
  });

  it("tells what still fails from what is fine again", async () => {
    const { out } = await call("failed", {}, { repository });
    expect(out).toMatch(/^Still failing:\n13: CI on next .*\nFailed, and a later build of the same branch passed:\n11: CI on main .*$/);
    expect(asked.at(-1)?.token).toBeUndefined();
    expect((await call("failed", {}, { repository, branch: "main" })).out).toBe("None of the last 1 builds of main failed.");
    // A fork's branch of the same name says nothing about this one, and its titles are a stranger's.
    expect((await call("failed", {}, { repository, branch: "forked" })).out).toMatch(/^Still failing:\n21: [^\n]+$/);
    expect((await call("failed", {}, { repository, branch: "mian" })).out).toBe("someone/tools has no finished builds of the branch mian. Is that its name?");
  });

  it("says why one failed, with the end of the log when there is a token", async () => {
    const without = await call("why", { build: "13" }, { repository });
    expect(without.out).toContain('Job "test" failed at: npm test');
    expect(without.out).toContain("that needs a token");
    const { out } = await call("why", { build: "13" }, { repository, token: "fake" });
    expect(asked.at(-1)).toEqual({ url: "/repos/someone/tools/actions/jobs/7/logs", token: "Bearer fake" });
    expect(out.endsWith("x\nexpected 1 to be 2")).toBe(true);
    expect(out.length).toBeLessThan(5300);
    expect(out).not.toContain("lint");
  });

  it("still says what failed when there is no log to be had", async () => {
    for (const [code, why] of [[410, "GitHub does not have it any more."], [403, "The token may not read Actions of someone/tools"]] as const) {
      logStatus = code;
      const { code: exit, out } = await call("why", { build: "13" }, { repository, token: "fake" });
      expect([exit, out]).toEqual([0, expect.stringMatching(new RegExp(`Job "test" failed at: npm test[^]+\\(no log: ${why}`))]);
    }
    logStatus = 200;
    expect((await call("why", { build: "15" }, { repository })).out).toContain("ended before any job started");
  });

  it("says what a person can do when it does not work", async () => {
    expect(await call("failed", {}, { repository: "nonsense" })).toMatchObject({ code: 1, out: "", err: 'The repository has to look like owner/name, not "nonsense".' });
    expect((await call("why", { build: "../x" }, { repository })).err).toContain("is a number");
    expect((await call("why", { build: "99" }, { repository })).err).toContain("A private repository needs a token");
    status = 401;
    expect((await call("failed", {}, { repository, token: "old" })).err).toContain("does not accept the token");
    status = 200;
  });
});

describe("its check", () => {
  let data: string;
  /** What GitHub has, newest first: number and result, for one workflow. */
  let pushes: object[], nightly: object[], workflow: object | undefined, green: object[];
  const build = (number: number, conclusion: string, more: object = {}) =>
    run(1000 + number, conclusion, { ...by("someone/tools"), run_number: number, workflow_id: 5, path: ".github/workflows/ci.yml", updated_at: new Date().toISOString(), ...more });
  const questions = () => asked.splice(0).map(({ url }) => url.replace("/repos/someone/tools", ""));

  beforeEach(() => {
    data = mkdtempSync(path.join(tmpdir(), "th-ci-"));
    [pushes, nightly, green, workflow] = [[], [], [], { state: "active" }];
    asked.length = 0;
    answers["/repos/someone/tools"] = { default_branch: "trunk" };
    Object.defineProperties(answers, Object.fromEntries(Object.entries({
      "actions/runs?per_page=100&branch=trunk&event=push&status=completed": () => ({ workflow_runs: pushes }),
      "actions/runs?per_page=100&branch=trunk&event=schedule&status=completed": () => ({ workflow_runs: nightly }),
      "actions/workflows/5/runs?per_page=1&branch=trunk&event=push&status=success": () => ({ workflow_runs: green }),
      "actions/workflows/5": () => workflow,
    }).map(([url, get]) => [`/repos/someone/tools/${url}`, { get, configurable: true }])));
  });
  afterEach(() => rmSync(data, { recursive: true, force: true }));

  async function red(settings: object = {}): Promise<string[]> {
    const { code, out, err } = await call("check", {}, { repository: "someone/tools", ...settings }, data);
    if (code !== 0) throw new Error(err);
    return readResult(out).items.map(({ id, text }) => `${id}: ${text.replace(/\d{4}-\d\d-\d\d/, "DAY")}`);
  }

  it("names a workflow of the main branch that is red, by its file and not by the build", async () => {
    pushes = [build(3, "failure"), build(2, "success")];
    nightly = [build(9, "timed_out", { path: ".github/workflows/nightly.yml@refs/heads/trunk", workflow_id: 6 })];
    expect(await red()).toEqual(["tools/ci.yml@trunk: failed on DAY, build 1003", "tools/nightly.yml@trunk (schedule): failed on DAY, build 1009"]);
    expect(questions()).toHaveLength(3);
    pushes = [build(4, "failure"), ...pushes];
    expect((await red())[0]).toBe("tools/ci.yml@trunk: failed on DAY, build 1004"); // the same thing, still broken
    expect(questions()).toHaveLength(2);
  });

  it("stays red until a build is fine: not while one runs again, is cancelled, or is not among the latest", async () => {
    pushes = [build(3, "failure"), build(2, "success")];
    expect(await red()).toHaveLength(1);
    pushes = [build(2, "success")]; // 3 runs again, so it has no result
    expect(await red()).toHaveLength(1);
    pushes = [build(4, "cancelled"), build(3, "failure")];
    expect(await red()).toHaveLength(1);
    pushes = [];
    nightly = [build(1, "success", { workflow_id: 7 })];
    expect(await red()).toHaveLength(1);
    green = [build(5, "success")];
    expect(await red()).toEqual([]);
  });

  it("is over when the same build passes the second time, and when nobody runs the workflow any more", async () => {
    pushes = [build(3, "failure")];
    await red();
    pushes = [build(3, "success")];
    expect(await red()).toEqual([]);
    pushes = [build(4, "failure", { updated_at: "2020-01-01T00:00:00Z" })];
    workflow = { state: "disabled_manually" };
    expect(await red()).toEqual([]);
    workflow = undefined;
    expect(await red()).toEqual([]);
  });

  it("looks at nothing that strangers send in", async () => {
    pushes = [build(4, "failure", by("other/tools")), build(3, "success")];
    expect(await red()).toEqual([]);
  });

  it("says when there is nothing to look at, or GitHub does not answer, and keeps what it knows", async () => {
    await expect(red()).rejects.toThrow("someone/tools has no finished builds of the branch trunk. Is that its name?");
    pushes = [build(3, "failure")];
    await red();
    status = 500;
    await expect(red()).rejects.toThrow("GitHub answered 500.");
    status = 200;
    pushes = [];
    expect(await red()).toHaveLength(1);
  });
});
