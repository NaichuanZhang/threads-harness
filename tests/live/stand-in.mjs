// Loaded into the bot by tests/live/run.mjs (NODE_OPTIONS=--import). Lets the test act as a person.
//
// Discord gives no way to script a real user, and the bot rightly ignores other bots. So the test
// posts real messages with the bot's own account, and this file changes one thing about them: who
// wrote them. Slash commands and buttons are built the way Discord sends them, and the answers to
// them, which Discord would refuse, are recorded instead. Everything after that is the bot's own
// code, on real channels, threads, reactions and sessions.
//
// Only ever active in the bot process, and only when LIVE_TEST_SOCKET is set.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";

const SOCKET = process.env.LIVE_TEST_SOCKET;
const isBot = /(src\/index\.ts|dist\/index\.js)$/.test(process.argv[1] ?? "");

if (SOCKET && isBot) {
  const { Client, MessageManager } = createRequire(join(process.cwd(), "package.json"))("discord.js");
  const login = Client.prototype.login;
  Client.prototype.login = function (...args) {
    install(this, MessageManager);
    return login.apply(this, args);
  };
}

const snowflake = () => String((BigInt(Date.now() - 1420070400000) << 22n) | BigInt(Math.floor(Math.random() * 4194303)));

function install(client, MessageManager) {
  /**
   * Message text prefix -> the id of the user it stands for. Kept short: it is visible in the
   * channel. In a file, because after a restart the bot reads messages from before it.
   */
  const speakersFile = `${SOCKET}.speakers.json`;
  const speakers = new Map(existsSync(speakersFile) ? Object.entries(JSON.parse(readFileSync(speakersFile, "utf8"))) : []);
  /** Interaction token -> what the bot answered. */
  const answers = new Map();

  const user = async (id) => client.users.fetch(id).catch(() => client.users._add({ id, username: "stranger", discriminator: "0", avatar: null }));

  const asPerson = (message) => {
    if (message?.author?.id !== client.user?.id) return message;
    const mark = message.content.match(/^`t[0-9a-f]{6}` ?/)?.[0];
    const speaker = mark && speakers.get(mark.trim());
    if (speaker) {
      const author = client.users.cache.get(speaker) ?? client.users._add({ id: speaker, username: "someone", discriminator: "0", avatar: null });
      const content = message.content.slice(mark.length);
      // Fixed: Discord sends the message again when it gets a thread, and with it the real author.
      Object.defineProperties(message, Object.fromEntries(Object.entries({ author, content }).map(([name, value]) => [name, { get: () => value, set: () => {}, enumerable: true, configurable: true }])));
    }
    return message;
  };

  const emit = client.emit;
  client.emit = function (event, ...args) {
    if (event === "messageCreate") asPerson(args[0]);
    return emit.call(this, event, ...args);
  };

  const fetchMessages = MessageManager.prototype.fetch;
  MessageManager.prototype.fetch = async function (...args) {
    const found = await fetchMessages.apply(this, args);
    if (typeof found?.values === "function") for (const message of found.values()) asPerson(message);
    else asPerson(found);
    return found;
  };

  const request = client.rest.request;
  client.rest.request = async function (options) {
    const token = options.fullRoute?.match(/\/(live-[0-9a-f-]+)/)?.[1];
    if (!token) return request.call(this, options);
    const list = answers.get(token) ?? [];
    answers.set(token, list);
    const data = options.body?.data ?? options.body ?? {};
    list.push({ method: options.method, type: options.body?.type, ...data, files: options.files?.map((f) => f.name) });
    const message = {
      id: snowflake(), channel_id: options.channelId ?? "1", type: 0, content: data.content ?? "", embeds: data.embeds ?? [],
      components: [], attachments: [], mentions: [], mention_roles: [], flags: 0, tts: false, pinned: false, mention_everyone: false,
      timestamp: new Date().toISOString(), edited_timestamp: null, author: { id: client.user.id, username: client.user.username, discriminator: "0", avatar: null, bot: true },
    };
    return options.fullRoute.endsWith("/callback") ? { interaction: { id: snowflake(), type: 2 }, resource: { type: 4, message } } : message;
  };

  const actions = {
    /** Post a real message and have the bot take it as this user's. */
    async say({ channelId, text, userId, file, replyTo }) {
      const mark = `\`t${Math.random().toString(16).slice(2, 8).padEnd(6, "0")}\``;
      speakers.set(mark, (await user(userId)).id);
      writeFileSync(speakersFile, JSON.stringify(Object.fromEntries(speakers)));
      const channel = await client.channels.fetch(channelId);
      const reply = replyTo ? { reply: { messageReference: replyTo } } : {};
      const sent = await channel.send({ content: `${mark} ${text}`, ...reply, ...(file ? { files: [{ name: file.name, attachment: Buffer.from(file.text) }] } : {}) });
      return { id: sent.id };
    },
    /** A slash command, button, menu or form, as this user. Resolves with everything the bot answered. */
    async interact({ channelId, userId, type, data, messageId, waitMs = 20000 }) {
      const channel = await client.channels.fetch(channelId);
      const who = await user(userId);
      const token = `live-${crypto.randomUUID()}`;
      const rawUser = { id: who.id, username: who.username, global_name: who.globalName, discriminator: "0", avatar: null };
      const raw = {
        id: snowflake(), application_id: client.application.id, type, token, version: 1, locale: "en-US", guild_locale: "en-US",
        guild_id: channel.guildId, channel_id: channel.id, context: 0, entitlements: [], authorizing_integration_owners: {}, attachment_size_limit: 10485760,
        app_permissions: "2251799813685247",
        channel: { id: channel.id, type: channel.type, name: channel.name, guild_id: channel.guildId, parent_id: channel.parentId, permissions: "2251799813685247",
          ...(channel.isThread() ? { thread_metadata: { archived: false, auto_archive_duration: 1440, archive_timestamp: new Date().toISOString(), locked: false } } : {}) },
        member: { user: rawUser, roles: [], permissions: "2251799813685247", joined_at: new Date().toISOString(), deaf: false, mute: false, flags: 0 },
        data,
        ...(messageId ? { message: await request.call(client.rest, { method: "GET", fullRoute: `/channels/${channelId}/messages/${messageId}` }) } : {}),
      };
      client.actions.InteractionCreate.handle(raw);
      const until = Date.now() + waitMs;
      const finished = () => (answers.get(token) ?? []).some((a) => a.type !== 5 && a.type !== 6);
      while (!finished() && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
      await new Promise((r) => setTimeout(r, 400));
      return answers.get(token) ?? [];
    },
  };

  rmSync(SOCKET, { force: true });
  createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    try {
      const result = await actions[req.url.slice(1)](JSON.parse(body));
      res.end(JSON.stringify(result));
    } catch (err) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: String(err?.stack ?? err) }));
    }
  }).listen(SOCKET).unref();
}
