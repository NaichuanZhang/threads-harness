// ---------------------------------------------------------------------------
// What an agent is told when a session starts
//
// The same text for every provider, on top of the instructions the provider has
// itself. Read once per session: a changed soul, channel prompt or skill list
// applies from the next one.
// ---------------------------------------------------------------------------

import path from "node:path";
import { describeServerModel, modelServerNote, type ModelServer } from "../shared/local-model.js";
import { DATA_DIR, PROJECT_ROOT } from "../shared/paths.js";
import { MEMORY_RECALL_INSTRUCTIONS } from "../shared/prompt-fragments.js";
import { getSkillService } from "../skills/service.js";
import { getSoul } from "../soul/soul.js";
import { buildForkPrompt } from "./fork.js";
import { SDK_SESSIONS_DIR } from "./session-dirs.js";

export interface SessionPromptContext {
  /** Who runs the session, for the model to know: "Claude". */
  agent: string;
  channelId: string;
  /** The session's own folder. */
  dir: string;
  /** From `/config set-prompt`. */
  channelPrompt?: string;
  /** The thread's settings row. */
  settings?: Record<string, unknown>;
  /** The model server it runs on, when that is not the cloud. */
  local?: ModelServer;
}

/** SOUL.md and the memory-recall rules: the bot's identity and habits. */
function identity(): string {
  const soul = getSoul();
  return `\n\n${[...(soul ? [`## Soul\n\n${soul}`] : []), MEMORY_RECALL_INSTRUCTIONS].join("\n\n")}`;
}

function channelInstructions(prompt: string | undefined): string {
  return prompt?.trim() ? `\n\n## Channel Instructions\n\n${prompt.trim()}` : "";
}

/**
 * The skill library: metadata only, the full text is loaded on demand. Agents
 * see our tools under their MCP names, so the prompt points at those.
 */
function skills(): string {
  const section = getSkillService()?.buildSkillsPromptSection();
  if (!section) return "";
  return [
    "",
    "",
    section,
    "",
    "Here these skill tools are named `mcp__discordclaw__read_skill`",
    "and `mcp__discordclaw__list_skill_files`. Skill instructions may refer to",
    "the host bot's tool names (e.g. `bash`, `write_file`, `send_message`) —",
    "use the closest equivalent available to you: the native Bash/Read/Write",
    "tools for local work, and the mcp__discordclaw__ tools for Discord.",
  ].join("\n");
}

function full(context: SessionPromptContext): string {
  return [
    `You are a Discord agent (Threads Harness), running as a ${context.agent} session`,
    `wired directly to Discord channel ${context.channelId}. Your normal text output`,
    "is relayed to that channel, so answer conversationally and concisely, with",
    "Discord markdown. Keep replies short unless asked for depth.",
    "",
    `Your working directory is this session's own folder:`,
    `  ${context.dir}`,
    "Everything you produce belongs in there — notes, reports, generated files,",
    "checkouts, scratch files. Relative paths already land in it, so",
    "`findings.md` is correct as written; you only need a full path to reach",
    "outside. Uploads arrive in `inbox/<message-id>/` inside the same folder.",
    "Its CLAUDE.md is the durable record of this conversation: keep Status",
    "current and log decisions as you go.",
    "",
    `Above you sit the shared workspace root (${path.join(DATA_DIR, "sdk", "workspace")}, with every`,
    `other session's folder under ${SDK_SESSIONS_DIR}) and the bot's own source`,
    `checkout (${PROJECT_ROOT}; read its CLAUDE.md before you work on it). Tool`,
    "calls are not gated, so treat anything outside your own folder with care,",
    "and don't write into another session's.",
    "",
    "That checkout is the bot that is running right now: never edit it in place.",
    "To change the bot, make a git worktree or a clone inside your own folder, work",
    "on a branch there, and open a pull request for the user to review.",
    "Use the mcp__discordclaw__ tools for Discord actions (send_message,",
    "send_file, ask_user) and memory.",
    "",
    "New user messages can arrive while you are still working. Treat them as",
    "additional instructions from the same person and adapt mid-task.",
  ].join("\n");
}

/** For a small context window, where the full text and the skills do not fit. */
function lean(context: SessionPromptContext, server: ModelServer): string {
  return [
    `You are a Discord agent (Threads Harness), a helpful assistant running on ${describeServerModel(server)} and`,
    `wired to Discord channel ${context.channelId}. Your text output is relayed to the`,
    "channel: answer conversationally and concisely, using Discord markdown.",
    "",
    "You have shell and file tools (Bash, Read, Write, Edit, Grep, Glob) plus",
    "mcp__discordclaw__send_message, mcp__discordclaw__send_file and",
    "mcp__discordclaw__memory_search. Use a tool only when it is needed.",
    `Your working directory is ${context.dir}; write files there.`,
    "Do not edit the bot's source code.",
  ].join("\n");
}

export function buildSessionPrompt(context: SessionPromptContext): string {
  const about = identity() + channelInstructions(context.channelPrompt) + buildForkPrompt(context.settings);
  const { local } = context;
  if (local?.lean) return lean(context, local) + about;
  return full(context) + about + skills() + (local ? modelServerNote(local) : "");
}
