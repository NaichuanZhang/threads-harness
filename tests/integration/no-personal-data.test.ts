import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Config/code separation, enforced: ids, hosts and home paths belong in
// data/config.json. If this fails, move the value there; in tests and docs use
// a fake (100000000000000001, 111111111111111111, tail1234.ts.net, /home/bot).

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

const RULES: { name: string; pattern: RegExp; fake: RegExp }[] = [
  { name: "Discord id", pattern: /(?<![\w.])\d{17,20}(?![\w.])/g, fake: /^(\d)\1+$|^1000000000\d+$/ },
  { name: "tailnet host", pattern: /tail[0-9a-f]{4,}\.ts\.net/g, fake: /^tail1234\./ },
  { name: "home path", pattern: /\/(?:home|Users)\/[a-z][\w-]*/g, fake: /\/(?:bot|user|you)$/ },
  { name: "webhook", pattern: /discord(?:app)?\.com\/api\/webhooks\/\d+/g, fake: /^$/ },
  { name: "API key", pattern: /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|AKIA[A-Z0-9]{16})/g, fake: /^$/ },
];

export function findPersonalData(text: string): string[] {
  return RULES.flatMap(({ name, pattern, fake }) =>
    [...text.matchAll(pattern)].filter((m) => !fake.test(m[0])).map((m) => `${name}: ${m[0].slice(0, 12)}…`),
  );
}

describe("no personal data in tracked files", () => {
  it("recognises real values and lets fakes through", () => {
    // Built at runtime so this file passes its own check.
    expect(findPersonalData("id " + "15".repeat(9))).toHaveLength(1);
    expect(findPersonalData("http://box.tail" + "9f8e7d.ts.net")).toHaveLength(1);
    expect(findPersonalData("/home/" + "somebody/x")).toHaveLength(1);
    expect(findPersonalData("100000000000000001 111111111111111111 /home/bot a.tail1234.ts.net")).toEqual([]);
  });

  it("finds none", () => {
    const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: ROOT, encoding: "utf8" })
      .split("\0")
      .filter((f) => f && f !== "package-lock.json");
    expect(files.length).toBeGreaterThan(50);
    const hits = files.flatMap((f) => {
      const path = join(ROOT, f);
      if (!existsSync(path) || !statSync(path).isFile()) return [];
      return findPersonalData(readFileSync(path, "utf8")).map((h) => `${f}: ${h}`);
    });
    expect(hits).toEqual([]);
  });
});
