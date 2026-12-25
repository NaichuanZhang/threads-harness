import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { botEnvReader } from "../../src/daemon/bot-env.js";

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bot-env-"));
  file = join(dir, ".env");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const write = (...lines: string[]) => writeFileSync(file, `${lines.join("\n")}\n`);

describe("what the watchdog starts the bot with", () => {
  // `npm run daemon` starts without the values in .env. start.sh and systemd put
  // them in the environment first, so to the watchdog they look like any other.
  it.each([
    ["npm run daemon", {}],
    ["start.sh and systemd", { ANTHROPIC_API_KEY: "old-key", KEPT: "same" }],
  ])("follows .env at every start, under %s", (_name, loaded) => {
    write("ANTHROPIC_API_KEY=old-key # billed", "KEPT=same");
    const botEnv = botEnvReader(file, { PATH: "/bin", ...loaded });
    expect(botEnv()).toEqual({ PATH: "/bin", ANTHROPIC_API_KEY: "old-key", KEPT: "same" });

    write("CLAUDE_CODE_OAUTH_TOKEN=plan", "KEPT=same");
    expect(botEnv()).toEqual({ PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "plan", KEPT: "same" });

    write("CLAUDE_CODE_OAUTH_TOKEN=newer-plan");
    expect(botEnv()).toEqual({ PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "newer-plan" });
  });

  it("never touches a variable that was set elsewhere, which wins over .env", () => {
    write("ANTHROPIC_MODEL=from-file");
    const botEnv = botEnvReader(file, { ANTHROPIC_MODEL: "from-shell", TZ: "UTC" });
    write("ANTHROPIC_MODEL=changed", "TZ=changed");
    expect(botEnv()).toEqual({ ANTHROPIC_MODEL: "from-shell", TZ: "UTC" });
    write("");
    expect(botEnv()).toEqual({ ANTHROPIC_MODEL: "from-shell", TZ: "UTC" });
  });

  it("works without a .env", () => {
    const botEnv = botEnvReader(file, { PATH: "/bin" });
    expect(botEnv()).toEqual({ PATH: "/bin" });
  });
});
