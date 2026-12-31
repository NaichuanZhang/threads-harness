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
import { commandToolSchema, type CommandTool } from "../shared/command-tool.js";
import { filesOf } from "../skills/folder.js";
import { parseFrontmatter } from "../skills/frontmatter.js";

export const MANIFEST = "plugin.json";
export const EXTENSION = "dev.threads-harness";
/** Goes up with every change that an older or a newer plugin could trip over. */
export const INTERFACE = 1;

const MOST_TOOLS = 10;
const MOST_SKILLS = 10;
const MOST_SETTINGS = 10;
/** Of every description. A skill's and a tool's go into each conversation they are in. */
const MOST_CHARS = 300;

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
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

const extension = z.strictObject({
  interface: z.number().int().positive(),
  requires: z.array(z.string().regex(PROGRAM, "must be the name of a program")).max(10).default([]),
  settings: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/, "must be lowercase letters, digits and _"), setting).default({}),
  tools: z.array(commandToolSchema.extend({ description: short })).max(MOST_TOOLS).default([]),
});

/** Other programs reject what the format does not know. Here it only has to have what is needed. */
const manifest = z.object({
  name: z.string().regex(NAME, "must be lowercase letters, digits and -, at most 32"),
  version: z.string().trim().min(1).max(40).default("0"),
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
}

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
  const { interface: _interface, ...own } = checked(extension, raw, `extensions.${EXTENSION}.`);
  const plugin: Plugin = { name: found.name, version: found.version, description: found.description, dir, ...own, skills: skillsOf(dir) };
  const problem = problemOf(plugin);
  if (problem) throw new Error(`${MANIFEST}: ${problem}`);
  if (plugin.tools.length === 0 && plugin.skills.length === 0) throw new Error("It has neither tools nor skills");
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
function problemOf({ dir, requires, settings, tools }: Plugin): string | undefined {
  if (Object.keys(settings).length > MOST_SETTINGS) return `more than ${MOST_SETTINGS} settings`;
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
  for (const { name, command, input } of tools) {
    const long = Object.entries(input).find(([, { description }]) => description.length > MOST_CHARS);
    if (long) return `the description of ${long[0]} in ${name} has more than ${MOST_CHARS} characters`;
    const [program = ""] = command;
    if (program.startsWith("./")) {
      const file = path.resolve(dir, program);
      if (!isInsideDir(dir, file) || !existsSync(file) || !statSync(file).isFile()) return `the program of ${name} is not in the folder: ${program}`;
      if (!isExecutable(file)) return `${program} may not be run. chmod +x ${program} allows it`;
    } else if (program !== "node" && !requires.includes(program)) {
      return `the tool ${name} runs ${program}. Name it in requires, so that people are told when they do not have it`;
    }
  }
  return undefined;
}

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
