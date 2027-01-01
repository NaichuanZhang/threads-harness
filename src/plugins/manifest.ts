// ---------------------------------------------------------------------------
// What a plugin is: a folder with plugin.json, and skills/ if it has any
//
// The file is in the open Agent Plugins format (agent-plugins.org). What only this bot
// knows is under `extensions["dev.threads-harness"]`, where other programs ignore it.
// Everything here is somebody else's text: it is checked, and limited so that all of it
// fits on what the operator is shown.
// ---------------------------------------------------------------------------

import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isInsideDir } from "../sdk/session-dirs.js";
import { UNIT_MS, waitMs, type Span } from "../interface/fields.js";
import { commandToolSchema, type CommandTool } from "../shared/command-spec.js";
import { filesOf } from "../skills/folder.js";
import { parseFrontmatter } from "../skills/frontmatter.js";

export const MANIFEST = "plugin.json";
export const EXTENSION = "dev.threads-harness";
/** Goes up with every change that an older or a newer plugin could trip over. 2: a plugin can have a check. 3: a server, and programs that stay on. */
export const INTERFACE = 3;
const CHECKS_SINCE = 2;
const SERVERS_SINCE = 3;

const MOST_TOOLS = 10;
const MOST_SKILLS = 10;
const MOST_SETTINGS = 10;
const MOST_SERVICES = 5;
/** Of every description. A skill's and a tool's go into each conversation they are in. */
const MOST_CHARS = 300;
/** Of all command lines with the names of their tools. The operator sees every one before they turn a plugin on. */
const MOST_COMMANDS = 800;

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** What runs a script, and its first argument when that is one. */
const INTERPRETER = /^(?:node|python3?|ruby|perl|php|lua|bash|sh)$/;
const SCRIPT = /^[^-].*\.(?:[cm]?[jt]s|py|sh|rb|php|pl|lua)$/;
const PROGRAM = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
/** The bot's own tools, a server whose tools Claude's CLI drops, and what would pass for the project's or the providers'. */
const RESERVED = /^(?:discordclaw|ide|threads-harness.*|claude.*|anthropic.*|official.*)$/;

const short = z.string().trim().min(1).max(MOST_CHARS);

const setting = z.strictObject({
  type: z.enum(["string", "number", "boolean"]),
  /** Discord takes 45 characters for the label of a field. */
  title: z.string().trim().min(1).max(45),
  description: z.string().trim().max(100).default(""),
  required: z.boolean().default(false),
  /** Never shown again, and kept in a file only the bot's user can read. */
  sensitive: z.boolean().default(false),
  default: z.union([z.string().max(500), z.number(), z.boolean()]).optional(),
  /** A choice of these and nothing else. */
  options: z.array(z.string().min(1).max(100)).min(2).max(25).optional(),
});

const EVERY: Span = [UNIT_MS.m, UNIT_MS.d];

/** A program that the bot runs by itself. It prints what is open, see check.ts. */
const check = z.strictObject({
  command: commandToolSchema.shape.command,
  every: z.string().default("5m").refine((text) => waitMs(text, EVERY) !== undefined, 'must be a time such as "5m" or "2h", from 1m to 1d'),
});

const program = z.strictObject({ command: commandToolSchema.shape.command });

const extension = z.strictObject({
  interface: z.number().int().positive(),
  requires: z.array(z.string().regex(PROGRAM, "must be the name of a program")).max(10).default([]),
  settings: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/, "must be lowercase letters, digits and _"), setting).default({}),
  tools: z.array(commandToolSchema.extend({ description: short })).max(MOST_TOOLS).default([]),
  check: check.optional(),
  /** An MCP server over stdin and stdout, for tools that are not the same everywhere. One for each agent, see server.ts. */
  server: program.optional(),
  /** Programs that the bot keeps running while the plugin is on, see services.ts. */
  services: z.record(z.string().regex(NAME, "must be lowercase letters, digits and -, at most 32"), program).default({}),
});

/** Other programs reject what the format does not know. Here it only has to have what is needed. */
const manifest = z.object({
  name: z.string().regex(NAME, "must be lowercase letters, digits and -, at most 32"),
  /** It is in the first line of the card, where words would pass for the bot's. */
  version: z.string().trim().regex(/^v?\d[0-9A-Za-z.+_-]{0,38}$/, 'must be a number such as "1.0.0"').default("0"),
  description: short,
  extensions: z.record(z.string(), z.unknown()).default({}),
});

export type Setting = z.infer<typeof setting>;

export interface PluginSkill {
  name: string;
  description: string;
  dir: string;
}

export interface Plugin {
  name: string;
  version: string;
  description: string;
  dir: string;
  requires: string[];
  settings: Record<string, Setting>;
  tools: CommandTool[];
  skills: PluginSkill[];
  check?: z.infer<typeof check>;
  server?: z.infer<typeof program>;
  services: Record<string, z.infer<typeof program>>;
}

/** Of one that cannot be read, or has no check: soon enough to see that it works again. */
export const everyMs = (plugin: Plugin | undefined): number => waitMs(plugin?.check?.every ?? "", EVERY) ?? 5 * UNIT_MS.m;

/** Throws with what is wrong, in words for whoever wrote it. */
export function readPlugin(dir: string): Plugin {
  const file = path.join(dir, MANIFEST);
  if (!existsSync(file)) throw new Error(`There is no ${MANIFEST} in ${path.basename(dir)}`);
  filesOf(dir); // its size, and that no link leads out of it
  const found = checked(manifest, parsed(readFileSync(file, "utf8")), "");
  if (RESERVED.test(found.name)) throw new Error(`${MANIFEST}: name: "${found.name}" is reserved`);
  const raw = found.extensions[EXTENSION] ?? { interface: INTERFACE };
  const wanted = (raw as { interface?: unknown }).interface;
  if (typeof wanted === "number" && wanted > INTERFACE) throw new Error(`It is made for a newer Threads Harness (interface ${wanted}, this one has ${INTERFACE}). Update the bot first`);
  const { interface: made, ...own } = checked(extension, raw, `extensions.${EXTENSION}.`);
  const plugin: Plugin = { name: found.name, version: found.version, description: found.description, dir, ...own, skills: skillsOf(dir) };
  if (plugin.check && made < CHECKS_SINCE) throw new Error(`${MANIFEST}: a check needs "interface": ${CHECKS_SINCE}`);
  const stays = plugin.server !== undefined || Object.keys(plugin.services).length > 0;
  if (stays && made < SERVERS_SINCE) throw new Error(`${MANIFEST}: a server and services need "interface": ${SERVERS_SINCE}`);
  const problem = problemOf(plugin);
  if (problem) throw new Error(`${MANIFEST}: ${problem}`);
  if (plugin.tools.length === 0 && plugin.skills.length === 0 && !plugin.check && !stays) throw new Error("It has no tools, no skills, no check, no server and no services");
  return plugin;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${MANIFEST} is not valid JSON: ${(err as Error).message}`);
  }
}

function checked<T>(schema: z.ZodType<T>, value: unknown, at: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const [first, ...others] = result.error.issues;
  // Of a name that is not allowed the reason is one level deeper.
  const why = first!.code === "invalid_key" ? `the name ${first!.issues[0]?.message ?? "is not allowed"}` : first!.message;
  throw new Error(`${MANIFEST}: ${at}${first!.path.join(".")}: ${why}${others.length > 0 ? ` (and ${others.length} more)` : ""}`);
}

/** What the schema cannot say. */
function problemOf(plugin: Plugin): string | undefined {
  const { dir, requires, settings, tools, services } = plugin;
  if (Object.keys(settings).length > MOST_SETTINGS) return `more than ${MOST_SETTINGS} settings`;
  if (plugin.server && tools.length > 0) return "with a server, all tools come from there. Leave out tools, or make two plugins of it";
  if (Object.keys(services).length > MOST_SERVICES) return `more than ${MOST_SERVICES} services`;
  const twice = tools.find((tool, n) => tools.findIndex(({ name }) => name === tool.name) !== n);
  if (twice) return `two tools have the name ${twice.name}`;
  for (const [name, { type, options, default: usual, sensitive }] of Object.entries(settings)) {
    if (options && new Set(options).size < options.length) return `settings.${name}: an option is there twice`;
    if (options && type !== "string") return `settings.${name}: only a string can have options`;
    if (sensitive && (type !== "string" || options)) return `settings.${name}: only a plain string can be sensitive`;
    if (sensitive && usual !== undefined) return `settings.${name}: a key cannot have a default`;
    if (usual !== undefined && typeof usual !== type) return `settings.${name}: the default is not a ${type}`;
    if (options && usual !== undefined && !options.includes(String(usual))) return `settings.${name}: the default is not one of the options`;
  }
  for (const { name, input } of tools) {
    const long = Object.entries(input).find(([, { description }]) => description.length > MOST_CHARS);
    if (long) return `the description of ${long[0]} in ${name} has more than ${MOST_CHARS} characters`;
  }
  const programs = programsOf(plugin);
  // With what stands around a service on the card, so that there is room for all of them.
  if ([...tools.map(({ name }) => name), ...Object.keys(services).map((name) => `\`${name}\` (stays on) \`\` · `), ...programs.map(({ command }) => commandLine(command))].join("").length > MOST_COMMANDS) return `the names and command lines of its tools have more than ${MOST_COMMANDS} characters in all. Put what is long into a file`;
  for (const { what, command } of programs) {
    const [program = "", script = ""] = command;
    if (command.some((part) => /[\p{Cc}\p{Cf}]/u.test(part))) return `the command of ${what} has a character that nobody can see, such as a line break. Put it into a file`;
    if (program.startsWith("./")) {
      const file = path.resolve(dir, program);
      if (!isInsideDir(dir, file) || !existsSync(file) || !statSync(file).isFile()) return `the program of ${what} is not in the folder: ${program}`;
      if (!isExecutable(file)) return `${program} may not be run. chmod +x ${program} allows it`;
    } else if (program !== "node" && !requires.includes(program)) {
      return `${what} runs ${program}. Name it in requires, so that people are told when they do not have it`;
    }
    if (INTERPRETER.test(program) && SCRIPT.test(script) && !existsSync(path.resolve(dir, script))) return `${what} runs ${script}, which is not in the folder. What has to be built must be in the repository too`;
  }
  return undefined;
}

/** Everything that it runs by itself, or that an agent can have run. What nobody watches comes first. */
export const programsOf = ({ services, check, server, tools }: Plugin): { what: string; command: string[] }[] => [
  ...Object.entries(services).map(([name, { command }]) => ({ what: `the service ${name}`, command })),
  ...(check ? [{ what: "the check", command: check.command }] : []),
  ...(server ? [{ what: "the server", command: server.command }] : []),
  ...tools.map(({ name, command }) => ({ what: `the tool ${name}`, command })),
];

/** As somebody would type it. */
export const commandLine = (command: readonly string[]): string => command.map((part) => (/^[\w@%+=:,./-]+$/.test(part) ? part : JSON.stringify(part))).join(" ");

export function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function skillsOf(dir: string): PluginSkill[] {
  const folder = path.join(dir, "skills");
  if (!existsSync(folder)) return [];
  const names = readdirSync(folder).filter((name) => existsSync(path.join(folder, name, "SKILL.md"))).sort();
  if (names.length > MOST_SKILLS) throw new Error(`More than ${MOST_SKILLS} skills`);
  return names.map((name) => {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(name)) throw new Error(`skills/${name}: the name of a skill has small letters, digits and -`);
    const { description = "" } = parseFrontmatter(readFileSync(path.join(folder, name, "SKILL.md"), "utf8")).frontmatter;
    if (!description.trim()) throw new Error(`skills/${name}/SKILL.md has no description`);
    if (description.length > MOST_CHARS) throw new Error(`skills/${name}/SKILL.md: the description has more than ${MOST_CHARS} characters`);
    return { name, description: description.trim(), dir: path.join(folder, name) };
  });
}
