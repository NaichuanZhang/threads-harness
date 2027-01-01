// Tools of plugins in a voice call. None is there from the start, because what a tool
// answers goes to the voice model's cloud and is heard in the channel: the operator asks for
// it in the call. Only plugins that are on for this voice channel can be had, so what a tool
// runs was approved before.

import { mkdirSync } from "node:fs";
import type { VoiceBasedChannel } from "discord.js";
import { toolDefinition } from "../guest/tools.js";
import { pluginsAt, type Ready } from "../plugins/service.js";
import { runToolIn } from "../plugins/tools.js";
import { sdkSessionDir } from "../sdk/session-dirs.js";
import type { CommandTool } from "../shared/command-spec.js";
import { profileAt } from "../shared/config.js";
import type { VoiceTool } from "../voice/realtime.js";

const MAX_ANSWER_CHARS = 4_000;
/** Of a tool's name, in the API of the voice model. */
const MAX_NAME_CHARS = 64;

/** Two that are long can begin alike. */
const shortName = (name: string, at: number): string => (name.length > MAX_NAME_CHARS ? `${name.slice(0, MAX_NAME_CHARS - 4)}_${at}` : name);

interface Offered { plugin: Ready; tool: CommandTool; name: string }

export class CallPlugins {
  private readonly added = new Set<string>();

  constructor(private readonly channel: VoiceBasedChannel, private readonly operatorId: string) {}

  /** With tools that are programs of their own. Looked up each time: one can be turned off during the call. */
  private available(): Ready[] {
    // As for agents: where a profile says what there is, there are no plugins.
    if (profileAt(this.channel.id, null)) return [];
    return pluginsAt({ channelId: this.channel.id, parentId: null }).filter(({ plugin }) => plugin.tools.length > 0);
  }

  private offered(): Offered[] {
    return this.available()
      .filter(({ plugin }) => this.added.has(plugin.name))
      .flatMap((plugin) => plugin.plugin.tools.map((tool, at) => ({ plugin, tool, name: shortName(`${plugin.plugin.name}__${tool.name}`, at) })));
  }

  tools(): VoiceTool[] {
    return this.offered().map(({ tool, name }) => ({ type: "function", name, description: tool.description, parameters: toolDefinition(tool).input_schema }));
  }

  /** What is there, and what else could be. */
  list(): object {
    const all = this.available().map(({ plugin: { name, description } }) => ({ name, description }));
    return {
      added: all.filter(({ name }) => this.added.has(name)),
      can_be_added: all.filter(({ name }) => !this.added.has(name)),
      others: "The operator turns on more plugins with /plugins in the chat of this voice channel",
    };
  }

  /** Throws with a reason that can be said. */
  change(name: string, isIn: boolean): void {
    const wanted = name.toLowerCase();
    const known = this.available().map(({ plugin }) => plugin.name);
    if (isIn && !known.includes(wanted)) throw new Error(`No plugin ${name} is on in this voice channel. There are: ${known.join(", ") || "none"}`);
    if (isIn) this.added.add(wanted);
    else if (!this.added.delete(wanted)) throw new Error(`The tools of ${name} are not in this call`);
  }

  has(name: string): boolean {
    return this.offered().some((one) => one.name === name);
  }

  async run(name: string, input: unknown): Promise<object> {
    const found = this.offered().find((one) => one.name === name);
    if (!found) throw new Error(`There is no tool ${name} in this call`);
    const place = { channelId: this.channel.id, parentId: null, guildId: this.channel.guild.id };
    mkdirSync(sdkSessionDir(place.channelId, null), { recursive: true }); // a program is told of it
    const { ok, text } = await runToolIn(found.plugin, found.tool, input, place, { id: this.operatorId, role: "operator" });
    const answer = text.length > MAX_ANSWER_CHARS ? `${text.slice(0, MAX_ANSWER_CHARS)}…` : text;
    return ok ? { answer: answer || "Done" } : { error: answer || "It failed" };
  }
}
