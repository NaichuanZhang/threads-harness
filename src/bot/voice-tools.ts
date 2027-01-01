// The tools of the voice model, as it sees them. What they do is in voice-secretary.ts.

import { PROVIDERS } from "../providers/registry.js";
import { plannedAgent } from "../sdk/index.js";
import { getEffectiveSdkModelPin, isAutoMode } from "../shared/model-router.js";
import { getSelectedModel, knownModelIds, pickByFamily } from "../shared/models.js";
import type { VoiceTool } from "../voice/realtime.js";
import { resolveStartModel, startLabel } from "./model-show.js";

/** What each family is good for, the smallest first. The model does not know them. */
const FAMILIES = {
  haiku: "haiku for something small and quick",
  sonnet: "sonnet for everyday work",
  opus: "opus for hard work, such as code, research or planning",
  fable: undefined,
  mythos: undefined,
} satisfies Record<string, string | undefined>;

/** Short names, because the model has to say them. */
export function modelNames(): string[] {
  const ids = knownModelIds();
  return [
    ...Object.keys(FAMILIES).filter((family) => pickByFamily(family, ids)),
    ...PROVIDERS.filter((provider) => provider.modelPrefix && provider.isReady()).map(({ id }) => id),
  ];
}

interface Channel { id: string; name: string }

/** Has somebody given this channel a model, or a model server? */
function hasOwnModel({ id }: Channel): boolean {
  const { pinned, server } = plannedAgent(id);
  return Boolean(pinned || server);
}

/** Which model a task gets. Where somebody has decided that, or the router does, the voice model does not. */
function modelRule(usualChannel: Channel | undefined, channels: Channel[], names: string[]): string {
  const usual = usualChannel ? `Without it, the thread runs on ${startLabel(resolveStartModel(usualChannel.id))}.` : "";
  const isDecided = isAutoMode() || getSelectedModel() || getEffectiveSdkModelPin() || (usualChannel && hasOwnModel(usualChannel));
  const uses = Object.entries(FAMILIES).flatMap(([family, use]) => (use && names.includes(family) ? [use] : []));
  if (isDecided || uses.length < 2) return `The model the agent runs on. Only when the person names one. ${usual}`.trim();
  const decided = channels.filter(hasOwnModel).map(({ name }) => name);
  const except = decided.length > 0 ? `Leave it out for ${decided.join(", ")}: a model is set there. ` : "";
  return `The model the agent runs on: the one the person names. Otherwise choose by the task: ${uses.join(", ")}. ${except}${usual}`.trim();
}

/** What there is besides the threads. */
export interface MoreTools {
  /** The channels in which the person can have a message written. */
  writable: string[];
  /** May the person bring in tools of plugins, and which are there by now? */
  plugins?: VoiceTool[];
}

export function toolsFor(channels: Channel[], usual: Channel | undefined, { writable, plugins }: MoreTools): VoiceTool[] {
  const tool = (name: string, description: string, properties: object = {}, required: string[] = []): VoiceTool =>
    ({ type: "function", name, description, parameters: { type: "object", properties, required } });
  const thread = { type: "integer", description: "The thread's number, from list_threads or start_thread" };
  const models = modelNames();
  return [
    tool("list_threads", "The threads of this server, the last used first, and whether each is busy, idle or waiting for an answer.", {
      search: { type: "string", description: "Only threads in which these words were said" },
    }),
    tool("server_overview", "All channels of this server: the project of each, how many threads are open in it, and the last used ones."),
    tool("read_thread", "The last messages of a thread.", { thread }, ["thread"]),
    tool("start_thread", "Start a new thread, in which an agent works on a task. You are told when it is done.", {
      task: { type: "string", description: "The whole task, in the person's language. The agent did not hear the call, so put in everything it needs to know" },
      channel: { type: "string", enum: channels.map(({ name }) => name), description: `Only when a channel was named or clearly fits. Otherwise it is ${usual?.name ?? "the usual one"}` },
      ...(models.length > 0 ? { model: { type: "string", enum: models, description: modelRule(usual, channels, models) } } : {}),
    }, ["task"]),
    tool("send_to_thread", "Say something to the agent of a thread: more work, a correction, or the answer to its question.", {
      thread, message: { type: "string" },
    }, ["thread", "message"]),
    tool("stop_thread", "Stop what the agent of a thread is doing. It keeps what it knows.", { thread }, ["thread"]),
    tool("search_memory", "What the bot remembers from before: about the person, other people, projects and decisions. Look here before you say that you do not know something about them.", {
      query: { type: "string", description: "A few words that would be in it, in the person's language. If that finds nothing, try English" },
    }, ["query"]),
    ...(writable.length > 0
      ? [
          tool("write_message", "Write to a person in a channel of this server, in the name of whom you talk to. It is not sent yet.", {
            channel: { type: "string", enum: writable },
            to: { type: "string", description: "The person's name on this server, as it was said" },
            message: { type: "string", description: "What to tell them, as it will stand there" },
          }, ["channel", "to", "message"]),
          tool("send_message", "Send the message from write_message, after you have read it aloud and the person has said yes."),
        ]
      : []),
    ...(plugins
      ? [
          tool("change_tools", "Tools of plugins in this call, such as a calendar: see which there are, add some or take them out. Only when the person asks for it, or wants something that no other tool can do.", {
            action: { type: "string", enum: ["list", "add", "remove"] },
            plugin: { type: "string", description: "Its name, from the list" },
          }, ["action"]),
          ...plugins,
        ]
      : []),
  ];
}
