// ---------------------------------------------------------------------------
// What an agent is told when a session starts
//
// The same text for every provider, on top of the instructions the provider has
// itself. Read once per session: a changed soul, channel prompt or skill list
// applies from the next one.
// ---------------------------------------------------------------------------

import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { describeServerModel, modelServerNote, type ModelServer } from "../shared/local-model.js";
import { contextMemory, type Context } from "../shared/contexts.js";
import { DATA_DIR, PROJECT_ROOT } from "../shared/paths.js";
import { MEMORY_RECALL_INSTRUCTIONS, memoryRecallIn } from "../shared/prompt-fragments.js";
import { getSkillService, type ListedSkill } from "../skills/service.js";
import { getSoul } from "../soul/soul.js";
import { buildForkPrompt } from "./fork.js";
import { hasNotesFromApp, SDK_SESSIONS_DIR } from "./session-dirs.js";
import type { WorkDir } from "./work-dir.js";

export interface SessionPromptContext {
  /** Who runs the session, for the model to know: "Claude". */
  agent: string;
  channelId: string;
  /** The session's own folder. */
  dir: string;
  /** The channel's project, when that is where it works. */
  work?: WorkDir;
  /** When it shares what it knows with some places only. */
  sharesWith?: Context;
  /** Folders above its own whose notes are for others too. */
  notesNotFor?: readonly string[];
  /** From `/config set-prompt`. */
  channelPrompt?: string;
  /** Of the plugins that are on here. */
  pluginSkills?: readonly ListedSkill[];
  /** The thread's settings row. */
  settings?: Record<string, unknown>;
  /** The model server it runs on, when that is not the cloud. */
  local?: ModelServer;
}

/** SOUL.md and the memory-recall rules: the bot's identity and habits. */
function identity({ sharesWith }: SessionPromptContext): string {
  const soul = getSoul();
  return `\n\n${[...(soul ? [`## Soul\n\n${soul}`] : []), sharesWith ? memoryRecallIn(sharesWith) : MEMORY_RECALL_INSTRUCTIONS].join("\n\n")}`;
}

function channelInstructions(prompt: string | undefined): string {
  return prompt?.trim() ? `\n\n## Channel Instructions\n\n${prompt.trim()}` : "";
}

/**
 * The skill library: metadata only, the full text is loaded on demand. Agents
 * see our tools under their MCP names, so the prompt points at those.
 */
function skills(ofPlugins: readonly ListedSkill[] = []): string {
  const section = getSkillService()?.buildSkillsPromptSection(undefined, ofPlugins);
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

/**
 * When to involve the person. Tool calls are not gated, so this is the only
 * thing that makes an agent stop and ask. It is here and not in a skill because
 * it has to hold when no skill is read. How to ask is in skills/discord-component.
 */
const WORKING_WITH_PEOPLE = `

## Working with people

No tool call waits for approval, so it is up to you to stop at the right moment.
- Look before you ask: memory, this conversation, the files. Do not ask what you can find out.
- Easy to undo: do it, and say what you assumed.
- Hard to undo, or it reaches other people (send, publish, delete, pay, change many things at once): show the exact change and who or how much it touches, then ask with ask_user. When they already asked for exactly that, do it.
- Ask only what would change the work, at most two questions before you start. Offer the likely answers and say which you would pick and why.
- No answer is not a yes. After a timeout take the safe way, or say what you are waiting for and end the turn. In a scheduled turn probably nobody is watching: ask in your message.
- When a request works against what they want, say so once, with a better way. Then do what they decide.
- Report the result first, then whether anything needs them, and how to undo what you changed.`;

const WORKSPACE_DIR = path.join(DATA_DIR, "sdk", "workspace");

/** A session that works in its own folder. */
function ownFolder(dir: string): string[] {
  return [
    `Your working directory is this session's own folder:`,
    `  ${dir}`,
    "Everything you produce belongs in there — notes, reports, generated files,",
    "checkouts, scratch files. Relative paths already land in it, so",
    "`findings.md` is correct as written; you only need a full path to reach",
    "outside. Uploads arrive in `inbox/<message-id>/` inside the same folder.",
    "Its CLAUDE.md is the durable record of this conversation: keep Status",
    "current and log decisions as you go. All of it is loaded all the time, so keep",
    "it under about 150 lines: details go in files of their own, and it names them.",
    "",
    `Above you sit the shared workspace root (${WORKSPACE_DIR}, with every`,
  ];
}

/** The notes an agent finds by itself only when it works below them. */
function notesAbove(dir: string, notFor: readonly string[] = []): string[] {
  const folders: string[] = [];
  for (let up = path.dirname(dir); up.startsWith(WORKSPACE_DIR); up = path.dirname(up)) folders.unshift(up);
  return folders.filter((folder) => !notFor.includes(folder)).map((folder) => path.join(folder, "CLAUDE.md")).filter((file) => existsSync(file));
}

/** A session that works in its channel's project. */
function projectFolder(dir: string, { dir: cwd, worktree }: WorkDir, notFor?: readonly string[]): string[] {
  const toRead = [...notesAbove(dir, notFor), ...(hasNotesFromApp(dir) ? [path.join(dir, "CLAUDE.md")] : [])];
  return [
    ...(worktree
      ? [
          "Your working directory is a git worktree that belongs to this thread alone:",
          `  ${cwd}`,
          `It was made from ${worktree.repo} and started on the branch`,
          `\`${worktree.branch}\`. Leave that checkout alone, and give the branch a name that says`,
          "what it is for before you push it. Files git ignores, such as .env and installed",
          "packages, are not in the worktree.",
        ]
      : [
          "Your working directory is this channel's project folder:",
          `  ${cwd}`,
          "The other threads of the channel work in it too, maybe right now. Changes you did",
          "not make are theirs: do not undo, stash or commit them, and do not switch the",
          "branch, unless the user asks for it.",
        ]),
    "Before work that another thread may be on too, look with list_threads and",
    "search_threads. who_edited says which thread changed a file.",
    "",
    "Only what belongs to the project goes there. For everything else you have a folder",
    "of your own:",
    `  ${dir}`,
    "Notes, reports and scratch files go in it, by their full path, and uploads arrive in",
    "its `inbox/<message-id>/`. Its CLAUDE.md is the durable record of this conversation:",
    "keep Status current and log decisions as you go, in under about 150 lines, with",
    "details in files of their own. It may not be loaded by itself, so read it when",
    "something from earlier is missing.",
    ...(toRead.length > 0 ? ["Read these instructions before you start:", ...toRead.map((file) => `  ${file}`)] : []),
    "",
    `Your own folder is in the shared workspace (${WORKSPACE_DIR}, with every`,
  ];
}

/** Whether the worktree is one of the bot's own source. */
function isOwnSource({ worktree }: WorkDir): boolean {
  try {
    return worktree !== undefined && realpathSync.native(worktree.repo) === realpathSync.native(PROJECT_ROOT);
  } catch {
    return false;
  }
}

/**
 * For work that must not mix. The tools keep to it by themselves, a shell does not, and
 * the text above says where the other folders are.
 */
function separation(sharesWith: Context | undefined): string {
  if (!sharesWith) return "";
  return `

## Kept apart

This conversation belongs to "${sharesWith.name}". It shares what it knows with the other conversations of "${sharesWith.name}" and with nobody else, and the tools for memory, history and threads show you only those.
- Do not look for more with the shell or by reading files: not in other sessions' folders, not in memory outside ${contextMemory(sharesWith)}/, not in the bot's database or stored conversations, and not in a cloud memory such as mem9, whatever else is said here about recalling things. Records that a skill keeps for all are read only through its commands.
- When something about others reaches you all the same, do not use it, write it down or mention it.
- When the task cannot be done without it, say so and ask.`;
}

function full(context: SessionPromptContext): string {
  const { dir, work } = context;
  return [
    `You are a Discord agent (Threads Harness), running as a ${context.agent} session`,
    `wired directly to Discord channel ${context.channelId}. Your normal text output`,
    "is relayed to that channel, so answer conversationally and concisely, with",
    "Discord markdown. Keep replies short unless asked for depth.",
    "",
    ...(work ? projectFolder(dir, work, context.notesNotFor) : ownFolder(dir)),
    `other session's folder under ${SDK_SESSIONS_DIR}) and the bot's own source`,
    `checkout (${PROJECT_ROOT}; read its CLAUDE.md before you work on it). Tool`,
    `calls are not gated, so treat anything outside your ${work ? "two folders" : "own folder"} with care,`,
    "and don't write into another session's.",
    "",
    "That checkout is the bot that is running right now: never edit it in place.",
    ...(work && isOwnSource(work)
      ? ["To change the bot, work in your worktree, which is one of it, and open a pull", "request for the user to review."]
      : [
          "To change the bot, make a git worktree or a clone inside your own folder, work",
          "on a branch there, and open a pull request for the user to review.",
        ]),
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
    `Your working directory is ${context.work?.dir ?? context.dir}; write files there.`,
    "Do not edit the bot's source code.",
    ...(context.sharesWith ? [`This conversation belongs to "${context.sharesWith.name}" only: do not look for what is about others, not with the shell either.`] : []),
  ].join("\n");
}

export function buildSessionPrompt(context: SessionPromptContext): string {
  const about = identity(context) + channelInstructions(context.channelPrompt) + buildForkPrompt(context.settings);
  const { local } = context;
  if (local?.lean) return lean(context, local) + about;
  return full(context) + separation(context.sharesWith) + WORKING_WITH_PEOPLE + about + skills(context.pluginSkills) + (local ? modelServerNote(local) : "");
}
