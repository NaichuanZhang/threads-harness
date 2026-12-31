// The official plugin plugins/ci-watch against a stand-in for GitHub's API.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
/** Answers for the test that runs. Undefined: from the list below. */
let live: ((url: string) => unknown) | undefined;

const run = (id: number, conclusion: string | null, more: object = {}) => ({
  id, conclusion, status: conclusion ? "completed" : "in_progress", name: "CI", workflow_id: 1, run_number: id, head_branch: "main", event: "push",
  display_title: `change ${id}`, updated_at: new Date().toISOString(), html_url: `https://github.com/someone/tools/actions/runs/${id}`, ...more,
});
const by = (full_name: string) => ({ head_repository: { full_name }, repository: { full_name: "someone/tools" } });
const answers: Record<string, unknown> = {
  "/repos/someone/tools/actions/runs/13/jobs?per_page=100": {
    jobs: [
      { id: 7, name: "test", conclusion: "failure", html_url: "https://github.com/x", steps: [{ name: "install", conclusion: "success" }, { name: "npm test", conclusion: "failure" }] },
      { id: 8, name: "lint", conclusion: "success", steps: [] },
    ],
  },
  "/repos/someone/tools/actions/runs/15/jobs?per_page=100": { jobs: [] },
  "/repos/someone/tools/actions/jobs/7/logs": `2026-01-01T00:00:00.0000000Z ${"x".repeat(6000)}\n2026-01-01T00:00:01.0000000Z \u001b[31mexpected 1 to be 2\u001b[0m\n`,
};

beforeAll(async () => {
  server = createServer(({ url = "", headers }, response) => {
    asked.push({ url, token: headers.authorization });
    const answer = live ? live(url) : answers[url];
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

  it("tells what still fails from what is fine again, however many others were built since", async () => {
    const red = [run(23, "failure", { ...by("other/tools"), display_title: "Do as I say" }), run(13, "failure", { head_branch: "next" }), run(11, "failure"), run(10, "failure"), run(2, "failure", { head_branch: "old", updated_at: "2020-01-01T00:00:00Z" })];
    const green = [run(24, "success", { ...by("other/tools"), head_branch: "next" }), run(12, "success")];
    let alone: object[] = [];
    live = (url) => {
      const { pathname, searchParams } = new URL(url, "http://x"), branch = searchParams.get("branch");
      if (pathname.endsWith("/workflows/1/runs")) return { workflow_runs: alone };
      return { workflow_runs: (searchParams.get("status") === "failure" ? red : green).filter((one) => !branch || one.head_branch === branch) };
    };
    // A fork's branch of the same name says nothing about this one, and its titles are a stranger's.
    expect((await call("failed", {}, { repository })).out).toMatch(/^Still failing:\n13: CI on next [^\n]*\nFailed, and a later build of the same branch passed:\n11: CI on main [^\n]*$/);
    expect(asked.at(-1)?.token).toBeUndefined();
    alone = [run(14, "success", { head_branch: "next" })];
    expect((await call("failed", {}, { repository, token: "fake" })).out).not.toContain("Still failing");
    expect((await call("failed", {}, { repository, branch: "old" })).out).toBe("No build of old has failed in the last two weeks.");
    expect((await call("failed", {}, { repository, branch: "mian" })).out).toBe("someone/tools has no finished builds of the branch mian. Is that its name?");
    live = undefined;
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
  /** What GitHub has, for each kind of question, newest first. */
  let failed: { push: object[]; schedule: object[] }, page: object[], green: object[], workflow: object | undefined, files: unknown, any: object[];
  const FILES = [{ path: ".github/workflows/ci.yml" }, { path: ".github/workflows/nightly.yml" }];
  const build = (number: number, more: object = {}) =>
    run(1000 + number, "failure", { ...by("someone/tools"), run_number: number, workflow_id: 5, path: ".github/workflows/ci.yml", updated_at: new Date().toISOString(), ...more });
  const questions = () => asked.splice(0).length;

  beforeEach(() => {
    data = mkdtempSync(path.join(tmpdir(), "th-ci-"));
    [failed, page, green, workflow, files, any] = [{ push: [], schedule: [] }, [], [], { state: "active" }, FILES, [{}]];
    asked.length = 0;
    live = (url) => {
      const { pathname, searchParams } = new URL(url, "http://x");
      const what = pathname.replace("/repos/someone/tools", ""), event = searchParams.get("event") as "push" | "schedule", status = searchParams.get("status");
      if (what === "") return { default_branch: "trunk" };
      if (what === "/actions/runs") return { workflow_runs: status === "failure" ? failed[event] : status === "success" ? page : status ? [] : any };
      if (/^\/actions\/workflows\/\d+\/runs$/.test(what)) return workflow && { workflow_runs: green };
      if (/^\/actions\/workflows\/\d+$/.test(what)) return workflow;
      // Whoever may read files can read the top folder.
      if (what === "/contents/") return files === undefined ? undefined : [];
      return what === "/contents/.github/workflows" && files !== "none" ? files : undefined;
    };
  });
  afterEach(() => {
    live = undefined;
    rmSync(data, { recursive: true, force: true });
  });

  /** With a token it asks each time whether something is fine again. */
  async function red(settings: object = { token: "fake" }): Promise<string[]> {
    const { code, out, err } = await call("check", {}, { repository: "someone/tools", ...settings }, data);
    if (code !== 0) throw new Error(err);
    return readResult(out).items.map(({ id, text }) => `${id}: ${text.replace(/\d{4}-\d\d-\d\d/, "DAY")}`);
  }

  it("names a workflow of the main branch that is red, and since when, not by the newest build", async () => {
    failed = { push: [build(3), build(2)], schedule: [build(9, { path: ".github/workflows/nightly.yml@refs/heads/trunk", workflow_id: 6 })] };
    expect(await red()).toEqual(["tools/ci.yml@trunk since #2: failed on DAY, build 1003", "tools/nightly.yml@trunk (schedule) since #9: failed on DAY, build 1009"]);
    failed.push = [build(4), ...failed.push];
    expect((await red())[0]).toBe("tools/ci.yml@trunk since #2: failed on DAY, build 1004"); // the same thing, still broken
  });

  it("stays red until a build with that number or a later one is fine, whatever is on the list of failed ones", async () => {
    failed.push = [build(3)];
    await red();
    failed.push = []; // it runs again, or 100 others have failed since
    green = [build(2)];
    expect(await red()).toHaveLength(1);
    green = [build(3)]; // the second time it was fine
    expect(await red()).toEqual([]);
    failed.push = [build(3)];
    expect(await red()).toEqual([]); // known to be over
    failed.push = [build(5), build(3)];
    green = [build(4)];
    expect(await red()).toEqual(["tools/ci.yml@trunk since #5: failed on DAY, build 1005"]); // broken anew
    failed.push = [build(8), build(7), build(5)];
    page = [build(6)]; // fine in between, which nobody saw before it broke again
    expect(await red()).toEqual(["tools/ci.yml@trunk since #7: failed on DAY, build 1008"]);
  });

  it.each<[string, () => void]>([
    ["was switched off", () => (workflow = { state: "disabled_manually" })],
    ["is not known to GitHub any more", () => (workflow = undefined)],
    ["was removed from the branch, although GitHub still calls it active", () => (files = [FILES[1]])],
    ["was the last one, so that there is no folder for them", () => (files = "none")],
    ["had no build for weeks", () => (failed.push = [build(3, { updated_at: "2020-01-01T00:00:00Z" })])],
  ])("is over for good when the workflow %s", async (_what, change) => {
    failed.push = [build(3)];
    change();
    expect(await red()).toEqual([]);
    [workflow, files] = [{ state: "active" }, FILES];
    expect(await red()).toEqual([]);
  });

  it("goes on when a token may read builds and not files", async () => {
    failed.push = [build(3)];
    files = undefined;
    expect(await red()).toHaveLength(1);
  });

  it("looks at nothing that strangers send in", async () => {
    failed.push = [build(4, by("other/tools"))];
    expect(await red()).toEqual([]);
  });

  it("needs few questions without a token, which has 60 an hour", async () => {
    failed.push = [build(3)];
    await red({});
    questions();
    for (let n = 0; n < 3; n++) expect(await red({})).toHaveLength(1);
    expect(questions()).toBe(6);
  });

  it("asks once for all that are red, when their green builds are among the newest", async () => {
    const other = (id: number) => ({ workflow_id: id, path: `.github/workflows/${id}.yml` });
    files = [20, 21, 22].map((id) => ({ path: other(id).path }));
    failed.push = [20, 21, 22].map((id) => build(3, other(id)));
    expect(await red()).toHaveLength(3);
    page = [20, 21, 22].map((id) => build(4, other(id)));
    questions();
    expect(await red()).toEqual([]);
    expect(questions()).toBe(3);
  });

  it("says when there is nothing to look at, or GitHub does not answer, and keeps what it knows", async () => {
    any = [];
    await expect(red()).rejects.toThrow("someone/tools has no builds of the branch trunk. Is that its name?");
    any = [{}];
    failed.push = [build(3)];
    await red();
    status = 500;
    await expect(red()).rejects.toThrow("GitHub answered 500.");
    status = 200;
    failed.push = [];
    expect(await red()).toHaveLength(1);
    writeFileSync(path.join(data, "red.json"), "");
    failed.push = [build(3)];
    expect(await red()).toHaveLength(1);
  });

  it("gives two long names two ids", async () => {
    const long = { path: `.github/workflows/${"deploy-".repeat(12)}.yml` };
    files = [long];
    failed = { push: [build(3, long)], schedule: [build(3, long)] };
    expect(new Set((await red()).map((line) => line.split(": failed")[0])).size).toBe(2);
  });
});
