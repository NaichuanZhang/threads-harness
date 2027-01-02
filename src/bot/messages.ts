import { isUserAllowed, answersEveryMessage, answersIn, isDirectMention, refusalNote } from "../shared/access.js";
import { getAppConfig, profileAt } from "../shared/config.js";
import { isQuiet } from "../shared/profiles.js";
import { asSaidWithProfile, quoted } from "../sdk/speaker.js";
import {
  type Client,
  type Message as DiscordMessage,
  type TextChannel,
  type ThreadChannel,
  MessageFlags,
  ChannelType,
} from "discord.js";
import { basename, extname } from "path";
import { getChannelConfig, setChannelConfig } from "../db/index.js";
import { addWaiting, addWaitingCommand, forgetWaiting } from "../db/waiting.js";
import {
  findLiveQuestionForMessage,
  giveWayToMessage,
  isKeyAskedFor,
  resolveQuestion,
} from "../agent/questions.js";
import {
  saveSdkAttachments,
  formatAttachmentBlock,
} from "../sdk/attachments.js";
import { isRestarting } from "../restart.js";
import { sideKey } from "../sdk/btw.js";
import { transcribeAudio, getLastTranscriptionFailureSummary } from "../audio/transcribe.js";
import { transcriptionProblem } from "../audio/whispercpp-transcribe.js";
import { looksLikeKey } from "../keys/box.js";
import { createLogger } from "../logging/logger.js";
import {
  applySdkModel,
  hasSdkModel,
  sdkSessionInboxDir,
  submitToSdkSession,
  type SdkChannelTarget,
  plannedAgent,
  refusedProvider,
} from "../sdk/index.js";
import { setTuning, type Effort } from "../sdk/tuning.js";
import { modelLabel } from "../shared/model-label.js";
import { describeDecision, planSessionModel } from "../shared/model-router.js";
import {
  type ThreadModelChoice,
  applyThreadModelChoice,
  notSetUpNote,
  parseModelPrefix,
  parseServerPrefix,
  resolveThreadModelChoice,
} from "../shared/thread-model.js";
import { markThreadForTitle } from "../shared/thread-title.js";
import { knownModelIds, warmModelCache } from "../shared/models.js";
import { askAboutUnlisted } from "../shared/server-list-refresh.js";
import type Anthropic from "@anthropic-ai/sdk";
import {
  forwardChannelLabel,
  forwardedAttachments,
  forwardedTitleText,
  formatForwardedBlock,
  snapshotsFromMessage,
} from "./forwarded.js";
import { askAside, readMessage, stillHere, type ReadMessage } from "./btw.js";
import { forkFromMessage } from "./fork.js";
import { logUserMessage } from "./log-message.js";
import { parseSuffix } from "./suffix.js";

const log = createLogger("bot");

// ---------------------------------------------------------------------------
// Bot client reference (needed for mention checks)
// ---------------------------------------------------------------------------

let botClient: Client | null = null;

export function setMessageClient(client: Client): void {
  botClient = client;
}

// ---------------------------------------------------------------------------
// Track threads created by the bot so we can respond without mentions
// ---------------------------------------------------------------------------

/**
 * Set of thread IDs that the bot created. Messages in these threads
 * don't require an @mention — the bot responds to everything.
 * Persisted in-memory; threads that get archived/deleted naturally
 * expire from Discord's side.
 */
const botCreatedThreads = new Set<string>();

/**
 * Register a thread ID as bot-created, so the bot responds to all
 * messages in it without requiring @mentions.
 */
export function registerBotThread(threadId: string): void {
  botCreatedThreads.add(threadId);
}




// ---------------------------------------------------------------------------
// Voice message detection & transcription
// ---------------------------------------------------------------------------

/** Audio file extensions that we can transcribe. */
const AUDIO_EXTENSIONS = /\.(ogg|mp3|wav|m4a|webm|mp4|mpeg|mpga|oga|flac)$/i;

/**
 * Check if a Discord message is a voice message.
 * Discord voice messages have the IsVoiceMessage flag (8192) and
 * include an audio attachment (typically .ogg).
 */
function isVoiceMessage(message: DiscordMessage): boolean {
  return message.flags.has(MessageFlags.IsVoiceMessage);
}

/**
 * Check if a message has audio attachments (even without the voice flag).
 */
function hasAudioAttachments(message: DiscordMessage): boolean {
  return message.attachments.some((att) =>
    AUDIO_EXTENSIONS.test(att.name || ""),
  );
}

/**
 * Attempt to transcribe audio attachments from a message.
 * Fully local (whisper.cpp, see ../audio/transcribe.ts).
 * Returns transcribed text or null if transcription isn't possible.
 */
export async function transcribeVoiceMessage(message: DiscordMessage): Promise<string | null> {
  // Get audio attachments
  const audioAttachments = message.attachments.filter((att) =>
    AUDIO_EXTENSIONS.test(att.name || ""),
  );

  if (audioAttachments.size === 0) return null;

  const transcriptions: string[] = [];

  for (const [, attachment] of audioAttachments) {
    try {
      const text = await transcribeAudio(attachment.url, attachment.name);
      if (text) {
        transcriptions.push(text);
      }
    } catch (err) {
      console.error(
        `[bot] Failed to transcribe attachment ${attachment.name}:`,
        err,
      );
    }
  }

  return transcriptions.length > 0 ? transcriptions.join("\n") : null;
}

// ---------------------------------------------------------------------------
// Image attachment handling — convert Discord images to Claude content blocks
// ---------------------------------------------------------------------------

/** Image MIME types that Claude supports. */
const SUPPORTED_IMAGE_TYPES: Record<string, Anthropic.Messages.Base64ImageSource["media_type"]> = {
  "image/jpeg": "image/jpeg",
  "image/png": "image/png",
  "image/gif": "image/gif",
  "image/webp": "image/webp",
};


/**
 * Check if a Discord message has image attachments.
 */
function hasImageAttachments(message: DiscordMessage): boolean {
  return message.attachments.some((att) => {
    const ct = att.contentType?.toLowerCase() || "";
    return ct in SUPPORTED_IMAGE_TYPES;
  });
}


// ---------------------------------------------------------------------------
// Text file & document attachment handling
// ---------------------------------------------------------------------------

/**
 * Text-based file extensions we recognize (by extension).
 * These are fetched and their contents injected as document blocks.
 */
const TEXT_FILE_EXTENSIONS = new Set([
  // Plain text & docs
  ".txt", ".md", ".markdown", ".rst", ".org",
  // Config / data
  ".json", ".jsonl", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf",
  ".env", ".env.example", ".properties",
  ".csv", ".tsv",
  ".xml", ".svg",
  // Programming languages
  ".js", ".mjs", ".cjs", ".jsx",
  ".ts", ".mts", ".cts", ".tsx",
  ".py", ".pyw",
  ".rb", ".rake",
  ".go",
  ".rs",
  ".java", ".kt", ".kts", ".scala",
  ".c", ".h", ".cpp", ".hpp", ".cc", ".cxx",
  ".cs",
  ".swift",
  ".php",
  ".r",
  ".lua",
  ".pl", ".pm",
  ".sh", ".bash", ".zsh", ".fish",
  ".bat", ".cmd", ".ps1",
  ".zig", ".nim", ".ex", ".exs", ".erl", ".hrl",
  ".hs", ".lhs",
  ".clj", ".cljs", ".cljc",
  ".ml", ".mli", ".elm",
  ".dart", ".v", ".sol",
  // Web
  ".html", ".htm", ".css", ".scss", ".sass", ".less",
  ".vue", ".svelte", ".astro",
  // Build / CI
  ".dockerfile", ".dockerignore",
  ".gitignore", ".gitattributes",
  ".editorconfig",
  ".eslintrc", ".prettierrc",
  // SQL
  ".sql",
  // Misc
  ".log", ".diff", ".patch",
  ".graphql", ".gql",
  ".proto",
  ".tf", ".hcl",
  ".makefile",
]);

/**
 * MIME type prefixes that indicate a text-based file
 * (used as fallback when extension is unknown).
 */
const TEXT_MIME_PREFIXES = [
  "text/",
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/x-yaml",
  "application/toml",
  "application/sql",
  "application/graphql",
  "application/x-sh",
];

/** Max text file size to fetch (1 MB — text files can be large but we need to be reasonable). */
const MAX_TEXT_FILE_BYTES = 1 * 1024 * 1024;


/**
 * Check if an attachment is a text-based file we can read.
 */
function isTextFileAttachment(att: { name: string | null; contentType: string | null; size: number }): boolean {
  const name = att.name || "";
  const ct = att.contentType?.toLowerCase() || "";

  // Check by extension
  const ext = extname(name).toLowerCase();

  // Special case: files with no extension but a known name
  const baseName = basename(name).toLowerCase();
  const knownNames = new Set(["makefile", "dockerfile", "rakefile", "gemfile", "procfile", "jenkinsfile", "vagrantfile"]);

  if (ext && TEXT_FILE_EXTENSIONS.has(ext)) return true;
  if (knownNames.has(baseName)) return true;

  // Fallback: check MIME type
  if (ct && TEXT_MIME_PREFIXES.some((prefix) => ct.startsWith(prefix))) return true;

  return false;
}

/**
 * Check if an attachment is a PDF file.
 */
function isPdfAttachment(att: { name: string | null; contentType: string | null }): boolean {
  const name = att.name || "";
  const ct = att.contentType?.toLowerCase() || "";
  return ct === "application/pdf" || extname(name).toLowerCase() === ".pdf";
}

/**
 * Check if a Discord message has text file attachments (not images, not audio).
 */
function hasTextFileAttachments(message: DiscordMessage): boolean {
  return message.attachments.some((att) => isTextFileAttachment(att));
}

/**
 * Check if a Discord message has PDF attachments.
 */
function hasPdfAttachments(message: DiscordMessage): boolean {
  return message.attachments.some((att) => isPdfAttachment(att));
}



// ---------------------------------------------------------------------------
// Thread creation helper
// ---------------------------------------------------------------------------

/** Maximum length for a Discord thread name */
const MAX_THREAD_NAME_LENGTH = 100;

/**
 * Generate a short thread name from the user's message.
 * Uses the first line/sentence, truncated to Discord's limit.
 */
export function generateThreadName(userMessage: string, userName: string): string {
  // Take first line or first 80 chars
  let name = userMessage.split("\n")[0].trim();

  // If the message is very short or empty after stripping, use a generic name
  if (!name || name.length < 3) {
    name = `Chat with ${userName}`;
  }

  // Truncate to Discord's limit (leave room for ellipsis)
  if (name.length > MAX_THREAD_NAME_LENGTH - 1) {
    name = name.slice(0, MAX_THREAD_NAME_LENGTH - 1) + "…";
  }

  return name;
}

/**
 * Create a thread on the user's message and return it.
 * Returns null if thread creation fails.
 */
export async function createThreadForReply(
  message: DiscordMessage,
  cleanContent: string,
): Promise<ThreadChannel | null> {
  try {
    const threadName = generateThreadName(
      cleanContent,
      message.author.displayName ?? message.author.username,
    );

    // It has one already when a restart came before the answer.
    const existing = message.hasThread ? await message.client.channels.fetch(message.id) : null;
    const thread = existing?.isThread()
      ? existing
      : await message.startThread({
          name: threadName,
          autoArchiveDuration: 10080, // 7 days
        });

    // Track this as a bot-created thread
    botCreatedThreads.add(thread.id);

    console.log(
      `[bot] Created thread "${threadName}" (${thread.id}) for message ${message.id}`,
    );

    return thread;
  } catch (err) {
    console.error("[bot] Failed to create thread:", err);
    return null;
  }
}

/** Keep the model chosen with a `[model]` prefix, and the effort. False when that failed. */
function saveThreadChoice(thread: ThreadChannel, choice: ThreadModelChoice, effort?: Effort): boolean {
  try {
    setChannelConfig(thread.id, {
      guildId: thread.guildId ?? undefined,
      settings: applyThreadModelChoice(getChannelConfig(thread.id)?.settings, choice),
    });
    if (effort) setTuning("effort", effort, { channelId: thread.id, guildId: thread.guildId });
    console.log(`[bot] Thread ${thread.id} started with model choice ${JSON.stringify(choice)}`);
    return true;
  } catch (err) {
    console.error("[bot] Failed to save thread model choice:", err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Channel type helpers
// ---------------------------------------------------------------------------

/**
 * Check if a message is in a guild text channel (not a thread, not a DM).
 * These are the messages that should spawn a new thread.
 */
export function opensThread(message: DiscordMessage): boolean {
  const channelType = message.channel.type;
  return (
    channelType === ChannelType.GuildText ||
    channelType === ChannelType.GuildAnnouncement
  );
}

/**
 * Check if a message is inside a thread.
 */
function isThreadChannel(message: DiscordMessage): boolean {
  const channelType = message.channel.type;
  return (
    channelType === ChannelType.PublicThread ||
    channelType === ChannelType.PrivateThread ||
    channelType === ChannelType.AnnouncementThread
  );
}

/**
 * Check if a thread was created by the bot (and thus doesn't need @mentions).
 */
function isBotCreatedThread(message: DiscordMessage): boolean {
  if (!isThreadChannel(message)) return false;

  // Check our in-memory set first
  if (botCreatedThreads.has(message.channel.id)) return true;

  // Fallback: check if the thread owner is the bot
  const thread = message.channel as ThreadChannel;
  if (thread.ownerId && botClient?.user?.id && thread.ownerId === botClient.user.id) {
    // Cache it for future lookups
    botCreatedThreads.add(thread.id);
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Main message handler
// ---------------------------------------------------------------------------

/**
 * Answer a message, if it is for the bot. `tries` counts the restarts that have
 * brought it back (recovery.ts).
 */
export async function handleMessage(message: DiscordMessage, tries = 0): Promise<void> {
  // The next start answers it. Doing it now as well would answer it twice.
  if (isRestarting()) return;
  if (!isForBot(message)) return;

  addWaiting({ messageId: message.id, channelId: message.channelId, tries });
  let passedOn = false;
  try {
    passedOn = await passOn(message);
  } finally {
    if (!passedOn && !isRestarting()) forgetWaiting([message.id]);
  }
}

/** Is this a message to answer? Who may write to the bot at all is checked before, in client.ts. */
export function isForBot(message: DiscordMessage): boolean {
  // 1. Filter: skip bot messages and Discord's own notices (rename, pin, …)
  if (message.author.bot || message.system) return false;

  const isDM = message.channel.isDMBased();
  const inBotThread = isBotCreatedThread(message);
  const channelConfig = getChannelConfig(configChannelId(message));
  const answersAll = answersEveryMessage(channelConfig?.settings);

  console.log(
    `[bot] Message from ${message.author.tag} isDM=${isDM} isVoice=${isVoiceMessage(message)} attachments=${message.attachments.size} inBotThread=${inBotThread} answersAll=${answersAll} characters=${message.content.length}`, // not the text: it can be a key
  );

  const answers = answersIn({ id: message.channelId, parentId: isThreadChannel(message) ? (message.channel as ThreadChannel).parentId : null, guildId: message.guildId });
  if (answers?.rule === "never") {
    console.log(`[bot] Skipping — the app ${answers.app} sees to this place`);
    return false;
  }

  // 2. Filter: in guild channels, respond to everything, unless the channel or the server is set to mentions
  if (!isDM || answers) {
    const botUser = botClient?.user;
    if (!botUser) {
      console.log("[bot] Skipping — botClient.user is null");
      return false;
    }
    // Mention-only servers, and what an app set to mentions: a direct @mention every
    // time, no exception for bot-created threads.
    if (answers && !isDirectMention(message.content, botUser.id)) {
      console.log("[bot] Skipping — only mentions are answered here, and the bot was not directly mentioned");
      return false;
    }
    // A channel set to mentions: they are not needed in threads the bot created there.
    if (
      !inBotThread &&
      !answersAll &&
      !message.mentions.has(botUser)
    ) {
      console.log("[bot] Skipping — channel set to mentions, bot not mentioned and not in bot thread");
      return false;
    }
  }

  // 3. Filter: check channel config
  return channelConfig?.enabled !== false;
}

/** Whose settings count for a message: for threads, the parent channel's. */
function configChannelId(message: DiscordMessage): string {
  return isThreadChannel(message)
    ? (message.channel as ThreadChannel).parentId ?? message.channelId
    : message.channelId;
}

/** Hand a message to its session. False when it was settled without one. */
async function passOn(message: DiscordMessage): Promise<boolean> {
  const isDM = message.channel.isDMBased();
  const isVoice = isVoiceMessage(message);
  const hasAudio = hasAudioAttachments(message);
  const hasImages = hasImageAttachments(message);
  const hasDocuments = hasTextFileAttachments(message) || hasPdfAttachments(message);
  const channelConfig = getChannelConfig(configChannelId(message));

  // Strip bot mention from content before sending to the agent
  let cleanContent = message.content.replace(/<@!?\d+>/g, "").trim();

  // 3a. `[<server>] …` says who may read the message, so nobody else gets it. In a
  // channel it opens a thread there (6c). Anywhere else it does not switch: that gives
  // the whole conversation to somebody else, which takes a command.
  const shouldCreateThread = !isDM && opensThread(message);
  // Somebody whom only the profile of this place lets in. What they write is said to its
  // agent, whatever it looks like: they choose no model and copy no conversation.
  const isOutsider = !isUserAllowed(message.author.id);
  const serverPrefix = isOutsider ? undefined : parseServerPrefix(cleanContent);
  const profileHere = profileAt(message.channelId, isThreadChannel(message) ? configChannelId(message) : null);
  if (serverPrefix && shouldCreateThread && profileHere && plannedAgent(message.channelId).server !== serverPrefix.server) {
    await message.reply(`⚠️ This channel has the profile \`${profileHere.name}\`, which says who answers. That is not \`${serverPrefix.server}\`, so I did not pass this message on.`);
    return false;
  }
  if (serverPrefix && !shouldCreateThread) {
    const { server, rest } = serverPrefix;
    const parentId = isThreadChannel(message) ? configChannelId(message) : null;
    if (plannedAgent(message.channelId, parentId).server !== server) {
      await message.reply(
        `⚠️ This conversation is not on \`${server}\`, so I did not pass this message on. ` +
          `\`/model set name:${server}\` moves it there, and \`/thread model:${server}\` starts a new thread.`,
      );
      return false;
    }
    // On its own the name has nothing to send, so it stays text.
    if (rest || message.attachments.size > 0) cleanContent = rest;
  }

  // `. btw`, `. fork`, or a reply to a side question. Before 3b: a question that waits
  // for an answer must not take these for one. A message that opens a thread has
  // nothing to be next to yet, so it only loses the word.
  const read = (typed: string): ReadMessage =>
    isOutsider
      ? { text: typed }
      : shouldCreateThread
      ? { text: parseSuffix(typed)?.text ?? typed }
      : readMessage(message, typed, isThreadChannel(message) ? configChannelId(message) : null);
  let request: ReadMessage["request"];
  ({ text: cleanContent, request } = read(cleanContent));

  // 3b. If a pending ask_user question is waiting in this channel, this
  // message IS the answer — hand it to the blocked agent turn instead of
  // starting a new one. Unless it is meant for a thread on another server.
  const isForOthers = (serverPrefix && shouldCreateThread) || request?.kind === "ask" || request?.kind === "fork";
  const asker = request?.kind === "go-on" ? sideKey(request.side.id) : undefined;
  const liveQuestion = isForOthers ? null : findLiveQuestionForMessage(message.channelId, message.author.id, asker);
  if (liveQuestion) {
    if (cleanContent) {
      const recorded = resolveQuestion(liveQuestion.id, cleanContent + (await filesOfAnswer(message)), "message");
      if (recorded !== null) {
        console.log(
          `[bot] Routed message as answer to question ${liveQuestion.id}`,
        );
        // Now: after a restart it would be a message like any other.
        forgetWaiting([message.id]);
        await message.react("✅").catch(() => {});
        return false;
      }
    }
  }

  // 3c. An agent here has asked for a key, which comes through its card and never through the chat.
  if (looksLikeKey(cleanContent) && isKeyAskedFor(message.channelId)) {
    forgetWaiting([message.id]);
    await message.reply("🔑 That looks like the key itself, so I have not passed it on. Please delete this message and use **Enter the key** on the card. If it is something else, send it again with a word or two beside it.");
    return false;
  }

  // 5. Session resolve — use thread ID for isolation
  const isThread = isThreadChannel(message);

  // For new thread creation, we'll update the session after creating the thread
  // For existing threads, use the thread ID
  // For DMs, use existing behavior
  let sessionThreadId: string | undefined;
  if (isThread) {
    sessionThreadId = message.channel.id;
  }
  // If shouldCreateThread, we'll set this after thread creation

  // 6. Build context
  // Forwarded messages carry their payload in messageSnapshots, not in
  // content/attachments (both empty on a bare forward).
  const forwardSnaps = snapshotsFromMessage(message);
  const forwardBlock = formatForwardedBlock(forwardSnaps, {
    channelLabel: forwardChannelLabel(message),
  });
  const forwardFiles = forwardedAttachments(forwardSnaps).filter((a) => a.url);
  const allAttachments = [
    ...attachmentsOf(message),
    ...forwardFiles.map((a) => ({ ...a, name: a.name ?? "forwarded-attachment" })),
  ];
  if (forwardBlock) {
    console.log(`[bot] Forwarded message: ${forwardSnaps.length} snapshot(s), ${forwardFiles.length} attachment(s)`);
  }

  // 6a. Handle voice messages — transcribe audio and use as message content
  if (isVoice || hasAudio) {
    // Show typing while we transcribe
    if ("sendTyping" in message.channel) {
      message.channel.sendTyping().catch(() => {});
    }

    const transcript = await transcribeVoiceMessage(message);

    if (transcript) {
      console.log(
        `[bot] Voice transcription: "${transcript.slice(0, 100)}${transcript.length > 100 ? "..." : ""}"`,
      );

      // Combine any text content with the transcription
      if (cleanContent) {
        cleanContent = `${cleanContent}\n\n[Voice message transcription]: ${transcript}`;
      } else {
        ({ text: cleanContent, request } = read(transcript));
      }
    } else if (!cleanContent && !hasImages && !hasDocuments) {
      // No transcription available and no text content and no images and no documents.
      // The user gets a short message; the reason goes to the log.
      const failureSummary = getLastTranscriptionFailureSummary();
      const voiceChannelName =
        "name" in message.channel && message.channel.name ? message.channel.name : "DM";
      log.error("Voice transcription failed", failureSummary || "no diagnostic details", {
        channelName: voiceChannelName,
        attachmentCount: message.attachments.size,
      });

      const problem = transcriptionProblem();
      // Only the operator can do something about it.
      const isOperator = message.author.id === getAppConfig().discord.operatorUserId;
      await message.reply(
        problem && isOperator
          ? `🎤 I can't transcribe voice messages: ${problem.short}. ${problem.advice}, then send it again. Or type it.`
          : "🎤 I couldn't transcribe that voice message, so please type it instead. If this always happens, voice messages may not be set up on this bot.",
      );
      return false;
    }
  }

  // 6b. Bail out before thread creation when there is nothing the session could
  // act on, so we never leave an empty thread behind. Placed after
  // transcription so voice messages still work.
  if (!cleanContent && !forwardBlock && allAttachments.length === 0) {
    return false;
  }

  // 7. Create thread if needed (before resolving session so session uses thread ID)
  let replyTarget: DiscordMessage["channel"] | ThreadChannel = message.channel;

  // 6c. `[local] …` / `[<server>] …` / `[opus] …` / `[<model> high] …` on a message
  // that opens a thread: start that thread on the chosen model and effort. Unknown tokens stay
  // as text, but one that names an agent must not quietly go to another one.
  let threadChoice: ThreadModelChoice | undefined;
  let threadEffort: Effort | undefined;
  if (shouldCreateThread && !isOutsider && !profileHere) {
    const prefix = parseModelPrefix(cleanContent);
    if (prefix) {
      const problem = notSetUpNote(prefix.token);
      if (problem) {
        await message.reply(problem);
        return false;
      }
      await askAboutUnlisted(prefix.token);
      const ids = knownModelIds();
      warmModelCache();
      const choice = resolveThreadModelChoice(prefix.token, ids);
      // A bare "[opus]" has nothing to send, so it stays text. So does a bare
      // "[local]", but it counts: what follows must not go to the cloud.
      const hasMore = Boolean(prefix.rest.trim() || allAttachments.length > 0 || forwardBlock);
      if (hasMore || choice?.kind === "server") threadChoice = choice;
      if (threadChoice && hasMore) cleanContent = prefix.rest.trim();
      if (threadChoice) threadEffort = prefix.effort;
    }
  }

  if (shouldCreateThread) {
    const thread = await createThreadForReply(
      message,
      cleanContent || (forwardBlock ? `Fwd: ${forwardedTitleText(forwardSnaps) || "forwarded message"}` : "") || "[Attachment]",
    );
    const saved = thread !== null && (!threadChoice || saveThreadChoice(thread, threadChoice, threadEffort));
    if (threadChoice?.kind === "server" && !saved) {
      // Going on would take the message to the cloud.
      await message.reply(`⚠️ I could not start a thread on \`${threadChoice.name}\`, so I did not pass this message on.`);
      return false;
    }
    if (thread) {
      replyTarget = thread;
      sessionThreadId = thread.id;
      // After the model choice: a local thread is never sent out for a title.
      markThreadForTitle({
        threadId: thread.id,
        parentId: thread.parentId,
        guildId: message.guildId,
        name: thread.name,
        ask: [cleanContent, forwardBlock].filter(Boolean).join("\n\n"),
      });
    }
    // If thread creation fails, fall back to replying in channel directly
  }

  // 7b. Hand the conversation to the Claude Agent SDK session for this channel.
  // Runs *after* thread creation so the session is keyed to the thread id: one
  // isolated session per thread, with mid-turn message injection inside it. If
  // thread creation failed, replyTarget is still the channel, so we degrade to
  // an in-channel session.
  //
  // A Discord thread already carries `parentId`, and SdkChannelTarget declares
  // it — the session needs that link because it is keyed to the thread while
  // channel settings and channel-level commands live on the parent. Cast, don't
  // clone: cloning would drop the channel's own methods.
  const target = replyTarget as unknown as SdkChannelTarget;

  // A session takes plain text, not content blocks, but it has its own Read
  // tool — so attachments are downloaded into the session's own folder and
  // handed over as absolute paths. Skipped ones are named, never silently
  // dropped. The inbox is per-session, which is also why it has to be passed
  // here: attachments.ts is resolved before the session exists.
  let text = cleanContent;
  const forwarded = profileHere ? quoted(forwardBlock) : forwardBlock;
  if (forwarded) text = text ? `${text}\n\n${forwarded}` : forwarded;
  if (allAttachments.length > 0) {
    if ("sendTyping" in message.channel) {
      message.channel.sendTyping().catch(() => {});
    }
    const result = await saveSdkAttachments(
      message.id,
      allAttachments,
      { inboxDir: sdkSessionInboxDir(target.id, target.parentId) },
    );
    const block = formatAttachmentBlock(result);
    if (block) text = text ? `${text}\n${block}` : block.trim();
    console.log(
      `[bot] Attachments for ${target.id}: ${result.saved.length} saved, ${result.skipped.length} skipped`,
    );
  }

  const channelName =
    "name" in message.channel && message.channel.name ? message.channel.name : "DM";
  const attachmentNames = allAttachments.map((a) => a.name ?? "attachment");
  const input = {
    target,
    text,
    userId: message.author.id,
    userName: message.author.displayName ?? message.author.username,
    sessionThreadId,
    channelId: message.channelId,
    guildId: message.guildId || undefined,
    isDM,
    discordMessageId: message.id,
  };
  if (request?.kind === "fork") {
    await forkFromMessage(message, { from: stillHere(request.from), prompt: cleanContent, text, attachmentNames });
    return false; // the new thread looks after it
  }
  if (request) return askAside(input, request);
  await dispatchToSdkSession({ ...input, replyTarget, channelName, attachmentNames, react: (emoji) => message.react(emoji) });
  return true;
}


export const attachmentsOf = (message: DiscordMessage) =>
  [...message.attachments.values()].map(({ name, url, size, contentType }) => ({ name, url, size, contentType }));

/** The files sent along with a typed answer, saved where the session that asked can read them. */
async function filesOfAnswer(message: DiscordMessage): Promise<string> {
  const files = attachmentsOf(message);
  if (files.length === 0) return "";
  const parentId = isThreadChannel(message) ? configChannelId(message) : null;
  const inboxDir = sdkSessionInboxDir(message.channelId, parentId);
  return `\n${formatAttachmentBlock(await saveSdkAttachments(message.id, files, { inboxDir }))}`;
}

// ---------------------------------------------------------------------------
// Dispatch — log the user turn, pick the model, submit to the session.
// Shared by normal messages and `/thread`.
// ---------------------------------------------------------------------------

export interface DispatchInput {
  target: SdkChannelTarget;
  /** Where routing notes (-# 🧭 / 📌) are posted. */
  replyTarget: unknown;
  text: string;
  userId: string;
  userName: string;
  sessionThreadId?: string;
  channelId: string;
  guildId?: string;
  isDM: boolean;
  channelName: string;
  discordMessageId?: string;
  attachmentNames: readonly string[];
  react?: (emoji: string) => Promise<unknown>;
}

export async function dispatchToSdkSession(input: DispatchInput): Promise<void> {
  const { target, replyTarget, text } = input;
  const note = (line: string) => {
    if (replyTarget && typeof replyTarget === "object" && "send" in replyTarget) {
      (replyTarget as TextChannel | ThreadChannel).send(line).catch(() => {});
    }
  };
  const profile = profileAt(target.id, target.parentId);
  // The session checks this too. Here it comes before anything is saved.
  const refused = refusedProvider(input.userId, target.id, target.parentId);
  if (refused) {
    if (profile && isQuiet(profile)) {
      log.error("No answer in a place with a profile", refusalNote(refused), { channelId: target.id, profile: profile.name });
      note(profile.notices.error);
    } else note(`-# ${refusalNote(refused)}`);
    if (input.discordMessageId) forgetWaiting([input.discordMessageId]);
    return;
  }
  if (input.discordMessageId) addWaitingCommand(input.discordMessageId, target.id);
  giveWayToMessage(target.id);

  // Log the human side into the normal conversation tables so the thread is
  // visible to /history, the archive and get_conversation_history. The assistant
  // side is written by the session itself, once per turn.
  const isOutsider = profile !== undefined && !isUserAllowed(input.userId);
  const from = { kind: "person", id: input.userId } as const;
  // Agents without limits can find it, so it says there whose words these are.
  const { logSessionId, loggedAt } = logUserMessage(isOutsider ? { ...input, text: asSaidWithProfile({ text, userName: input.userName, from }) } : input);

  // 7c. Model routing. It picks a model when an agent is about to start here, or when
  // the user asks for a stronger one, which the running agent then goes on with.
  // Precedence (env pin, /model pin, router toggle) is applied inside
  // planSessionModel, and every branch is logged there. Never lets a routing failure
  // block the message.
  let modelOverride: string | undefined;
  const { provider, server, pinned } = plannedAgent(target.id, target.parentId);
  const live = hasSdkModel(target.id);
  // A profile says which model answers.
  if (!profile) try {
    const plan = await planSessionModel({
      text,
      channelId: target.id,
      hasLiveSession: live,
      local: server !== undefined,
      provider: provider.id,
      threadModel: pinned,
      attachmentNames: input.attachmentNames,
    });
    // The router can take seconds, and somebody may have chosen a model meanwhile.
    const now = plannedAgent(target.id, target.parentId);
    if (now.pinned) {
      // Set for this thread or its channel: every agent that starts here gets it, so
      // an idle reap or a restart keeps the choice.
      modelOverride = now.pinned;
      if (!live) note(`-# 📌 set to ${modelLabel(now.pinned)}`);
    } else if (now.server !== server || now.provider !== provider) {
      // What the router picked is for the agent that was here before.
    } else if (plan.action === "route") {
      modelOverride = plan.decision.model;
      note(`-# 🧭 ${describeDecision(plan.decision)}`);
    } else if (plan.action === "escalate_restart") {
      const { model } = plan.decision;
      await applySdkModel(target.id, model);
      modelOverride = model;
      note(`-# 🧭 switching to ${describeDecision(plan.decision)} — context kept`);
    }
  } catch (err) {
    console.error(
      `[bot] Model routing failed for ${target.id}:`,
      err instanceof Error ? err.message : err,
    );
  }

  // The sessions are ending while this was being prepared. Its row stays, so the next start sees to it.
  if (isRestarting()) return;

  submitToSdkSession(target, {
    text,
    waitingId: input.discordMessageId,
    userId: input.userId,
    userName: input.userName,
    logSessionId,
    loggedAt,
    channelName: input.channelName,
    ...(input.react ? { react: input.react } : {}),
    ...(modelOverride ? { modelOverride } : {}),
  });
  console.log(
    `[bot] Routed message to SDK session ${target.id} (channel ${input.channelId})`,
  );
}
