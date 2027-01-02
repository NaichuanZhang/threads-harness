// ---------------------------------------------------------------------------
// SDK sessions — in-process MCP bridge
//
// Re-exports a curated subset of this bot's own tools to the Claude Agent SDK
// session via `createSdkMcpServer`, so they run in our process (no stdio
// subprocess, no extra auth).
//
// Deliberately NOT exposed: bash/read_file/write_file — the SDK session already
// has its own native Bash/Read/Write (ungated — sessions run with
// bypassPermissions).
// ---------------------------------------------------------------------------

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { keepWithin, type Within } from "./within.js";
import { formFieldSchema, MAX_FORM_FIELDS } from "../agent/forms.js";
import { handleDiscordTool } from "../agent/tools.js";
import { isMem9Enabled } from "../memory/mem9.js";
import { handleMemoryTool } from "../memory/tools.js";
import type { Context } from "../shared/contexts.js";
import type { Plugin } from "../plugins/manifest.js";
import { handleSkillTool } from "../skills/tools.js";
import { handleConversationHistoryTool, type ConversationPlace } from "../shared/conversation-history.js";
import { handleBrowserTool } from "../browser/tools.js";
import { browserFeatureEnabled } from "../browser/launch.js";
import { getDiscordClient } from "../agent/tools.js";
import { keepThread } from "./context.js";
import { handleThreadTool, type AskingSession } from "./find-threads.js";
import { discordBridgeTools } from "./bridge-discord.js";
import type { EditableHandle } from "./relay-queue.js";

export interface SdkBridgeOptions {
  /** Channel the session lives in — used as the default target. */
  channelId: string;
  /** The server that channel is in. Unset for a DM. */
  guildId?: string | null;
  /** The person on the other side, when the channel is a DM. */
  dmUserId?: string | null;
  /** The channel its thread is in. */
  parentId?: string | null;
  /** When it shares what it knows with some places only. It can change while the agent runs, so ask for it at each use. */
  readonly context?: Context;
  /** The model server its agent runs on. Unset for a provider's own. */
  server?: string;
  /** Is this thread's session in the middle of a turn? */
  isBusy?: (threadId: string) => boolean;
  /**
   * Who the session is talking to *right now*, as a getter rather than a value.
   * The MCP server is built once per session, so a captured string would freeze
   * the first speaker forever — `ask_user` would mention them no matter who
   * is talking.
   */
  getUserId?: () => string | undefined;
  /** The session's own folder (browser screenshots are saved under it). */
  sessionDir?: string;
  /** Opens an editable message on the session's relay queue (browser board). */
  openEditable?: (payload: unknown) => EditableHandle;
  /** Injects a message into this session (browser hand-back notes). */
  submitChat?: (text: string, userId: string, userName: string) => void;
  /** Do its programs have a new key at once, or only after the agent has started again? */
  takesKeys?: () => boolean;
  /** Do its programs have a variable of this name? */
  hasKey?: (name: string) => boolean;
  /** May the person talking start work in this channel, on whatever answers there? */
  mayRunIn?: (channelId: string) => boolean;
  /** Set in a side question (btw.ts), which shares its channel with the session there. */
  side?: SideSeat;
  /**
   * When set, only these bridged tools are exposed (local-model lean mode —
   * a small context window cannot hold every schema).
   */
  onlyTools?: readonly string[];
  /** That this agent began with, for `read_skill`. */
  plugins?: readonly Plugin[];
  /** For an agent with a profile: this place, its folder and its skills only. */
  within?: Within;
}

export interface SideSeat {
  /** Its questions and its browser go by this. Those of a session go by its channel. */
  key: string;
  /** It has posted this message. A reply to one of them is for it. */
  onPosted: (messageId: string) => void;
}

/** MCP server name; tools appear to the model as `mcp__discordclaw__<name>`. */
export const BRIDGE_MCP_SERVER_NAME = "discordclaw";

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

async function runDiscordTool(
  name: string,
  input: Record<string, unknown>,
  place?: ConversationPlace,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  try {
    const result = await handleDiscordTool(name, input, place);
    return textResult(result);
  } catch (err) {
    return textResult(
      JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

async function runMemoryTool(
  name: string,
  input: Record<string, unknown>,
  context?: Context,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  try {
    const result = await handleMemoryTool(name, input, context);
    return textResult(result);
  } catch (err) {
    return textResult(
      JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

function runSkillTool(
  name: string,
  input: Record<string, unknown>,
  { plugins }: Pick<SdkBridgeOptions, "plugins">,
): { content: Array<{ type: "text"; text: string }> } {
  try {
    return textResult(handleSkillTool(name, input, plugins));
  } catch (err) {
    return textResult(
      JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

function runHistoryTool(
  name: string,
  input: Record<string, unknown>,
  place: ConversationPlace,
): { content: Array<{ type: "text"; text: string }> } {
  return textResult(handleConversationHistoryTool(name, input, place));
}

const historyScope = z
  .enum(["current", "all"])
  .optional()
  .describe(
    "'current' (default): this server, or this DM. 'all': every server and DM. 'all' works only in the operator's own DM with the bot; use it only when they ask to search everything.",
  );

/** Finding the other threads of a channel, and who edited a file. */
function threadBridgeTools(session: AskingSession) {
  const run = async (name: Parameters<typeof handleThreadTool>[0], args: Record<string, unknown>) =>
    textResult(await handleThreadTool(name, args, session));
  const limits = {
    scope: z
      .enum(["channel", "server", "all"])
      .optional()
      .describe(
        "'channel' (default): the threads of this channel. 'server': of every channel of this server. 'all': of every server, only in the operator's own DM with the bot and only when they ask for it.",
      ),
    other_servers: z
      .boolean()
      .optional()
      .describe("Also threads that are or were on another model server than this one. Only when the user asks for them (default: false)"),
    limit: z.number().optional().describe("How many threads (max 50)"),
  };
  return [
    tool(
      "list_threads",
      "List the other threads of this channel, the last used first: title, link, whether its agent is busy, waiting for an answer or idle, and its git branch or folder when the channel has a project. Use it to see what else is being worked on. Read one with get_channel_history.",
      limits,
      async (args) => run("list_threads", args),
    ),
    tool(
      "search_threads",
      "Search what was said in the other threads of this channel. Returns threads with short excerpts, the best match first. Any of the words is enough. Use it to find earlier work, decisions or a thread the user mentions.",
      { query: z.string().describe("Words to look for"), ...limits },
      async (args) => run("search_threads", args),
    ),
    tool(
      "who_edited",
      "Which threads last edited a file, this one included. Ask before you change, undo or commit something in a project folder that you did not write. Sees the edit tools only, not shell commands, git or people.",
      { file: z.string().describe("Path of the file, full or from your working directory"), ...limits },
      async (args) => run("who_edited", args),
    ),
  ];
}

/** mem9 cloud memory, only when data/skills/mem9/auth.json configures it. */
/** One memory for everybody, so not for an agent in a context, also when it got into one since it started. */
function mem9BridgeTools(options: SdkBridgeOptions) {
  const run = async (name: string, input: Record<string, unknown>) =>
    options.context ? textResult(JSON.stringify({ error: "This conversation has a memory of its own now. Write what should last into files there." })) : runMemoryTool(name, input);
  return [
    tool(
      "mem9_store",
      "Store a durable fact in mem9 cloud memory.",
      {
        content: z.string().describe("The fact or information to remember"),
        metadata: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Optional metadata, e.g. { topic: 'project-x' }"),
      },
      async (args) =>
        run("mem9_store", {
          content: args.content,
          metadata: args.metadata,
        }),
    ),

    tool(
      "mem9_update",
      "Update an existing mem9 cloud memory by ID.",
      {
        memory_id: z.string().describe("ID of the memory to update"),
        content: z.string().describe("New content for the memory"),
      },
      async (args) =>
        run("mem9_update", {
          memory_id: args.memory_id,
          content: args.content,
        }),
    ),

    tool(
      "mem9_delete",
      "Delete a mem9 cloud memory by ID.",
      {
        memory_id: z.string().describe("ID of the memory to delete"),
      },
      async (args) => run("mem9_delete", { memory_id: args.memory_id }),
    ),
  ];
}

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/** Browser tools are keyed to the session's channel; errors come back as text. */
async function runBrowserTool(
  name: string,
  input: Record<string, unknown>,
  ctx: SdkBridgeOptions,
): Promise<{ content: ToolContent[] }> {
  try {
    const result = await handleBrowserTool(name, input, {
      ownerKey: ctx.side?.key ?? ctx.channelId,
      sessionDir: ctx.sessionDir,
      openEditable: ctx.openEditable,
      getUserId: ctx.getUserId,
      deliverChat: ctx.submitChat
        ? (text, userId) => ctx.submitChat!(text, userId, `browser hand-back from <@${userId}>`)
        : undefined,
      notify: (text) => handleDiscordTool("send_message", { channel_id: ctx.channelId, text }),
    });
    const content: ToolContent[] = [{ type: "text", text: result.text }];
    if (result.image) content.push({ type: "image", data: result.image, mimeType: "image/jpeg" });
    return { content };
  } catch (err) {
    return textResult(
      JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

/** Discord tools for a side question: a reply to what they post is for it. */
function notingPosts({ onPosted }: SideSeat): typeof runDiscordTool {
  return async (name, input, place) => {
    const result = await runDiscordTool(name, input, place);
    const messageId = postedMessage(result.content[0]?.text);
    if (messageId) onPosted(messageId);
    return result;
  };
}

function postedMessage(result: string | undefined): string | undefined {
  try {
    const { success, message_id } = JSON.parse(result ?? "") as { success?: unknown; message_id?: unknown };
    return success === true && typeof message_id === "string" ? message_id : undefined;
  } catch {
    return undefined; // words, for a tool that posts nothing
  }
}

/** For an agent in a context: a thread that it opens is in the same one. Not on another server, where others read along. */
function keepingThreads(options: SdkBridgeOptions, run: typeof runDiscordTool): typeof runDiscordTool {
  return async (name, input, place) => {
    const result = await run(name, input, place);
    const threadId = options.context && openedThread(result.content[0]?.text);
    if (threadId) {
      const thread = await getDiscordClient()?.channels.fetch(threadId).catch(() => null);
      if (thread?.isThread() && thread.guildId === options.guildId) keepThread(threadId, thread.parentId ?? undefined, options);
    }
    return result;
  };
}

function openedThread(result: string | undefined): string | undefined {
  try {
    const { success, thread_id } = JSON.parse(result ?? "") as { success?: unknown; thread_id?: unknown };
    return success === true && typeof thread_id === "string" ? thread_id : undefined;
  } catch {
    return undefined; // words, for a tool that opens nothing
  }
}

/** Agentic browser tools, only when enabled and a Chromium binary exists. */
function browserBridgeTools(options: SdkBridgeOptions) {
  if (!browserFeatureEnabled()) return [];
  return [
      tool(
        "browser_open",
        "Open a headless Chromium (1280x800, throwaway profile) for this conversation and load a URL. Posts a live board the user can watch and take over from. Reuses this conversation's browser if one is open.",
        { url: z.string().describe("URL to load (https:// assumed)") },
        async (args) => runBrowserTool("browser_open", { url: args.url }, options),
      ),

      tool(
        "browser_navigate",
        "Load a URL in this conversation's browser and wait for the page to finish loading.",
        { url: z.string().describe("URL to load") },
        async (args) => runBrowserTool("browser_navigate", { url: args.url }, options),
      ),

      tool(
        "browser_snapshot",
        "Text outline of the current page: title, URL, visible text and every interactive element with a numbered ref for browser_click / browser_type. Your primary way to see the page; take a fresh one after anything changes it.",
        {},
        async () => runBrowserTool("browser_snapshot", {}, options),
      ),

      tool(
        "browser_click",
        "Click an element by snapshot ref, or at viewport coordinates (CSS px of the 1280x800 viewport).",
        {
          ref: z.number().optional().describe("Element ref from browser_snapshot"),
          x: z.number().optional().describe("Viewport x (when no ref)"),
          y: z.number().optional().describe("Viewport y (when no ref)"),
        },
        async (args) => runBrowserTool("browser_click", { ref: args.ref, x: args.x, y: args.y }, options),
      ),

      tool(
        "browser_type",
        "Type text. With a ref, clicks that field and replaces its content first; without one, types into whatever has focus. submit=true presses Enter afterwards.",
        {
          text: z.string().describe("Text to type"),
          ref: z.number().optional().describe("Field ref from browser_snapshot"),
          submit: z.boolean().optional().describe("Press Enter after typing"),
          clear: z
            .boolean()
            .optional()
            .describe("Replace existing content when a ref is given (default true)"),
        },
        async (args) =>
          runBrowserTool(
            "browser_type",
            { text: args.text, ref: args.ref, submit: args.submit, clear: args.clear },
            options,
          ),
      ),

      tool(
        "browser_screenshot",
        "JPEG screenshot of the viewport, also saved into this session's folder (browser/). Use when the snapshot is not enough (layout, images, canvas).",
        {},
        async () => runBrowserTool("browser_screenshot", {}, options),
      ),

      tool(
        "browser_request_human",
        "Hand the browser to a human (login, CAPTCHA, payment, anything you must not do yourself) and wait until they hand it back from the live viewer or the board, optionally with a choice and a note. Blocks up to 10 minutes.",
        {
          reason: z.string().describe("What the human needs to do, in one line"),
          handback_options: z
            .array(z.string())
            .optional()
            .describe("Up to 4 short choices (max 40 chars each) the user can pick when handing back"),
        },
        async (args) =>
          runBrowserTool(
            "browser_request_human",
            { reason: args.reason, handback_options: args.handback_options },
            options,
          ),
      ),

      tool(
        "browser_close",
        "Close this conversation's browser and delete its profile.",
        {},
        async () => runBrowserTool("browser_close", {}, options),
      ),
  ];
}

/**
 * Build the in-process MCP server exposing our Discord + memory tools to a
 * session.
 */
export function createBridgeMcpServer(options: SdkBridgeOptions) {
  const { channelId, side } = options;
  const runTool = keepingThreads(options, side ? notingPosts(side) : runDiscordTool);
  /** What a question needs to know that the model does not say. */
  const asking = (askedIn: string) => ({ asked_from: side?.key ?? channelId, aside: askedIn === channelId ? side : undefined });

  return createSdkMcpServer({
    name: BRIDGE_MCP_SERVER_NAME,
    version: "1.0.0",
    instructions:
      "Tools from the host Discord bot. Use send_message to post to a channel, " +
      "ask_user to ask the human a question with buttons, ask_form for several " +
      "questions at once, uploads or longer answers, create_poll to let a group vote, send_card for a report with details that fold away, and the memory tools " +
      "to recall or store durable facts. read_skill/list_skill_files load the " +
      "host bot's skill library on demand. get_channel_history / " +
      "get_conversation_history / get_conversation_stats read Discord scrollback and " +
      "past sessions of this server or DM. list_threads / search_threads / who_edited find " +
      "the other threads of this channel. schedule_followup schedules a real future agent turn — " +
      "use it instead of telling the user 'I'll let you know when it's done', since a " +
      "background job cannot post to Discord once your turn ends. " +
      "The browser_* tools (when present) drive a headless Chromium: browser_snapshot " +
      "is the main observation, and browser_request_human hands control to the user " +
      "for logins, CAPTCHAs or anything you must not do yourself.",
    alwaysLoad: true,
    tools: forSession([
      tool(
        "send_message",
        "Send a message to a Discord channel. Defaults to the current channel.",
        {
          text: z.string().describe("Message text to send"),
          channel_id: z
            .string()
            .optional()
            .describe("Discord channel ID (defaults to the current channel)"),
          reply_to: z
            .string()
            .optional()
            .describe("ID of a message to reply to. In a server channel the answer goes into the thread on that message"),
          silent: z.boolean().optional().describe("Post it without a notification"),
        },
        async (args) => runTool("send_message", { ...args, channel_id: args.channel_id ?? channelId }),
      ),

      tool(
        "send_file",
        "Send a file from disk as a Discord attachment. Defaults to the current channel.",
        {
          file_path: z.string().describe("Absolute path to the file on disk"),
          channel_id: z
            .string()
            .optional()
            .describe("Discord channel ID (defaults to the current channel)"),
          message: z
            .string()
            .optional()
            .describe("Optional text to include with the attachment"),
          filename: z
            .string()
            .optional()
            .describe("Optional custom filename for the attachment"),
          voice: z
            .boolean()
            .optional()
            .describe("Send an audio file as a voice message, which plays in the chat. It has no text and no name of its own"),
        },
        async (args) => runTool("send_file", { ...args, channel_id: args.channel_id ?? channelId }),
      ),

      tool(
        "add_reaction",
        "React to a Discord message with an emoji.",
        {
          message_id: z.string().describe("Message ID to react to"),
          emoji: z.string().describe("Emoji (unicode or custom :name:id)"),
          channel_id: z
            .string()
            .optional()
            .describe("Discord channel ID (defaults to the current channel)"),
        },
        async (args) =>
          runTool("add_reaction", {
            message_id: args.message_id,
            emoji: args.emoji,
            channel_id: args.channel_id ?? channelId,
          }),
      ),

      tool(
        "ask_user",
        "Ask the human a question with a Discord embed and clickable buttons. Blocks until they answer or it times out. Use instead of guessing.",
        {
          question: z.string().describe("The question. Short and specific."),
          options: z
            .array(z.string())
            .optional()
            .describe(
              "Answer choices (1-5 render as buttons, more as a dropdown). The first one is highlighted and looks like the default: before something hard to undo, put the safe choice first, such as 'Keep them' before 'Delete 40 branches'.",
            ),
          multiple: z.boolean().optional().describe("Let them pick more than one option"),
          context: z
            .string()
            .optional()
            .describe("Extra context shown under the question"),
          wait_seconds: z
            .number()
            .optional()
            .describe("How long to wait for an answer (default 120, max 300)"),
          channel_id: z
            .string()
            .optional()
            .describe("Channel ID to ask in (defaults to the current channel)"),
          user_id: z
            .string()
            .optional()
            .describe("Only to ask somebody else than the current user. They have to be allowed to write to you here: nobody else can answer, a customer or guest neither"),
        },
        async (args) =>
          runTool("ask_user", {
            question: args.question,
            options: args.options,
            multiple: args.multiple,
            context: args.context,
            wait_seconds: args.wait_seconds,
            channel_id: args.channel_id ?? channelId,
            ...asking(args.channel_id ?? channelId),
            user_id: args.user_id ?? options.getUserId?.(),
            is_named: args.user_id !== undefined,
          }),
      ),

      tool(
        "ask_form",
        "Ask the human up to 5 things at once in a Discord pop-up form: text, choices, checkboxes, file uploads, people, roles, channels, colors. Posts a card with an Answer button and blocks until the form is sent in or it times out. For one question with a few choices use ask_user, and for a key or password request_key. Uploaded files are saved, and you get their paths.",
        {
          title: z.string().describe("What the form is about, max 45 characters"),
          text: z.string().optional().describe("Shown on the card: why you ask, what depends on it"),
          fields: z.array(formFieldSchema).min(1).max(MAX_FORM_FIELDS),
          wait_seconds: z.number().optional().describe("How long to wait (default and max 300)"),
          channel_id: z.string().optional().describe("Channel ID to ask in (defaults to the current channel)"),
        },
        async (args) =>
          runTool("ask_form", {
            ...args,
            channel_id: args.channel_id ?? channelId,
            ...asking(args.channel_id ?? channelId),
            user_id: options.getUserId?.(),
            session_dir: options.sessionDir,
          }),
      ),

      tool(
        "request_key",
        "Ask the operator for an API key, token or password that a command of yours needs and that is not in your environment. They type it into a Discord pop-up, so it is never in this conversation. Never ask for one in a message, with ask_user or with ask_form, and never print one. Once it is given, your commands have it as $NAME, here and in later conversations. For a program with a login of its own, such as gh, use that login instead.",
        {
          name: z.string().describe("The name of the variable that the command reads, such as OPENAI_API_KEY"),
          why: z.string().describe("What it is for and where to get it, in a sentence or two for the operator"),
          replace: z.boolean().optional().describe("There is one already, and the service refuses it"),
        },
        async (args) => runTool("request_key", {
            ...args,
            channel_id: channelId,
            dm_user_id: options.dmUserId,
            is_aside: side !== undefined,
            has_key: options.hasKey?.(args.name.trim()) ?? false,
            takes_keys: options.takesKeys?.() ?? false,
          }),
      ),

      ...discordBridgeTools(options, runTool),

      tool(
        "schedule_followup",
        "Schedule a one-shot agent turn to run later in a Discord channel — the only reliable way to report back after a background job finishes. A background Bash/Monitor process cannot post to Discord once your turn ends; this schedules a real future turn instead of a hope. Defaults to the current channel.",
        {
          delay_seconds: z
            .number()
            .describe("Seconds from now to run (clamped to 30-86400, i.e. 30s-24h)"),
          instructions: z
            .string()
            .describe(
              "What the scheduled turn should do — check specific state and report it, not just 'follow up'.",
            ),
          channel_id: z
            .string()
            .optional()
            .describe("Channel or thread ID to run in (defaults to the current channel)"),
        },
        async (args) => {
          // The session there would refuse it too, but only when it runs.
          if (options.mayRunIn?.(args.channel_id ?? channelId) === false) {
            return textResult("Not scheduled: only the operator can use the agent that answers in that channel.");
          }
          return runTool("schedule_followup", {
            delay_seconds: args.delay_seconds,
            instructions: args.instructions,
            channel_id: args.channel_id ?? channelId,
            user_id: options.getUserId?.(),
          });
        },
      ),

      tool(
        "memory_search",
        "Search the bot's local memory files for prior context (decisions, preferences, people, facts).",
        {
          query: z.string().describe("Search query"),
          max_results: z
            .number()
            .optional()
            .describe("Maximum results to return (default 5)"),
        },
        async (args) =>
          runMemoryTool("memory_search", {
            query: args.query,
            max_results: args.max_results,
          }, options.context),
      ),

      tool(
        "memory_get",
        "Read specific lines from a memory file (use after memory_search for full context).",
        {
          path: z.string().describe("Path to the memory file, relative to data/"),
          from: z.number().optional().describe("Starting line number (1-based)"),
          lines: z.number().optional().describe("Number of lines to read"),
        },
        async (args) =>
          runMemoryTool("memory_get", {
            path: args.path,
            from: args.from,
            lines: args.lines,
          }, options.context),
      ),

      tool(
        "read_skill",
        "Read the full content of an installed skill's SKILL.md or any companion file within the skill directory. Use this when a task matches a skill's description from the available skills list.",
        {
          skill_name: z
            .string()
            .describe("Name of the skill (from <available_skills>)"),
          file: z
            .string()
            .optional()
            .describe(
              "Relative path within the skill directory (default: SKILL.md)",
            ),
        },
        async (args) =>
          runSkillTool("read_skill", {
            skill_name: args.skill_name,
            file: args.file,
          }, options),
      ),

      tool(
        "list_skill_files",
        "List all files in an installed skill's directory to discover companion scripts, references, and resources.",
        {
          skill_name: z.string().describe("Name of the skill"),
        },
        async (args) =>
          runSkillTool("list_skill_files", { skill_name: args.skill_name }, options),
      ),

      ...(isMem9Enabled() && !options.context ? mem9BridgeTools(options) : []),

      // ---------------------------------------------------------------------
      // Read-only context tools — so a session can look past its own SDK transcript (older scrollback, other
      // channels, cross-session history) instead of guessing.
      // ---------------------------------------------------------------------

      tool(
        "get_channel_history",
        "Read recent Discord messages from a channel. Use for scrollback that is not already in this session's context: messages older than what you have seen, or a different channel or thread of this server. Defaults to the current channel. Another thread comes in short: what people wrote and how each turn of the agent ended. `current_user_id` in the result is the person you are talking to now.",
        {
          channel_id: z
            .string()
            .optional()
            .describe("Discord channel ID (defaults to the current channel)"),
          limit: z
            .number()
            .optional()
            .describe("Number of messages (default 20, max 100)"),
          full: z
            .boolean()
            .optional()
            .describe("Another thread with its progress messages too (default: false)"),
          scope: historyScope.describe(
            "'current' (default): channels of this server, or this DM. 'all': any channel the bot can see. 'all' works only in the operator's own DM with the bot; use it only when they ask for a channel somewhere else.",
          ),
        },
        async (args) =>
          runTool("get_channel_history", {
            channel_id: args.channel_id ?? channelId,
            limit: args.limit,
            full: args.full,
            scope: args.scope,
            user_id: options.getUserId?.(),
          }, options),
      ),

      tool(
        "create_thread",
        "Create a new thread in a Discord channel, or a post in a forum channel. Returns the thread's channel ID, which you can pass to send_message to post inside it.",
        {
          name: z.string().describe("Thread name (max 100 characters)"),
          channel_id: z
            .string()
            .optional()
            .describe("Parent channel ID (defaults to the current channel)"),
          message: z
            .string()
            .optional()
            .describe("Initial message to send in the thread. A forum post needs one"),
          tags: z.array(z.string()).optional().describe("Names of the forum's tags for this post (up to 5)"),
        },
        async (args) => runTool("create_thread", { ...args, channel_id: args.channel_id ?? channelId }),
      ),

      tool(
        "get_conversation_history",
        "Get recent conversation messages from the bot's database, across the sessions of this server or this DM (including archived ones). Leaves out what was cleared with /clear. Returns messages newest-first.",
        {
          hours: z
            .number()
            .optional()
            .describe("How many hours back to look (default 24)"),
          limit: z
            .number()
            .optional()
            .describe("Max messages to return (default 100, max 500)"),
          role: z
            .string()
            .optional()
            .describe("Filter by role: 'user' or 'assistant' (default both)"),
          scope: historyScope,
        },
        async (args) =>
          runHistoryTool("get_conversation_history", {
            hours: args.hours,
            limit: args.limit,
            role: args.role,
            scope: args.scope,
          }, options),
      ),

      tool(
        "get_conversation_stats",
        "Get statistics about recent conversations in this server or this DM: total sessions, messages, unique users.",
        {
          hours: z
            .number()
            .optional()
            .describe("How many hours back to look (default 24)"),
          scope: historyScope,
        },
        async (args) =>
          runHistoryTool("get_conversation_stats", { hours: args.hours, scope: args.scope }, options),
      ),

      ...threadBridgeTools(options),

      ...browserBridgeTools(options),
    ], options),
  });
}

function forSession<T extends { name: string; handler: (...args: any[]) => Promise<any> }>(tools: T[], { onlyTools, within, channelId }: SdkBridgeOptions): T[] {
  const those = filterBridgeTools(tools, onlyTools);
  return within ? keepWithin(those, channelId, within) : those;
}

function filterBridgeTools<T extends { name: string }>(
  tools: T[],
  only: readonly string[] | undefined,
): T[] {
  if (!only) return tools;
  const keep = new Set(only);
  return tools.filter((t) => keep.has(t.name));
}
