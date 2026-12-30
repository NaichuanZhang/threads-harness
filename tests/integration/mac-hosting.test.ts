// ---------------------------------------------------------------------------
// npm run start:mac (scripts/mac). The checks of the settings run everywhere.
// The rest is about what macOS really enforces and which processes are really
// gone, so it runs on macOS only: the real scripts, sandbox and watchdog, with a
// stand-in for the bot and for the helper, in a throwaway home folder.
// ---------------------------------------------------------------------------

import { spawn, spawnSync, execFileSync, type ChildProcess } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const NODE_MODULES = realpathSync(join(ROOT, "node_modules"));
const onMac = process.platform === "darwin";

/** A script that should have refused goes on and never ends. SIGTERM makes it stop what it started. */
const RUN_TIMEOUT_MS = 25_000;

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

interface Checkout {
  /** Where the scripts are run from. The home folder is in it. */
  base: string;
  home: string;
  repo: string;
  /** Replaces .env, which always shares the dependencies this checkout borrows. */
  configure(...lines: string[]): void;
  run(script: string, ...args: string[]): Result;
  /** Runs shell commands in the sandbox, one after the other. */
  inside(...commands: string[]): Result[];
}

interface Result {
  status: number | null;
  output: string;
}

/** A home folder with a checkout in it. */
function checkout(): Checkout {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mac-hosting-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home");
  const repo = join(home, "code", "bot");
  mkdirSync(join(repo, "data"), { recursive: true });
  cpSync(join(ROOT, "scripts/mac"), join(repo, "scripts/mac"), { recursive: true });
  cpSync(join(ROOT, "src/daemon"), join(repo, "src/daemon"), { recursive: true });
  symlinkSync(NODE_MODULES, join(repo, "node_modules"));
  writeFileSync(join(repo, "package.json"), '{ "type": "module" }');
  writeFileSync(join(home, "diary.txt"), "private");
  const configure = (...lines: string[]) => writeFileSync(join(repo, ".env"), `${lines.join("\n")}\n`);
  configure(`MAC_SHARE_READONLY="${NODE_MODULES}"`);
  const run = (script: string, ...args: string[]): Result => {
    const { status, stdout, stderr } = spawnSync("/bin/bash", [join(repo, "scripts/mac", script), ...args], {
      cwd: base,
      encoding: "utf8",
      timeout: RUN_TIMEOUT_MS,
      env: { PATH: `${join(repo, "node_modules/.bin")}:${process.env.PATH}`, HOME: home, SECRET_OF_THE_SHELL: "1" },
    });
    return { status, output: stdout + stderr };
  };
  const inside = (...commands: string[]): Result[] => {
    const each = 'for c; do o="$(/bin/bash -c "$c" 2>&1)"; printf "%s\\036%s\\035" "$?" "$o"; done';
    const parts = run("sandbox.sh", "/bin/bash", "-c", each, "-", ...commands).output.split("\x1d");
    return parts.slice(0, -1).map((part) => {
      const [status, output] = part.split("\x1e");
      return { status: Number(status), output };
    });
  };
  return { base, home, repo, configure, run, inside };
}

const refused = { status: 1, output: expect.stringMatching(/not permitted/i) };

/** False when the process is gone. */
const signal = (pid: number, name: NodeJS.Signals | 0): boolean => {
  try {
    return process.kill(pid, name);
  } catch {
    return false;
  }
};
const alive = (pid: number): boolean => signal(pid, 0);

async function until(what: string, done: () => unknown, output: () => string): Promise<void> {
  const deadline = Date.now() + 25_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. Output:\n${output()}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("start:mac checks its settings", () => {
  it.each([
    ["a relative path", 'MAC_SHARE_READONLY="Documents"', /MAC_SHARE_READONLY: "Documents" has to be a full path/],
    ["a ~", "MAC_SHARE_WRITABLE=~/Documents", /MAC_SHARE_WRITABLE: "~\/Documents" has to be a full path/],
    ["a folder that does not exist", "MAC_SHARE_READONLY='/no/such folder' # my notes", /there is no folder \/no\/such folder\n/],
    ["the second in a list", "MAC_SHARE_READONLY=/usr:/no/such/folder", /there is no folder \/no\/such\/folder\n/],
    ["the whole home folder", "MAC_SHARE_READONLY=HOME", /contains your whole home folder/],
    ["a folder above it", "MAC_SHARE_WRITABLE=HOME/..", /contains your whole home folder/],
    ["the whole disk", "MAC_SHARE_READONLY=/", /contains your whole home folder/],
    ["a link", "MAC_SHARE_READONLY=HOME/link", /is not the real path of that folder. Copy it from here: .*\/home\/code\n/],
    ["the home folder as data folder", "DISCORDCLAW_DATA_DIR=HOME", /DISCORDCLAW_DATA_DIR: .*contains your whole home folder/],
    ["an address that is none", "MAC_HELPER_URL=localhost:4000", /MAC_HELPER_URL has to start with http/],
  ])("refuses %s", (_name, line, message) => {
    const { home, configure, run } = checkout();
    symlinkSync(join(home, "code"), join(home, "link"));
    configure(line.replace("HOME", home));
    const { status, output } = run("start.sh");
    expect(output).toMatch(message);
    expect(status).toBe(1);
  });

  it.each(["~/botdata", "$HOME/botdata", "/data/$USER"])("refuses the data folder %s, and creates nothing", (dir) => {
    const { repo, configure, run } = checkout();
    configure(`DISCORDCLAW_DATA_DIR=${dir}`);
    const { status, output } = run("start.sh");
    expect(output).toContain(`DISCORDCLAW_DATA_DIR: "${dir}" has a ~ or $`);
    expect(status).toBe(1);
    expect(readdirSync(repo).sort()).toEqual([".env", "data", "node_modules", "package.json", "scripts", "src"]);
  });

  it("reads .env without running it", () => {
    const { base, repo, configure, run } = checkout();
    configure('MAC_SHARE_READONLY="$(touch ran)"', "touch ran");
    expect(run("start.sh").output).toContain('"$(touch ran)" has to be a full path');
    expect([base, repo].map((dir) => existsSync(join(dir, "ran")))).toEqual([false, false]);
  });

  // deploy.sh sources .env, so bash itself says which of these lines are wrong.
  it("warns about a line in .env that deploy.sh could not run, without showing it", () => {
    const { repo, configure, run } = checkout();
    rmSync(join(repo, "node_modules")); // start.sh ends there
    const lines = [
      `A='KEY="$(cat hunter2)" ./run'`, 'A="./run --port 1" # a note', "export A=1", "  A=a#b", "A=", 'A="a \\"b\\""', `A='a'"b"c`,
      "# A=$(hunter2)", "", "A=https://example.com/?a=1",
      'A="KEY=$(cat hunter2) ./run"', "A=`cat hunter2`", "A=./run hunter2", "A = hunter2", 'A="$HUNTER2"', "A='it's hunter2'", 'A="hunter2',
      "A=a;hunter2", "A=a&hunter2", "hunter2",
    ];
    const warned = lines.map((line) => {
      configure("FIRST=1", line);
      const { output } = run("start.sh");
      expect(output).toContain("npm install");
      expect(output).not.toContain("hunter2");
      return output.includes("line 2");
    });
    const failed = lines.map((line) => {
      configure("FIRST=1", line);
      return spawnSync("/bin/bash", ["-euc", ". ./.env"], { cwd: repo }).status !== 0;
    });
    expect(Object.fromEntries(lines.map((line, i) => [line, warned[i]]))).toEqual(
      Object.fromEntries(lines.map((line, i) => [line, failed[i]])),
    );
    expect(failed.filter(Boolean)).toHaveLength(10);
  });

  it("does not warn about the examples in .env.example", () => {
    const { configure, run } = checkout();
    const examples = readFileSync(join(ROOT, ".env.example"), "utf8").replace(/^# ?(?=[A-Z_]+=)/gm, "");
    expect(examples).toMatch(/^MAC_HELPER_COMMAND='/m);
    configure(examples);
    const { output } = run("start.sh");
    expect(output).toContain("there is no folder /Users/you/");
    expect(output).not.toContain("Warning");
  });

  it("refuses arguments, missing dependencies, a missing .env, and a sandbox without a command", () => {
    const { repo, run } = checkout();
    expect(run("start.sh", "--port", "1")).toMatchObject({ status: 1, output: expect.stringContaining("no arguments") });
    expect(run("sandbox.sh")).toMatchObject({ status: 1, output: expect.stringContaining("Usage:") });
    rmSync(join(repo, "node_modules"));
    expect(run("start.sh")).toMatchObject({ status: 1, output: expect.stringContaining("npm install") });
    rmSync(join(repo, ".env"));
    expect(run("start.sh")).toMatchObject({ status: 1, output: expect.stringContaining("npm run setup") });
  });

  it.skipIf(onMac)("says so on another system", () => {
    expect(checkout().run("start.sh")).toMatchObject({ status: 1, output: expect.stringContaining("macOS only") });
  });
});

describe.runIf(onMac)("the macOS sandbox", () => {
  it("hides the home folder, except the checkout and the shared folders", () => {
    const { home, repo, configure, inside } = checkout();
    const docs = join(home, "Documents");
    for (const dir of ["Read only", "Writable", "Writable/not this one"]) {
      mkdirSync(join(docs, dir), { recursive: true });
      writeFileSync(join(docs, dir, "note"), `from ${dir}`);
    }
    configure(
      `MAC_SHARE_READONLY="${docs}/Read only:${docs}/Writable/not this one"`,
      `MAC_SHARE_WRITABLE='${docs}/Writable'`,
    );

    const closed = inside(
      `cat "${home}/diary.txt"`, `ls "${home}"`, `ls "${docs}"`, `touch "${home}/new"`, `ln "${home}/diary.txt" data/link`,
      `touch "${docs}/Read only/new"`, `touch "${docs}/Writable/not this one/new"`, "touch /opt/new || touch /usr/local/new",
    );
    expect(closed).toEqual(Array(8).fill(refused));
    expect(
      inside(`cat "${docs}/Read only/note"`, `cd "${docs}/Writable" && touch new && cat note`, "touch new data/new", "cat package.json"),
    ).toEqual(["from Read only", "from Writable", "", '{ "type": "module" }'].map((output) => ({ status: 0, output })));
    expect([existsSync(join(docs, "Writable/new")), existsSync(join(repo, "new"))]).toEqual([true, true]);
  });

  it("takes a path that writes its accents in another way than the disk does", () => {
    const { home, configure, inside } = checkout();
    const onDisk = join(home, "Caf\u00e9", "Re\u0301sume\u0301s");
    const typed = join(home, "Cafe\u0301", "R\u00e9sum\u00e9s");
    mkdirSync(join(onDisk, "data"), { recursive: true });
    writeFileSync(join(onDisk, "note"), "hello");
    configure(`MAC_SHARE_READONLY='${typed}'`, `DISCORDCLAW_DATA_DIR='${typed}/data'`);
    expect(inside(`cat '${typed}/note'`, `cat '${onDisk}/note'`, `touch ~/new '${typed}/data/new'`, `touch '${typed}/new'`)).toEqual([
      { status: 0, output: "hello" }, { status: 0, output: "hello" }, { status: 0, output: "" }, refused,
    ]);
  });

  it("starts with a clean environment, a home folder of its own and the data folder from .env", () => {
    const { home, configure, inside } = checkout();
    const data = join(home, "bot data");
    configure(`DISCORDCLAW_DATA_DIR="${data}"`);
    const [env, write] = inside("env", 'touch ~/new "$TMPDIR/new" && rm "$TMPDIR/new"');
    expect(env.output).toContain(`HOME=${data}/mac-home\n`);
    expect(env.output).not.toContain("SECRET_OF_THE_SHELL");
    expect(write.status).toBe(0);
    expect(existsSync(join(data, "mac-home/new"))).toBe(true);
  });

  it("keeps what runs outside it from being changed", () => {
    const { repo, configure, inside } = checkout();
    execFileSync("git", ["init", "-q"], { cwd: repo });
    configure("KEPT=1");
    mkdirSync(join(repo, "data/helper"));
    writeFileSync(join(repo, "data/helper/key"), "login");

    const commands = [
      "echo x >> .env", "rm -f .env", "echo x > other && mv -f other .env",
      "echo x >> .git/config", "echo x > .git/config.worktree", "echo x > .git/hooks/post-merge", "echo x > .git/commondir",
      "echo x >> scripts/mac/start.sh", "ln scripts/mac/start.sh same", "touch scripts/mac/new",
      "mv scripts away", "mv .git away", "mv data away", "cat data/helper/key", "touch data/helper/new",
    ];
    const results = inside(...commands);
    expect(Object.fromEntries(commands.map((c, i) => [c, results[i]]))).toEqual(Object.fromEntries(commands.map((c) => [c, refused])));
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe("KEPT=1\n");
    expect(inside("git add package.json && git -c user.name=bot -c user.email=user@example.com commit -qm x")).toEqual([{ status: 0, output: "" }]);
  });

  it("starts the installed Node, not one a session left in node_modules", () => {
    const { repo, inside } = checkout();
    rmSync(join(repo, "node_modules"));
    mkdirSync(join(repo, "node_modules/.bin"), { recursive: true });
    writeFileSync(join(repo, "node_modules/.bin/node"), `#!/bin/sh\ntouch "${repo}/ran"\n`, { mode: 0o755 });
    expect(inside("node -v")).toEqual([{ status: 0, output: process.version }]);
    expect(existsSync(join(repo, "ran"))).toBe(false);
  });

  it("lets deploy.sh update the checkout, unless the update changes the sandbox", () => {
    const { repo, configure, run } = checkout();
    configure(`MAC_SHARE_READONLY='${NODE_MODULES}'`, `MAC_HELPER_COMMAND='KEY="$(cat litellm-key)" ./run'`);
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=bot", "-c", "user.email=user@example.com", ...args], { cwd, encoding: "utf8", stdio: "pipe" });
    const publish = (file: string) => {
      writeFileSync(join(upstream, file), "changed");
      git(upstream, "add", "-A");
      git(upstream, "commit", "-qm", file);
    };
    cpSync(join(ROOT, "deploy.sh"), join(repo, "deploy.sh"));
    writeFileSync(join(repo, "package.json"), '{ "type": "module", "scripts": { "build": "touch data/built" } }');
    writeFileSync(join(repo, ".gitignore"), "data\nnode_modules\n.env\n");
    git(repo, "init", "-qb", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "first");
    const upstream = mkdtempSync("/private/tmp/mac-hosting-");
    cleanup.push(() => rmSync(upstream, { recursive: true, force: true }));
    git(upstream, "clone", "-q", repo, ".");
    git(repo, "remote", "add", "origin", upstream);

    publish("news");
    expect(run("sandbox.sh", "/bin/bash", "deploy.sh")).toMatchObject({ status: 0, output: expect.stringContaining("Deployment complete") });
    expect([existsSync(join(repo, "news")), existsSync(join(repo, "data/built"))]).toEqual([true, true]);

    publish("more");
    publish("scripts/mac/bot.sb");
    expect(run("sandbox.sh", "/bin/bash", "deploy.sh")).toMatchObject({ status: 1, output: expect.stringContaining("run git pull && npm ci yourself") });
    expect(git(repo, "status", "--porcelain"), "nothing is half done").toBe("");
  }, 60_000);

  it("has no other sandbox inside it, which is why a walled shell is refused there", () => {
    const probe = 'sandbox-exec -p "(version 1)(allow default)" /usr/bin/true';
    expect(spawnSync("/bin/bash", ["-c", probe]).status).toBe(0);
    expect(checkout().inside(probe)[0].status).not.toBe(0);
  });

  it("cannot reach other programs", async () => {
    const { repo, run, inside } = checkout();
    const socket = `/tmp/mac-hosting-${process.pid}.sock`;
    const server: Server = createServer((client) => client.end("hello")).listen(socket);
    cleanup.push(() => server.close());
    await new Promise((resolve) => server.once("listening", resolve));
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      env: { LOGIN_OF_THE_HELPER: "1" },
    });
    cleanup.push(() => other.kill("SIGKILL"));
    const commands = [
      `kill ${other.pid}`, "security list-keychains", "open /tmp", "osascript -e 1", "launchctl list", "crontab -l", "ps",
      `node -e 'require("net").connect("${socket}").on("error", (e) => { console.error("not permitted", e.code); process.exit(1); })'`,
    ];
    const results = inside(...commands);
    for (const [i, command] of commands.entries()) {
      expect(results[i].output, command).toMatch(/not permitted/i);
      expect(results[i].status, command).not.toBe(0);
    }
    // sysctl(KERN_PROCARGS2) is how programs read the environment of another one.
    writeFileSync(join(repo, "environment.pl"), `
      my ($size, $data) = (pack("Q", 1 << 20), "\\0" x (1 << 20));
      my $failed = syscall(202, pack("i3", 1, 49, $ARGV[0]), 3, $data, $size, 0, 0);
      print $failed ? "refused" : $data =~ /LOGIN_OF_THE_HELPER/ ? "visible" : "not there";
    `);
    const read = ["/usr/bin/perl", join(repo, "environment.pl"), String(other.pid)];
    expect(spawnSync(read[0], read.slice(1), { encoding: "utf8" }).stdout).toBe("visible");
    expect(run("sandbox.sh", ...read).output).toBe("refused");
    expect(alive(other.pid!)).toBe(true);
  });
});

// The bot leaves behind what a session can leave behind: a command in a process
// group of its own that ignores SIGTERM.
const STAND_IN_BOT = `
  import { spawn } from "node:child_process";
  import { writeFileSync } from "node:fs";
  const command = spawn("/bin/bash", ["-c", "trap '' TERM; while true; do sleep 1; done"], { detached: true, stdio: "ignore" });
  process.on("SIGTERM", () => { console.log("stand-in bot stops"); process.exit(0); });
  setInterval(() => {}, 1000);
  writeFileSync("data/pids", [process.pid, process.ppid, command.pid].join(" "));
  console.log("stand-in bot runs");
`;

const STAND_IN_HELPER = `
  import { appendFileSync } from "node:fs";
  import { createServer } from "node:http";
  createServer((req, res) => res.end("ready")).listen(Number(process.env.PORT), "127.0.0.1", () =>
    appendFileSync("pids", process.pid + "\\n"));
`;

const freePort = async (): Promise<number> => {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
};

/** A checkout with both stand-ins. It can be started more than once. */
interface Host extends Checkout {
  /** Starts npm run start:mac in a terminal, or start.sh with its output in a file in the home folder. */
  launch(how: "terminal" | "file"): Launched;
  botPids: () => number[];
  helperPids: () => number[];
  /** Resolves when start.sh and everything it started are gone. */
  gone: () => Promise<void>;
}

interface Launched {
  child: ChildProcess;
  output: () => string;
  exitCode: Promise<number | null>;
  /** Resolves when the bot runs, with the pid of its watchdog and that of the caffeinate that keeps the Mac awake. */
  runs: () => Promise<{ watchdog: number; caffeinate: number }>;
}

const pgrep = (...args: string[]): number[] =>
  spawnSync("pgrep", args, { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map(Number);

/** The helper answers on `port`. start.sh waits for `url`, and for `wait` seconds if that is given. */
function host({ port, url = `http://127.0.0.1:${port}/`, wait }: { port: number; url?: string; wait?: number }): Host {
  const place = checkout();
  const { home, repo } = place;
  place.configure(
    `MAC_SHARE_READONLY='${NODE_MODULES}'`,
    `MAC_HELPER_COMMAND='PORT="$(cat port)" node helper.mjs'`,
    `MAC_HELPER_URL='${url}'`,
  );
  writeFileSync(join(repo, "src/index.ts"), STAND_IN_BOT);
  mkdirSync(join(repo, "data/helper"));
  writeFileSync(join(repo, "data/helper/helper.mjs"), STAND_IN_HELPER);
  writeFileSync(join(repo, "data/helper/port"), String(port));
  const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ type: "module", scripts: { "start:mac": scripts["start:mac"] } }));
  const script = join(repo, "scripts/mac/start.sh");
  if (wait) {
    const text = readFileSync(script, "utf8");
    expect(text).toContain("\nHELPER_WAIT=120 ");
    writeFileSync(script, text.replace("\nHELPER_WAIT=120 ", `\nHELPER_WAIT=${wait} `));
  }

  const numbers = (path: string) =>
    existsSync(join(repo, path)) ? readFileSync(join(repo, path), "utf8").split(/\s+/).filter(Boolean).map(Number) : [];
  const botPids = () => numbers("data/pids");
  const helperPids = () => numbers("data/helper/pids");
  const caffeinates: number[] = [];
  // Whatever names a file of this checkout is start.sh, the watchdog or one of their shells.
  const all = () => [...botPids(), ...helperPids(), ...caffeinates, ...pgrep("-f", repo)];
  cleanup.push(() => all().forEach((pid) => signal(pid, "SIGKILL")));
  let output = () => "";

  const launch = (how: "terminal" | "file"): Launched => {
    const log = join(home, "bot.log");
    // script(1) runs a command in a terminal of its own. It cannot read from the kind of pipe Node makes.
    const args = how === "terminal" ? ["-c", "cat | script -q /dev/null npm run start:mac"] : [script];
    const out = how === "terminal" ? "pipe" : openSync(log, "w");
    const child = spawn("/bin/bash", args, {
      cwd: repo,
      stdio: ["pipe", out, out],
      env: { PATH: process.env.PATH, HOME: home },
      detached: true,
    });
    let printed = "";
    child.stdout?.on("data", (data: Buffer) => (printed += data));
    output = () => (how === "terminal" ? printed : readFileSync(log, "utf8"));
    const runs = async () => {
      await until("the bot", () => output().includes("stand-in bot runs"), output);
      const [watchdog] = numbers("data/daemon.pid");
      // By its parent, which is gone later on: one that outlives the watchdog must not be missed.
      await until("caffeinate", () => pgrep("-P", String(watchdog), "-x", "caffeinate").length === 1, output);
      const [caffeinate] = pgrep("-P", String(watchdog), "-x", "caffeinate");
      caffeinates.push(caffeinate);
      return { watchdog, caffeinate };
    };
    return { child, output, runs, exitCode: new Promise((resolve) => child.once("exit", resolve)) };
  };
  const gone = () => until("everything to end", () => !all().some(alive), () => `${output()}\nstill there: ${all().filter(alive)}`);
  return { ...place, launch, botPids, helperPids, gone };
}

/** Runs it with both stand-ins. */
async function start(how: "terminal" | "file") {
  const running = host({ port: await freePort() });
  const launched = running.launch(how);
  const pids = await launched.runs();
  expect([...running.botPids(), ...running.helperPids()].map(alive)).toEqual([true, true, true, true]);
  return { ...running, ...launched, ...pids };
}

/** Something of the user that has nothing to do with the bot, in a process group of its own. */
function otherProgram(cwd: string): number {
  const { pid } = spawn("/bin/sleep", ["300"], { cwd, detached: true, stdio: "ignore" });
  cleanup.push(() => signal(pid!, "SIGKILL"));
  return pid!;
}

describe.runIf(onMac)("start:mac", () => {
  it("leaves nothing running after Ctrl+C", async () => {
    const { child, gone, output } = await start("terminal");
    child.stdin!.end("\x03");
    await gone();
    expect(output()).toContain("stand-in bot stops");
  }, 60_000);

  it("leaves nothing running when the window is closed", async () => {
    const { child, gone } = await start("terminal");
    process.kill(-child.pid!, "SIGKILL"); // script and its terminal, not what runs in it
    await gone();
  }, 60_000);

  it("leaves nothing running after SIGTERM, and can write to a file the sandbox hides", async () => {
    const { child, gone, output, exitCode, repo } = await start("file");
    child.kill("SIGTERM");
    await gone();
    expect(await exitCode).toBe(0);
    expect(output()).toContain("stand-in bot stops");
    expect(readdirSync(join(repo, "data/helper")).sort()).toEqual(["helper.log", "helper.mjs", "pids", "port"]);
  }, 60_000);

  it("keeps the Mac awake from inside the sandbox, for as long as the watchdog runs", async () => {
    const { child, gone, caffeinate, output } = await start("file");
    const assertions = () => execFileSync("pmset", ["-g", "assertions"], { encoding: "utf8" });
    await until("the Mac to be kept awake", () => assertions().includes(`pid ${caffeinate}(caffeinate)`), assertions);
    expect(output()).not.toContain("may go to sleep");

    child.kill("SIGTERM");
    await gone();
    expect(alive(caffeinate)).toBe(false);
  }, 60_000);

  it("starts the helper again when it ends, and refuses to start twice", async () => {
    const { child, gone, helperPids, botPids, output, run } = await start("file");
    signal(helperPids()[0], "SIGKILL");
    await until("the next helper", () => helperPids().length === 2, output);
    expect(alive(helperPids()[1])).toBe(true);
    expect(botPids().every(alive)).toBe(true);

    expect(run("start.sh")).toMatchObject({ status: 1, output: expect.stringContaining(`already running from this folder. To stop it: kill ${child.pid}\n`) });
    child.kill("SIGTERM");
    await gone();
  }, 60_000);

  it("refuses to start twice while the first start still waits for the helper", async () => {
    const { launch, helperPids, run, gone } = host({ port: await freePort(), url: `http://127.0.0.1:${await freePort()}/` });
    const { child, output, exitCode } = launch("file");
    await until("the helper", () => output().includes("Waiting for the helper") && helperPids().length === 1, output);

    expect(run("start.sh")).toMatchObject({ status: 1, output: expect.stringContaining(`already running from this folder. To stop it: kill ${child.pid}\n`) });
    expect([child.pid!, ...helperPids()].map(alive)).toEqual([true, true]);
    child.kill("SIGTERM");
    await gone();
    expect(await exitCode).toBe(0);
  }, 60_000);

  it("refuses to start while a bot answers on the control socket", async () => {
    const { configure, launch } = host({ port: await freePort() });
    // A short path: a socket may have 103 characters.
    const data = mkdtempSync("/private/tmp/mac-hosting-");
    cleanup.push(() => rmSync(data, { recursive: true, force: true }));
    const bot = createHttpServer((_req, res) => res.end("ok")).listen(join(data, "control.sock"));
    cleanup.push(() => bot.close());
    await new Promise((resolve) => bot.once("listening", resolve));
    configure(`DISCORDCLAW_DATA_DIR='${data}'`);
    const { exitCode, output } = launch("file");
    expect(await exitCode).toBe(1);
    expect(output()).toContain("already running from this folder. Stop it first.");
  });

  it("gives up when the helper has no successful answer in time, and leaves other programs alone", async () => {
    const locked = createHttpServer((_req, res) => res.writeHead(401).end()).listen(0, "127.0.0.1");
    cleanup.push(() => locked.close());
    await new Promise((resolve) => locked.once("listening", resolve));
    const { port } = locked.address() as { port: number };
    const { home, repo, launch, helperPids, gone } = host({ port: await freePort(), url: `http://127.0.0.1:${port}/`, wait: 3 });
    // What an earlier start left behind, with pids that other programs have by now.
    const others = [otherProgram(home), otherProgram(home)];
    writeFileSync(join(repo, "data/helper/start.pid"), `${others[0]}\n`);
    writeFileSync(join(repo, "data/helper/helper.pid"), `${others[1]}\n`);

    const { exitCode, output } = launch("file");
    expect(await exitCode).toBe(1);
    expect(output()).toContain("No successful answer from MAC_HELPER_URL");
    expect(output()).not.toContain("Starting the bot");
    expect(helperPids()).toHaveLength(1);
    await gone();
    expect(others.map(alive)).toEqual([true, true]);
  });

  it("goes by the clock when the address takes a connection and never answers", async () => {
    const silent = createServer().listen(0, "127.0.0.1");
    cleanup.push(() => silent.close());
    await new Promise((resolve) => silent.once("listening", resolve));
    const { port } = silent.address() as { port: number };
    const { launch, gone } = host({ port: await freePort(), url: `http://127.0.0.1:${port}/`, wait: 6 });
    const before = Date.now();
    expect(await launch("file").exitCode).toBe(1);
    expect(Date.now() - before).toBeLessThan(20_000); // six tries of 5 seconds would take 36
    await gone();
  });

  it.each(["start.sh", "start.sh and the loop that restarts the helper"])("cleans up at the next start after kill -9 of %s", async (what) => {
    const { child, watchdog, exitCode, launch, run, gone, botPids, helperPids } = await start("file");
    const [inSandbox, [helper]] = [botPids(), helperPids()];
    const loop = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(helper)], { encoding: "utf8" }));
    if (what !== "start.sh") signal(loop, "SIGKILL");
    child.kill("SIGKILL");
    await exitCode;

    // The bot goes on without start.sh, and still needs its helper.
    expect(run("start.sh")).toMatchObject({ status: 1, output: expect.stringContaining(`To stop it: kill ${watchdog}\n`) });
    expect([...inSandbox, helper].map(alive)).toEqual([true, true, true, true]);
    process.kill(watchdog, "SIGTERM");
    await until("the bot and what a session left running to end", () => !inSandbox.some(alive), () => `still there: ${inSandbox.filter(alive)}`);

    const next = launch("file");
    await next.runs();
    expect([helper, loop].map(alive)).toEqual([false, false]);
    expect(helperPids().map(alive)).toEqual([false, true]);
    next.child.kill("SIGTERM");
    await gone();
  }, 60_000);
});
