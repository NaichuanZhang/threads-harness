// The official plugin plugins/ci-watch against a stand-in for GitHub's API.
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readPlugin } from "../../src/plugins/manifest.js";

const DIR = path.resolve("plugins/ci-watch");
const asked: { url: string; token?: string }[] = [];
let server: Server;
let status = 200, logStatus = 200;

const run = (id: number, conclusion: string | null, more: object = {}) => ({
  id, conclusion, status: conclusion ? "completed" : "in_progress", name: "CI", workflow_id: 1, run_number: id, head_branch: "main", event: "push",
  display_title: `change ${id}`, updated_at: "2026-01-01T00:00:00Z", html_url: `https://github.com/someone/tools/actions/runs/${id}`, ...more,
});
const answers: Record<string, unknown> = {
  "/repos/someone/tools/actions/runs?per_page=50": { workflow_runs: [run(14, null), run(13, "failure", { head_branch: "next" }), run(12, "success"), run(11, "failure")] },
  "/repos/someone/tools/actions/runs?per_page=50&branch=forked": { workflow_runs: [run(22, "success", { head_repository: { full_name: "other/tools" } }), run(21, "failure", { head_repository: { full_name: "someone/tools" } })] },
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
async function call(what: "failed" | "why", input: object, settings: Record<string, string>) {
  const env = { PATH: process.env.PATH, CI_WATCH_API: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ...Object.fromEntries(Object.entries(settings).map(([name, value]) => [`TH_SETTING_${name.toUpperCase()}`, value])) };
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
    expect(readPlugin(DIR)).toMatchObject({ name: "ci-watch", tools: [{ name: "failed_builds" }, { name: "why_failed" }], skills: [{ name: "fix-a-build" }] });
  });

  it("tells what still fails from what is fine again", async () => {
    const { out } = await call("failed", {}, { repository });
    expect(out).toMatch(/^Still failing:\n13: CI on next .*\nFailed, and a later build of the same branch passed:\n11: CI on main .*$/);
    expect(asked.at(-1)?.token).toBeUndefined();
    expect((await call("failed", {}, { repository, branch: "main" })).out).toBe("None of the last 1 builds of main failed.");
    // A fork's branch of the same name says nothing about this one.
    expect((await call("failed", {}, { repository, branch: "forked" })).out).toMatch(/^Still failing:\n21: /);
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
