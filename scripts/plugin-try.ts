// npm run plugin:try -- <folder or address on GitHub> [tool] ['{"input": "as JSON"}'] [--check] [--set name=value …]
//
// Reads a plugin as the bot does and runs one of its tools, or its check, as the bot would. No Discord, no
// model, no config. For whoever writes one, see docs/plugins.md.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCheck } from "../src/plugins/check.js";
import { fetchPlugin } from "../src/plugins/github.js";
import { commandLine, MANIFEST, readPlugin, type Plugin } from "../src/plugins/manifest.js";
import { envOf, missingPrograms } from "../src/plugins/service.js";
import { missingSettings, valueFrom } from "../src/plugins/settings.js";
import type { Value } from "../src/plugins/store.js";
import { runPluginTool } from "../src/plugins/tools.js";
import { parseGitHubAddress } from "../src/skills/github-address.js";

const isCheck = process.argv.includes("--check");
const args = process.argv.slice(2).filter((arg) => arg !== "--check");
const typed: Record<string, string> = {};
const others: string[] = [];
for (let at = 0; at < args.length; at++) {
  if (args[at] !== "--set") others.push(args[at]!);
  else {
    const [name = "", ...value] = (args[++at] ?? "").split("=");
    typed[name] = value.join("=");
  }
}
const [folder, toolName, input = "{}"] = others;

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function summary({ name, version, description, tools, skills, settings, check }: Plugin): string {
  const list = (title: string, lines: string[]) => (lines.length === 0 ? [] : [title, ...lines.map((line) => `  ${line}`)]);
  return [
    `✓ ${name} ${version}: ${description}`,
    ...list("Tools", tools.flatMap((tool) => [`${tool.name}(${Object.keys(tool.input).join(", ")}): ${tool.description}`, `  runs ${commandLine(tool.command)}`])),
    ...list("Skills", skills.map((skill) => `${name}:${skill.name}: ${skill.description}`)),
    ...(check ? [`Check, every ${check.every}: ${commandLine(check.command)}. --check runs it`] : []),
    ...list("Settings", Object.entries(settings).map(([key, { title, required, sensitive }]) => `${key}: ${title}${required ? ", required" : ""}${sensitive ? ", a key" : ""}`)),
  ].join("\n");
}

if (!folder) fail("Which one? npm run plugin:try -- <folder or address on GitHub> [tool] ['{…}'] [--check] [--set name=value]");
let plugin: Plugin;
try {
  plugin = /^https?:/i.test(folder) ? await fetched(folder) : readPlugin(path.resolve(folder));
} catch (err) {
  fail((err as Error).message);
}
const strange = Object.keys(typed).find((name) => !Object.hasOwn(plugin.settings, name));
if (strange !== undefined) fail(`There is no setting ${strange}`);
const programs = missingPrograms(plugin);
if (programs.length > 0) console.log(`⚠ This machine does not have ${programs.join(", ")}. The bot would not use the plugin`);
if (!toolName && !isCheck) {
  console.log(summary(plugin));
  process.exit(0);
}

if (isCheck && toolName) fail("Either a tool or --check");
if (isCheck && !plugin.check) fail("It has no check");
const tool = isCheck ? undefined : plugin.tools.find(({ name }) => name === toolName) ?? fail(`There is no tool ${toolName}. It has ${plugin.tools.map(({ name }) => name).join(", ") || "none"}`);
let values: Record<string, Value>;
try {
  values = Object.fromEntries(Object.entries(typed).map(([name, text]) => [name, valueFrom(plugin.settings[name]!, text)]));
} catch (err) {
  fail((err as Error).message);
}
const keys = Object.fromEntries(Object.entries(typed).filter(([name]) => plugin.settings[name]!.sensitive));
const missing = missingSettings(plugin, values, keys);
if (missing.length > 0) console.log(`⚠ No value for ${missing.join(", ")}. The bot would not use the plugin before it has one`);
let given: unknown;
try {
  given = JSON.parse(input);
} catch {
  fail("The input is not valid JSON");
}
const data = mkdtempSync(path.join(tmpdir(), "th-plugin-data-"));
if (!tool) await tryCheck();
const started = Date.now();
const { ok, text } = await runPluginTool(plugin, tool!, given, { ...envOf(plugin, data, values, keys), TH_PLACE: "discord:100000000000000001", TH_PARENT: "", TH_FOLDER: data, TH_USER_ID: "", TH_USER_ROLE: "" });
console.log(`${ok ? "✓" : "✗"} ${tool!.name}, ${((Date.now() - started) / 1000).toFixed(1)} s. The agent gets:\n${text || (ok ? "Done." : "It failed.")}`);
process.exit(ok ? 0 : 1);

/** What others get, which can be less than what is in the author's own folder. */
async function fetched(address: string): Promise<Plugin> {
  const { plugin, dir, commit } = await fetchPlugin(parseGitHubAddress(address, MANIFEST));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  console.log(`From commit ${commit}`);
  return plugin;
}

/** Twice, because the bot does it again and again: what has another id the second time would wake an agent each time. */
async function tryCheck(): Promise<never> {
  try {
    const env = envOf(plugin, data, values, keys);
    const [first, second] = [await runCheck(plugin, env), await runCheck(plugin, env)];
    const lines = first.items.map(({ id, text }) => `  ${id}: ${text}`);
    console.log(first.items.length === 0 ? "✓ The check finds nothing open. Nobody is woken" : [`✓ The check finds ${first.items.length} open. An agent would be woken with:`, `  ${first.text}`, ...lines, `Asked again after ${first.againAfterMs / 60_000} min while something stays open, and ${first.maxTries} times in all`].join("\n"));
    const others = second.items.filter(({ id }) => !first.items.some((item) => item.id === id));
    if (others.length > 0) console.log(`⚠ The second time it finds others: ${others.map(({ id }) => id).join(", ")}. A new id is something new, and wakes an agent. Keep what changes, such as a number or a time, in the text`);
    process.exit(0);
  } catch (err) {
    fail(`The check failed, so nobody is woken: ${(err as Error).message}`);
  }
}
