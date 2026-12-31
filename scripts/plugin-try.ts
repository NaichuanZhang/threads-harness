// npm run plugin:try -- <folder> [tool] ['{"input": "as JSON"}'] [--set name=value …]
//
// Reads a plugin as the bot does and runs one of its tools as the bot would. No Discord, no
// model, no config. For whoever writes one, see docs/plugins.md.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readPlugin, type Plugin } from "../src/plugins/manifest.js";
import { envOf, missingPrograms } from "../src/plugins/service.js";
import { missingSettings, valueFrom } from "../src/plugins/settings.js";
import type { Value } from "../src/plugins/store.js";
import { runPluginTool } from "../src/plugins/tools.js";

const args = process.argv.slice(2);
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

function summary({ name, version, description, tools, skills, settings }: Plugin): string {
  const list = (title: string, lines: string[]) => (lines.length === 0 ? [] : [title, ...lines.map((line) => `  ${line}`)]);
  return [
    `✓ ${name} ${version}: ${description}`,
    ...list("Tools", tools.map((tool) => `${tool.name}(${Object.keys(tool.input).join(", ")}): ${tool.description}`)),
    ...list("Skills", skills.map((skill) => `${name}:${skill.name}: ${skill.description}`)),
    ...list("Settings", Object.entries(settings).map(([key, { title, required, sensitive }]) => `${key}: ${title}${required ? ", required" : ""}${sensitive ? ", a key" : ""}`)),
  ].join("\n");
}

if (!folder) fail("Which folder? npm run plugin:try -- <folder> [tool] ['{…}'] [--set name=value]");
let plugin: Plugin;
try {
  plugin = readPlugin(path.resolve(folder));
} catch (err) {
  fail((err as Error).message);
}
const strange = Object.keys(typed).find((name) => !Object.hasOwn(plugin.settings, name));
if (strange !== undefined) fail(`There is no setting ${strange}`);
const programs = missingPrograms(plugin);
if (programs.length > 0) console.log(`⚠ This machine does not have ${programs.join(", ")}. The bot would not use the plugin`);
if (!toolName) {
  console.log(summary(plugin));
  process.exit(0);
}

const tool = plugin.tools.find(({ name }) => name === toolName) ?? fail(`There is no tool ${toolName}. It has ${plugin.tools.map(({ name }) => name).join(", ") || "none"}`);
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
const started = Date.now();
const { ok, text } = await runPluginTool(plugin, tool, given, { ...envOf(plugin, data, values, keys), TH_PLACE: "discord:100000000000000001", TH_PARENT: "", TH_FOLDER: data, TH_USER_ID: "", TH_USER_ROLE: "" });
console.log(`${ok ? "✓" : "✗"} ${tool.name}, ${((Date.now() - started) / 1000).toFixed(1)} s. The agent gets:\n${text || (ok ? "Done." : "It failed.")}`);
process.exit(ok ? 0 : 1);
