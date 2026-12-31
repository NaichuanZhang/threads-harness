// What the plugins of a place give an agent: tools, and skills for its prompt.

import type { ToolServer } from "../providers/types.js";
import type { Seat, ToolHooks } from "../sdk/agent-setup.js";
import { COMMAND_LIMITS, commandServer, factsAbout } from "../sdk/command-server.js";
import type { CommandTool } from "../shared/command-spec.js";
import { runCommandTool, type ToolResult } from "../shared/command-tool.js";
import type { ListedSkill } from "../skills/service.js";
import type { Plugin } from "./manifest.js";
import { noteRun, skillName, type Ready } from "./service.js";

/** `node` is the one the bot runs with, whatever is first in PATH. */
export const programOf = ([program = "", ...args]: readonly string[]): string[] => [program === "node" ? process.execPath : program, ...args];

/** Also for `npm run plugin:try`, so that a tool is tried as it will run. */
export const runPluginTool = (plugin: Plugin, tool: CommandTool, input: unknown, env: Record<string, string>): Promise<ToolResult> =>
  runCommandTool({ ...tool, command: programOf(tool.command) }, input, env, { ...COMMAND_LIMITS, cwd: plugin.dir });

function toolsOf({ plugin, env }: Ready, seat: Seat, hooks: ToolHooks): ToolServer {
  return commandServer(plugin.name, plugin.tools, async (tool, input) => {
    const result = await runPluginTool(plugin, tool, input, { ...env, ...factsAbout(seat, hooks) });
    noteRun(plugin.dir, { at: Date.now(), tool: tool.name, ok: result.ok, text: result.ok ? "" : result.text });
    return result;
  });
}

/** One server for each, under the plugin's name. */
export const pluginServers = (plugins: readonly Ready[], seat: Seat, hooks: ToolHooks): Record<string, ToolServer> =>
  Object.fromEntries(plugins.filter(({ plugin }) => plugin.tools.length > 0).map((one) => [one.plugin.name, toolsOf(one, seat, hooks)]));

export const pluginSkills = (plugins: readonly Ready[]): ListedSkill[] =>
  plugins.flatMap(({ plugin }) => plugin.skills.map((skill) => ({ name: skillName(plugin, skill), description: skill.description, filePath: `${skill.dir}/SKILL.md` })));
