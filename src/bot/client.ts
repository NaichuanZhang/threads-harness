import { Client, GatewayIntentBits, Partials, type Message } from "discord.js";
import { attendAll, followVoiceState } from "./voice.js";
import { setDiscordClient } from "../agent/tools.js";
import { handleMessage, isForBot, setMessageClient } from "./messages.js";
import { handleInteraction, slashCommands } from "./commands.js";
import { guestServerFor, guestThreadFor, isUserAllowed, mayWriteIn, whyRefused } from "../shared/access.js";
import { profileAt } from "../shared/config.js";
import { countToday } from "../shared/daily-limit.js";
import { handleGuestMessage } from "../guest/handler.js";
import { handleGuestServerMessage } from "../guest/server.js";
import { noteSeen } from "../db/waiting.js";
import { isRestarting } from "../restart.js";

// ---------------------------------------------------------------------------
// Taking a message
// ---------------------------------------------------------------------------

/** How long a message is remembered as taken. Looking for missed ones is over by then, however slow Discord is. */
const TAKEN_MS = 60 * 60_000;

const taken = new Set<string>();

/**
 * Claim a message. False when it is taken already: a DM can arrive twice (see the raw
 * fallback), and a message sent while the bot connects can also be found as a missed one.
 */
function take(id: string): boolean {
  if (taken.has(id)) return false;
  taken.add(id);
  setTimeout(() => taken.delete(id), TAKEN_MS).unref();
  return true;
}

/** Whether this process has dealt with a message, or is doing so. */
export function wasTaken(id: string): boolean {
  return taken.has(id);
}

let held: Promise<void> = Promise.resolve();

/**
 * Keep messages that arrive from now on waiting, until the returned function is called.
 * Taking one says that everything older was seen, which is not true before the messages
 * from while the bot was down are found (recovery.ts).
 */
export function holdMessages(): () => void {
  let release = () => {};
  held = new Promise((resolve) => (release = resolve));
  return release;
}

/**
 * Every message comes through here, whether it just arrived or was found after a
 * restart (recovery.ts, which passes `tries`). Only a new one counts for somebody's day.
 */
export async function receiveMessage(message: Message, tries = 0, isNew = tries === 0): Promise<void> {
  // Not taken and not noted as seen, so the next start finds it.
  if (isRestarting()) return;
  if (!take(message.id)) {
    console.log(`[bot] Message ${message.id} is already being handled, skipping`);
    return;
  }
  if (!message.author.bot) noteSeen(message.id);

  // Guest threads come first and never fall through: nobody, not even the
  // operator, gets a normal session in a thread that guests can read.
  const guestThread = guestThreadFor(message.channelId);
  if (guestThread) {
    await handleGuestMessage(message, guestThread);
    return;
  }

  // Access control: only allowlisted users may drive the bot. Dropped
  // silently — no reply, no reaction — so a stranger (or another server's
  // member) learns nothing and the bot never posts where it was not asked.
  // Members of a guest server may chat, but never get to an agent.
  const isOutsider = !message.author.bot && !isUserAllowed(message.author.id);
  const profile = isOutsider ? profileAt(message.channelId, parentIdOf(message)) : undefined;
  // Somebody a profile lets write to its agent, there and nowhere else.
  if (isOutsider && mayWriteIn(message.author.id, message.channelId, parentIdOf(message))) {
    if (isForBot(message) && (!isNew || (await isWithinLimit(message)))) await handleMessage(message, tries).catch((err) => console.error("[bot] Unhandled error in messageCreate:", err));
    return;
  }
  // Where a profile says who answers, the guests' assistant does not.
  const guestServer = isOutsider && !profile ? guestServerFor(message.guildId, message.author.id) : undefined;
  if (isOutsider && !guestServer) {
    const { id } = message.author;
    const reason = whyRefused(id);
    const what = reason ? `allowed user ${id}: ${reason}` : `message from non-allowlisted user ${id}`;
    console.log(`[bot] Ignored ${what} (channel ${message.channelId})`);
    return;
  }

  try {
    if (guestServer) await handleGuestServerMessage(message, guestServer);
    else await handleMessage(message, tries);
  } catch (err) {
    console.error("[bot] Unhandled error in messageCreate:", err);
  }
}

const parentIdOf = ({ channel }: Message): string | null => (channel.isThread() ? channel.parentId : null);

/** Each of a profile's people has so many messages a day. The first one too many is told so. */
async function isWithinLimit(message: Message): Promise<boolean> {
  const { name, dailyLimit, notices } = profileAt(message.channelId, parentIdOf(message))!;
  const state = countToday(`profile_usage:${name}`, message.author.id, dailyLimit);
  if (state === "reached") await message.reply({ content: notices.limit, allowedMentions: { parse: [], repliedUser: true } }).catch(() => {});
  if (state !== "ok") console.log(`[bot] User ${message.author.id} is over the daily limit of the profile ${name}`);
  return state === "ok";
}

// ---------------------------------------------------------------------------
// Client factory
// ---------------------------------------------------------------------------

/** `restUrl` replaces Discord's own address, for a test. The gateway's address comes from there too. */
export function createClient({ restUrl }: { restUrl?: string } = {}): Client {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.GuildVoiceStates,
    ],
    partials: [Partials.Channel, Partials.Message, Partials.User],
    ...(restUrl ? { rest: { api: restUrl } } : {}),
  });
}

// ---------------------------------------------------------------------------
// Register slash commands
// ---------------------------------------------------------------------------

export async function registerCommands(client: Client): Promise<void> {
  if (!client.application) {
    console.error("[bot] Cannot register commands — client.application is null");
    return;
  }

  try {
    await client.application.commands.set(slashCommands);
    console.log(`[bot] Registered ${slashCommands.length} slash command(s)`);
  } catch (err) {
    console.error("[bot] Failed to register slash commands:", err);
  }
}

// ---------------------------------------------------------------------------
// Start bot
// ---------------------------------------------------------------------------

export async function startBot(client: Client): Promise<void> {
  // Wire up event handlers
  client.on("messageCreate", async (message) => {
    // Fetch partial channel/message if needed (required for DMs in discord.js v14)
    if (message.partial) {
      try {
        await message.fetch();
      } catch (err) {
        console.error("[bot] Failed to fetch partial message:", err);
        return;
      }
    }
    if (message.channel.partial) {
      try {
        await message.channel.fetch();
      } catch (err) {
        console.error("[bot] Failed to fetch partial channel:", err);
        return;
      }
    }

    await held;
    await receiveMessage(message);
  });

  // Fallback: handle DMs via raw gateway events.
  // discord.js v14 sometimes fails to emit messageCreate for uncached DM channels.
  // Whichever way comes first takes the message.
  client.on("raw", async (packet: any) => {
    if (packet.t !== "MESSAGE_CREATE") return;
    if (packet.d.guild_id) return; // Only DMs (no guild)
    if (packet.d.author?.bot) return;
    if (!mayWriteIn(packet.d.author?.id, packet.d.channel_id)) return; // see messageCreate
    if (wasTaken(packet.d.id)) return;

    try {
      const channel = await client.channels.fetch(packet.d.channel_id);
      if (!channel || !("messages" in channel)) return;

      const msg = await (channel as any).messages.fetch(packet.d.id);
      await held;
      if (!wasTaken(msg.id)) await receiveMessage(msg);
    } catch (err) {
      console.error("[bot] Raw DM fallback error:", err);
    }
  });

  client.on("interactionCreate", async (interaction) => {
    try {
      await handleInteraction(interaction);
    } catch (err) {
      console.error("[bot] Unhandled error in interactionCreate:", err);
    }
  });

  client.on("voiceStateUpdate", followVoiceState);

  // Provide the client reference to modules that need it
  setDiscordClient(client);
  setMessageClient(client);

  // Wait for the client to be ready, then register commands and log status
  return new Promise<void>((resolve, reject) => {
    client.once("ready", async () => {
      console.log(`[bot] Connected as ${client.user?.tag}`);

      const guilds = client.guilds.cache;
      console.log(`[bot] Serving ${guilds.size} guild(s):`);
      for (const [id, guild] of guilds) {
        console.log(`[bot]   - ${guild.name} (${id})`);
      }

      await registerCommands(client);
      resolve();
      attendAll(client);
    });

    const token = process.env.DISCORD_BOT_TOKEN;
    if (!token) {
      reject(new Error("DISCORD_BOT_TOKEN is not set. Run npm run setup"));
      return;
    }

    client.login(token).catch(reject);
  });
}

// ---------------------------------------------------------------------------
// Stop bot
// ---------------------------------------------------------------------------

export async function stopBot(client: Client): Promise<void> {
  console.log("[bot] Shutting down client");
  client.destroy();
}
