// ---------------------------------------------------------------------------
// An agent inside limits (StartOptions.walls)
//
// Everything is a list of what there is, never of what there is not: the tools, the
// variables, the hosts, the folder. So what a later CLI adds is not there either. The
// CLI enforces it, and refuses to start where it cannot. walls-cli.test.ts tries to get
// out of it with the real CLI.
// ---------------------------------------------------------------------------

import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DATA_DIR, PROJECT_ROOT } from "../../shared/paths.js";
import type { StartOptions, Walls } from "../types.js";
import { realFolder } from "./notes.js";

/** A model that looks at the files it was sent, and one that works. No web, no subagents. */
const BUILT_IN: Record<Walls["shell"], readonly string[]> = {
  none: ["Read"],
  walled: ["Bash", "Read", "Edit", "Write", "Glob", "Grep"],
};

/** What any program needs. Commands in a walled shell get these and nothing else of the bot's. */
const PLAIN = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TZ", "TMPDIR", "TERM", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "NODE_USE_ENV_PROXY"]);
const isPlain = (name: string): boolean => PLAIN.has(name) || name.startsWith("LC_");
/** What the CLI needs to reach the model. Not seen by what it runs. */
const FOR_THE_CLI = /^(?:ANTHROPIC_|CLAUDE_|AWS_|GOOGLE_|CLOUD_ML_|VERTEX_|AZURE_|API_TIMEOUT_MS$|ENABLE_|DISABLE_|FORCE_|IS_SANDBOX$|HTTPS?_PROXY$|NO_PROXY$|https?_proxy$|no_proxy$)/;

export function envWithin(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => isPlain(name) || FOR_THE_CLI.test(name)));
}

/** Where files that people send arrive, in the session's folder. */
const INBOX = "inbox";

/**
 * Folders that programs are in. Everything else of the machine cannot be read. On Linux not
 * /proc and /dev: a command gets its own there, and the real ones show the bot's processes.
 * On a Mac /var is a link, by which Apple's git, make and python3 find themselves.
 */
const PROGRAMS = process.platform === "darwin"
  ? ["/usr", "/bin", "/sbin", "/opt", "/etc", "/dev", "/System", "/Library", "/private/etc", "/private/var/db", "/private/var/select", "/var"]
  : ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32", "/opt", "/etc", "/nix", "/snap"];

/** What of the installed Node a program needs. Not the folder around it: that can be somebody's home. */
function nodeFiles(node: string): string[] {
  const bin = path.dirname(node);
  return [node, ...["npm", "npx", "corepack"].map((name) => path.join(bin, name)), path.join(bin, "../lib/node_modules")];
}

const isWithin = (inner: string, outer: string): boolean => inner === outer || inner.startsWith(outer === "/" ? outer : `${outer}/`);

/**
 * A folder without some that are in it, as the list of what else is there. What may be read
 * wins over what may not, so an exception cannot be written down in another way.
 */
function without(folder: string, hidden: readonly string[]): string[] {
  if (hidden.some((one) => isWithin(folder, one))) return [];
  if (!hidden.some((one) => isWithin(one, folder))) return [folder];
  return readdirSync(folder).flatMap((name) => without(path.join(folder, name), hidden));
}

/** Where programs are. The bot itself, its data and the home folder can be there too, as in /opt. */
export function programFiles(node = process.execPath, folders: readonly string[] = PROGRAMS, hidden: readonly string[] = [PROJECT_ROOT, DATA_DIR, homedir()]): string[] {
  const secret = hidden.map(realFolder);
  return [...folders.flatMap((folder) => (existsSync(folder) ? without(folder, secret) : [])), ...nodeFiles(realFolder(node)).filter((file) => existsSync(file))];
}

function sandbox({ hosts, readable }: Walls, dir: string, temp: string, env: NodeJS.ProcessEnv): NonNullable<NonNullable<Exclude<Options["settings"], string>>["sandbox"]> {
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: true,
    network: { allowedDomains: [...hosts], strictAllowlist: true, allowAllUnixSockets: false, allowLocalBinding: false },
    filesystem: {
      denyRead: ["/"],
      allowWrite: [dir, temp],
      // What people sent stays as it came, and the bot can put more there: no link of the agent's is in its way.
      denyWrite: [path.join(dir, INBOX)],
      allowRead: [dir, temp, ...readable.map(realFolder), ...programFiles()],
    },
    credentials: { envVars: Object.keys(env).filter((name) => !isPlain(name)).map((name) => ({ name, mode: "deny" as const })) },
  };
}

/**
 * What commands print goes through files in here. The CLI's usual folder for that is one
 * for all sessions of the user, and with a long path it quietly takes that one again.
 */
function tempFolder(dir: string): string {
  const temp = `${realFolder("/tmp")}/th-${createHash("sha256").update(dir).digest("hex").slice(0, 16)}`;
  mkdirSync(temp, { recursive: true, mode: 0o700 });
  // Everybody can write to /tmp, so somebody else can have made it first.
  const { uid } = lstatSync(temp);
  if (!lstatSync(temp).isDirectory() || uid !== process.getuid?.()) throw new Error(`${temp} belongs to somebody else`);
  return temp;
}

let isRefused: boolean | undefined;

/**
 * The CLI itself says when its programs for this are missing on Linux. A Mac has them, but
 * no sandbox can be made inside another one, and then every single command would fail.
 */
export function shellProblem(): string | undefined {
  if (process.platform !== "darwin") return undefined;
  isRefused ??= spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore", timeout: 5000 }).status !== 0;
  return isRefused ? "a walled shell cannot be made inside the sandbox that this bot runs in, as with start:mac" : undefined;
}

/** The options of a session without limits, with everything outside them taken away. */
export function withinWalls(base: Options, { walls, cwd, tools, instructions }: Pick<StartOptions, "cwd" | "tools" | "instructions"> & { walls: Walls }): Options {
  const dir = realFolder(cwd);
  const temp = tempFolder(dir);
  mkdirSync(path.join(dir, INBOX), { recursive: true });
  // The way to the hosts is a proxy, which Node's own fetch() would not use.
  const env = { ...envWithin(base.env ?? {}), CLAUDE_CODE_TMPDIR: temp, ...(walls.hosts.length > 0 ? { NODE_USE_ENV_PROXY: "1" } : {}) };
  const builtIn = [...BUILT_IN[walls.shell]];
  const settings = typeof base.settings === "object" ? base.settings : {};
  const { allowDangerouslySkipPermissions: _skip, ...others } = base;
  return {
    ...others,
    cwd: dir,
    env,
    // What is not allowed by name is refused, without asking anybody.
    permissionMode: "dontAsk",
    tools: builtIn,
    allowedTools: [...builtIn, ...Object.keys(tools).map((server) => `mcp__${server}`)],
    settingSources: [],
    strictMcpConfig: true,
    systemPrompt: { type: "custom", prompt: instructions, snapshot: false },
    settings: {
      ...settings,
      permissions: {
        deny: [`Edit(/${path.join(dir, INBOX)}/**)`],
        blockReadsExemptPaths: walls.readable.map(realFolder),
        blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true, denyInsteadOfPrompting: true,
      },
      ...(walls.shell === "walled" ? { sandbox: sandbox(walls, dir, temp, env) } : {}),
    },
  };
}
