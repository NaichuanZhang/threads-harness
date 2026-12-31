// Programs of apps, plugins and guests: how they end, and what is said when they do not.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runProgram } from "../../src/shared/run-program.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "th-run-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function script(name: string, text: string, mode = 0o755): string {
  writeFileSync(path.join(dir, name), text);
  chmodSync(path.join(dir, name), mode);
  return `./${name}`;
}
const run = (command: string[], { timeoutMs = 10_000, outputChars = 100, cwd = dir, input = "" } = {}) => runProgram(command, { PATH: process.env.PATH! }, input, { timeoutMs, outputChars, cwd });
const node = (code: string) => [process.execPath, "-e", code];

it("gives what was printed, and gets its input", async () => {
  expect(await run(["cat"], { input: "hello\n" })).toEqual({ ok: true, text: "hello" });
  expect(await run(["true"])).toEqual({ ok: true, text: "" });
});

it("cuts a long answer and says so, however long it is, and never in the middle of an emoji", async () => {
  const { ok, text } = await run(node(`process.stderr.write("warn ".repeat(500000)); process.stdout.write("x" + "\u{1F600}".repeat(1000000))`));
  expect(ok).toBe(true);
  expect(text).toBe(`x${"\u{1F600}".repeat(49)}\n… cut after 100 characters`);
});

it("keeps the start and the end of a long error, whole", async () => {
  const { ok, text } = await run(node(`process.stderr.write("first " + "\u{1F600}".repeat(9999) + " last"); process.exit(3)`));
  expect(ok).toBe(false);
  expect(text).toMatch(/^first [\s\S]+\n…\n[\s\S]+ last$/);
  expect(text.isWellFormed()).toBe(true);
  expect(text.length).toBeLessThanOrEqual(500);
  expect((await run(node("process.exit(3)"))).text).toBe("It failed without a word, with exit code 3");
});

it.each([
  ["ends well when it is told to", `process.on("SIGTERM", () => process.exit(0)); console.log("offer 1 sent"); setInterval(() => {}, 1000)`],
  ["does not end when it is told to", `process.on("SIGTERM", () => {}); console.log("offer 1 sent"); setInterval(() => {}, 1000)`],
])("a program that %s is stopped at the limit, which is a failure", async (_what, code) => {
  const started = Date.now();
  expect(await run(node(code), { timeoutMs: 700 })).toEqual({ ok: false, text: "It took longer than 0.7 seconds and was stopped. offer 1 sent" });
  expect(Date.now() - started).toBeLessThan(2500);
});

it("stops what it started with it", async () => {
  const steps = path.join(dir, "steps");
  script("step.sh", `#!/bin/sh\nwhile true; do echo x >> '${steps}'; sleep 0.1; done\n`);
  expect((await run([script("go.sh", "#!/bin/sh\n./step.sh\necho never\n")], { timeoutMs: 700 })).ok).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const after = readFileSync(steps, "utf8").length;
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(after).toBeGreaterThan(0);
  expect(readFileSync(steps, "utf8")).toHaveLength(after);
});

it("does not wait for what it left in the background", async () => {
  const started = Date.now();
  expect(await run([script("go.sh", "#!/bin/sh\nsleep 5 &\necho done\n")])).toEqual({ ok: true, text: "done" });
  expect(Date.now() - started).toBeLessThan(3000);
});

it("says why a program cannot start", async () => {
  expect((await run(["no-such-program"])).text).toBe("There is no program no-such-program");
  expect((await run([script("a.sh", "#!/bin/sh\n", 0o644)])).text).toBe("./a.sh may not be run. chmod +x ./a.sh allows it");
  expect((await run([script("b.sh", "#!/bin/sh\r\necho x\r\n")])).text).toMatch(/^\.\/b\.sh cannot start: the program in its first line/);
  const gone = path.join(dir, "gone");
  expect((await run([process.execPath, "-v"], { cwd: gone })).text).toBe("Its folder is gone: gone");
  expect(existsSync(gone)).toBe(false);
  // Without a first line that says what runs it, Linux takes /bin/sh, and macOS refuses.
  expect((await run([script("c.sh", "echo fine\n")])).text).toMatch(/^fine$|its first line has to say what runs it/);
});
