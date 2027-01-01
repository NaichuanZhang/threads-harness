// What the plugins of a place give an agent: tools, and skills for its prompt.

import type { ToolServer } from "../providers/types.js";
import type { Seat, ToolHooks } from "../sdk/agent-setup.js";
import { COMMAND_LIMITS, commandServer, factsAbout } from "../sdk/command-server.js";
import { contextOf } from "../sdk/context.js";
import type { CommandTool } from "../shared/command-spec.js";
import { runCommandTool, type ToolResult } from "../shared/command-tool.js";
import { programOf } from "./programs.js";
import type { ListedSkill } from "../skills/service.js";
import type { Plugin } from "./manifest.js";
import { serverOf } from "./server.js";
import { noteRun, skillName, type Ready } from "./service.js";

/** And which others it may know of, for a plugin with records of its own. */
type Speaker = NonNullable<ReturnType<NonNullable<ToolHooks["getSpeaker"]>>>;

function factsIn(
  seat: Pick<Seat, "channelId" | "parentId"> & { target?: Pick<Seat["target"], "guildId"> },
  hooks: Pick<ToolHooks, "getSpeaker">,
): Record<string, string> {
  const context = contextOf({ channelId: seat.channelId, parentId: seat.parentId, guildId: seat.target?.guildId });
  return { ...factsAbout(seat, hooks), ...(context ? { TH_CONTEXT: context.name } : {}) };
}

/** Also for `npm run plugin:try`, so that a tool is tried as it will run. */
export const runPluginTool = (plugin: Plugin, tool: CommandTool, input: unknown, env: Record<string, string>): Promise<ToolResult> =>
  runCommandTool({ ...tool, command: programOf(tool.command) }, input, env, { ...COMMAND_LIMITS, cwd: plugin.dir });

async function runNoted({ plugin, env }: Ready, tool: CommandTool, input: unknown, facts: Record<string, string>): Promise<ToolResult> {
  const result = await runPluginTool(plugin, tool, input, { ...env, ...facts });
  noteRun(plugin.dir, { at: Date.now(), tool: tool.name, ok: result.ok, text: result.ok ? "" : result.text });
  return result;
}

/** Where no agent asks, but somebody else of the bot for a person. */
export const runToolIn = (
  ready: Ready, tool: CommandTool, input: unknown,
  { channelId, parentId, guildId }: { channelId: string; parentId: string | null; guildId: string },
  speaker: Speaker,
): Promise<ToolResult> => runNoted(ready, tool, input, factsIn({ channelId, parentId, target: { guildId } }, { getSpeaker: () => speaker }));

const toolsOf = (ready: Ready, seat: Seat, hooks: ToolHooks): ToolServer =>
  commandServer(ready.plugin.name, ready.plugin.tools, (tool, input) => runNoted(ready, tool, input, factsIn(seat, hooks)));

/** Under the plugin's name its own server, or one for its tools. */
export const pluginServers = (plugins: readonly Ready[], seat: Seat, hooks: ToolHooks): Record<string, ToolServer> =>
  Object.fromEntries(
    plugins.flatMap((one): [string, ToolServer][] => {
      if (one.plugin.server) return [[one.plugin.name, serverOf(one, factsIn(seat, hooks))]];
      return one.plugin.tools.length > 0 ? [[one.plugin.name, toolsOf(one, seat, hooks)]] : [];
    }),
  );

export const pluginSkills = (plugins: readonly Ready[]): ListedSkill[] =>
  plugins.flatMap(({ plugin }) => plugin.skills.map((skill) => ({ name: skillName(plugin, skill), description: skill.description, filePath: `${skill.dir}/SKILL.md` })));
