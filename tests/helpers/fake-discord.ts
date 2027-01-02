// A Discord that goes on while the bot is down: messages stay, and a bot that
// connects again finds them. Only what the message path uses.
import { EventEmitter } from "node:events";
import { ChannelType, Collection, MessageFlags, SnowflakeUtil } from "discord.js";
import type { Poster } from "../../src/interface/post.js";
import { compareIds } from "../../src/shared/discord-utils.js";

export const BOT = "100000000000000009";
export const GUILD = "100000000000000020";

export interface FakeMessage {
  id: string;
  content: string;
  author: { id: string; bot: boolean; tag: string; username: string; displayName: string };
  replies: string[];
  reference: { messageId: string; type: number } | null;
  /** What else Discord says of it. */
  raw?: object;
  /** As the bot sent and changed it, when that was more than a text. */
  sent?: Payload;
  [key: string]: unknown;
}

export interface Payload {
  content?: string;
  reply?: { messageReference: string };
  nonce?: string;
  enforceNonce?: boolean;
  components?: any[];
  [key: string]: unknown;
}

const HOUR = 60 * 60 * 1000;
/** What discord.js throws when Discord says no. */
export const refused = (status: number, code: number) => Object.assign(new Error(`refused with ${code}`), { status, code });

/** A message as Discord sends it, over the gateway and from its API. */
const rawOf = ({ id, content, author, channelId, reference, raw }: FakeMessage) => ({
  id, content, channel_id: channelId as string, type: reference ? 19 : 0, timestamp: new Date(SnowflakeUtil.timestampFrom(id)).toISOString(),
  author: { id: author.id, username: author.username, bot: author.bot }, attachments: [],
  ...(reference ? { message_reference: { message_id: reference.messageId, type: reference.type } } : {}),
  ...(raw as object | undefined),
});

export class FakeDiscord {
  readonly channels = new Map<string, FakeChannel>();
  /** The connected bot, or null while it is down. */
  client: (EventEmitter & Record<string, unknown>) | null = null;
  /** Lists of messages that were asked for. */
  historyReads: string[] = [];
  /** Awaited before a list of messages is returned. */
  beforeHistory: () => Promise<void> = async () => {};
  /** Awaited before a channel is returned. */
  beforeChannel: () => Promise<void> = async () => {};
  /** Awaited before a reaction is there. */
  beforeReaction: () => Promise<void> = async () => {};
  /** The bot's servers. Discord can say at first that one is not available. */
  servers: { id: string; name: string; available: boolean; permissions?: bigint }[] = [];
  /** Who is in no server of the bot, and cannot be added to a thread. */
  readonly strangers = new Set<string>();
  /** Who is in which server, by `<server>/<user>`. */
  readonly people = new Map<string, { user: { id: string; username: string } }>();
  /** Awaited after a thread was created, before the bot hears of it. */
  afterThread: () => Promise<void> = async () => {};
  /** What was asked of Discord's API without a method for it, besides lists of messages. */
  restCalls: string[] = [];
  /** Discord refuses to make a channel, or makes it and the answer gets lost. */
  noNewChannel: Error | undefined;
  losesAnswer = false;
  private clock = Date.now() - HOUR;

  /** A new id. They grow with time, as Discord's do. */
  nextId(at = (this.clock += 1000)): string {
    return SnowflakeUtil.generate({ timestamp: at }).toString();
  }

  channel(type: ChannelType, options: { parentId?: string; guildId?: string | null; id?: string; recipientId?: string; ownerId?: string } = {}): FakeChannel {
    const channel = new FakeChannel(this, options.id ?? this.nextId(), type, options);
    this.channels.set(channel.id, channel);
    return channel;
  }

  /** What the bot uses to post and change the messages of apps, over the channels here. */
  poster(): Poster {
    return {
      post: async (channel, payload, title) => {
        if (channel.type !== ChannelType.GuildForum) return { id: (await channel.send(payload)).id, channelId: channel.id };
        const { id } = await channel.threads.create({ name: title, message: payload });
        return { id, channelId: id };
      },
      edit: async (_channel, { id, channelId }, payload) => {
        const where = this.channels.get(channelId);
        if (!where) throw refused(404, 10003);
        await where.messages.edit(id, payload as Payload);
      },
      openAgain: async (channelId) => void (this.channels.get(channelId)!.archived = false),
      makeChannel: async (server, { name, topic, categoryId }) => {
        if (this.noNewChannel) throw this.noNewChannel;
        const made = Object.assign(this.channel(ChannelType.GuildText, { guildId: server, parentId: categoryId }), { name, topic });
        if (this.losesAnswer) throw new Error("socket hang up");
        return { id: made.id };
      },
      makeThread: async (channel, name) => {
        const { id } = await channel.threads.create({ name });
        const lost = channel.lostReceipts.shift();
        if (lost) throw lost;
        return { id };
      },
      rename: async (threadId, name) => {
        const thread = this.channels.get(threadId)!;
        if (thread.problem) throw thread.problem;
        Object.assign(thread, { name, archived: false });
      },
    };
  }

  /** Discord's API without a method for it in discord.js. */
  private read(route: string, query?: URLSearchParams): unknown {
    const [, place, messageId] = /^\/channels\/(\d+)\/messages(?:\/(\d+))?$/.exec(route) ?? [];
    if (place) {
      const channel = this.channels.get(place)!;
      channel.fail();
      if (!messageId) return channel.list({ after: query?.get("after") ?? undefined, limit: Number(query?.get("limit")) }).map(rawOf);
      const found = channel.messageList.find((m) => m.id === messageId);
      if (!found) throw refused(404, 10008);
      return rawOf(found);
    }
    const [, server, what, who] = /^\/guilds\/(\d+)\/(threads\/active|channels|members)(?:\/(\d+))?$/.exec(route) ?? [];
    if (what === "threads/active") {
      const open = [...this.channels.values()].filter((c) => c.isThread() && c.guildId === server && !c.archived);
      return { threads: open.map((c) => ({ id: c.id, name: c.name, parent_id: c.parentId, owner_id: c.ownerId, last_message_id: c.lastMessageId })) };
    }
    if (what === "channels") return [...this.channels.values()].filter((c) => !c.isThread() && c.guildId === server).map(({ id, name, type }) => ({ id, name, type }));
    const person = this.people.get(`${server}/${who}`);
    if (!person) throw refused(404, 10007);
    return person;
  }

  /** Somebody, or Discord by itself, changes a thread. The bot hears of it when it is connected. */
  changeThread(id: string, change: { archived?: boolean; locked?: boolean; archiveTimestamp?: number }): void {
    const thread = this.channels.get(id)!;
    Object.assign(thread, change);
    this.client?.emit("raw", { t: "THREAD_UPDATE", d: { id, thread_metadata: { archived: thread.archived, locked: thread.locked, auto_archive_duration: thread.autoArchiveDuration } } });
  }

  dm(recipientId: string): FakeChannel {
    return this.channel(ChannelType.DM, { guildId: null, recipientId });
  }

  /** A bot that connects: it knows the server's channels and open threads, but no DMs. */
  connect(): EventEmitter & Record<string, unknown> {
    const cache = new Collection([...this.channels].filter(([, c]) => !c.isDMBased()));
    const client: EventEmitter & Record<string, unknown> = Object.assign(new EventEmitter(), {
      user: { id: BOT, tag: "bot" },
      application: { commands: { set: async () => {} } },
      guilds: { cache: new Collection(this.servers.map((server) => [server.id, {
        ...server, members: { me: { permissions: { bitfield: server.permissions ?? 0n } } },
        channels: { cache: new Collection([...this.channels].filter(([, c]) => c.guildId === server.id)) },
      }])) },
      channels: {
        cache,
        fetch: async (id: string) => {
          const channel = this.channels.get(id);
          if (!channel) throw refused(404, 10003);
          await this.beforeChannel();
          channel.fail();
          cache.set(id, channel);
          return channel;
        },
      },
      users: {
        /** Opens the DM with somebody, which is the same one every time. */
        createDM: async (id: string) => {
          const dm = [...this.channels.values()].find((c) => c.recipientId === id) ?? this.dm(id);
          dm.fail();
          return dm;
        },
      },
      rest: {
        put: async (route: string) => {
          this.restCalls.push(`PUT ${route}`);
          const [, place, person] = /^\/channels\/(\d+)\/thread-members\/(\d+)$/.exec(route) ?? [];
          if (!place) return;
          const thread = this.channels.get(place);
          if (!thread) throw refused(404, 10003);
          if (thread.archived) throw refused(400, 50083);
          if (this.strangers.has(person!)) throw refused(403, 50001);
        },
        delete: async (route: string) => void this.restCalls.push(`DELETE ${route}`),
        get: async (route: string, { query }: { query?: URLSearchParams } = {}) => this.read(route, query),
        /** Opens a thread again, and sets how long it stays open. */
        patch: async (route: string, { body }: { body: { archived?: boolean; auto_archive_duration?: number } }) => {
          this.restCalls.push(`PATCH ${route} ${JSON.stringify(body)}`);
          const thread = this.channels.get(/^\/channels\/(\d+)$/.exec(route)![1])!;
          thread.fail();
          if (body.auto_archive_duration && thread.isForeign) throw refused(403, 50013);
          if (body.auto_archive_duration) thread.autoArchiveDuration = body.auto_archive_duration;
          if (body.archived !== undefined) thread.archived = body.archived;
          thread.archiveTimestamp = Date.now();
        },
      },
      login: async () => void setTimeout(() => client.emit("ready")),
      destroy: () => {},
    });
    this.client = client;
    return client;
  }
}

export class FakeChannel {
  readonly messageList: FakeMessage[] = [];
  name = "somewhere";
  readonly parentId: string | null;
  readonly guildId: string | null;
  readonly recipientId: string | undefined;
  readonly ownerId: string | undefined;
  /** Thrown by everything that reads this channel. */
  problem: Error | undefined;
  archived = false;
  locked = false;
  autoArchiveDuration = 10080;
  /** When it was opened last, or its time was changed. */
  archiveTimestamp = Date.now();
  /** The bot may write there, and not change how long it stays open. */
  isForeign = false;
  /** Thrown once each, before it works again. */
  passingProblems: Error[] = [];
  /** How the bot hears of a DM: discord.js can miss one in a channel it does not know. */
  hears: "raw and message" | "raw" = "raw and message";

  constructor(
    private readonly discord: FakeDiscord,
    readonly id: string,
    readonly type: ChannelType,
    options: { parentId?: string; guildId?: string | null; recipientId?: string; ownerId?: string },
  ) {
    this.parentId = options.parentId ?? null;
    this.guildId = options.guildId === undefined ? GUILD : options.guildId;
    this.recipientId = options.recipientId;
    this.ownerId = this.isThread() ? options.ownerId ?? BOT : undefined;
  }

  /** Throws when it cannot be read now. */
  fail(): void {
    const problem = this.passingProblems.shift() ?? this.problem;
    if (problem) throw problem;
  }

  isDMBased = () => this.type === ChannelType.DM;
  isThread = () => this.type === ChannelType.PublicThread;
  isTextBased = () => true;
  isSendable = () => true;
  sendTyping = async () => {};
  get lastMessageId(): string | null {
    return this.messageList.at(-1)?.id ?? null;
  }

  /** What the bot said here. */
  get said(): string[] {
    return this.messageList.filter((m) => m.author.bot).map((m) => m.content);
  }

  /** The channel a thread is in. */
  get parent(): FakeChannel | null {
    return (this.parentId && this.discord.channels.get(this.parentId)) || null;
  }
  threads = {
    /** Alone, on a message (which gives it its id), or as a post in a forum. */
    create: async ({ name, startMessage: on, message: post }: { name?: string; startMessage?: string; message?: Payload } = {}) => {
      if (this.problem) throw this.problem;
      if (on && this.discord.channels.has(on)) throw refused(400, 160004);
      const thread = this.discord.channel(ChannelType.PublicThread, { parentId: this.id, ...(on ? { id: on } : {}) });
      if (name) thread.name = name;
      if (!post) return thread;
      const first = await thread.send(post);
      this.discord.channels.delete(thread.id);
      const forumPost = this.discord.channel(ChannelType.PublicThread, { parentId: this.id, id: first.id });
      forumPost.messageList.push(first);
      return forumPost;
    },
    fetch: async (id: string) => this.discord.channels.get(id),
  };
  members = { add: async () => {} };
  delete = async () => void this.discord.channels.delete(this.id);
  /** Members who may not see what was written before they came. */
  readonly withoutHistory = new Set<string>();
  permissionsFor = (member: { id: string }) => ({ has: () => !this.withoutHistory.has(member.id), bitfield: 3072n });
  /** The message in the channel above that a thread was opened on. */
  fetchStarterMessage = async () => this.parent?.messageList.find((m) => m.id === this.id) ?? null;

  /** What the bot said in reply to a message. */
  repliesTo = (messageId: string): string[] =>
    this.messageList.filter((m) => m.author.bot && m.reference?.messageId === messageId).map((m) => m.content);

  /** Thrown by the next sends, once each, after the message is there: Discord did not get to say so. */
  lostReceipts: Error[] = [];
  send = async (payload: string | Payload) => {
    if (this.problem) throw this.problem;
    const isText = typeof payload === "string";
    const twin = !isText && payload.enforceNonce ? this.messageList.find((m) => m.sent?.nonce === payload.nonce) : undefined;
    if (twin) {
      const lost = this.lostReceipts.shift();
      if (lost) throw lost;
      return twin;
    }
    const message = this.add(BOT, isText ? payload : (payload.content ?? ""), undefined, isText ? undefined : payload.reply?.messageReference);
    const lost = this.lostReceipts.shift();
    Object.assign(message, { edit: async (next: { content?: string }) => void (message.content = next.content ?? "") }, isText ? {} : { sent: payload });
    if (lost) throw lost;
    return message;
  };

  /** Somebody writes here. The bot hears of it when it is connected. */
  write(authorId: string, content: string, at?: number, replyTo?: string): FakeMessage {
    const message = this.add(authorId, content, at, replyTo);
    const { client } = this.discord;
    // The raw packet always comes first. A server's has a guild_id.
    client?.emit("raw", {
      t: "MESSAGE_CREATE",
      d: { ...rawOf(message), guild_id: this.guildId ?? undefined },
    });
    if (!this.isDMBased() || this.hears !== "raw") client?.emit("messageCreate", message);
    return message;
  }

  messages = {
    edit: async (id: string, payload: Payload) => {
      if (this.problem) throw this.problem;
      if (this.archived) throw refused(400, 50083);
      const message = this.messageList.find((m) => m.id === id);
      if (!message) throw refused(404, 10008);
      Object.assign(message, { content: payload.content, sent: { ...message.sent, ...payload } });
      return message;
    },
    fetch: async (what: string | { after?: string; limit: number }): Promise<unknown> => {
      this.fail();
      if (typeof what === "string") {
        const found = this.messageList.find((m) => m.id === what);
        if (!found) throw refused(404, 10008);
        return found;
      }
      this.discord.historyReads.push(this.id);
      const found = this.list(what);
      await this.discord.beforeHistory();
      return new Collection(found.map((m) => [m.id, m]));
    },
  };

  /** Newest first. After a message Discord returns the oldest ones, and otherwise the newest. */
  list({ after, limit }: { after?: string; limit: number }): FakeMessage[] {
    const newer = after === undefined ? this.messageList.slice(-limit) : this.messageList.filter((m) => compareIds(m.id, after) > 0).slice(0, limit);
    return newer.reverse();
  }

  private add(authorId: string, content: string, at?: number, replyTo?: string): FakeMessage {
    const { discord } = this;
    const id = discord.nextId(at);
    const channel = this;
    const replies: string[] = [];
    const message: FakeMessage = {
      id, content, replies, channel, channelId: this.id, createdTimestamp: SnowflakeUtil.timestampFrom(id), createdAt: new Date(SnowflakeUtil.timestampFrom(id)), guildId: this.guildId, embeds: [], system: false, partial: false,
      reference: replyTo ? { messageId: replyTo, type: 0 } : null,
      author: { id: authorId, bot: authorId === BOT, tag: "someone", username: "someone", displayName: "someone" },
      attachments: new Collection(), mentions: { has: () => content.includes(`<@${BOT}>`) },
      flags: { has: (flag: number) => flag === MessageFlags.HasThread && discord.channels.has(id) },
      get hasThread() { return discord.channels.has(id); },
      get thread() { return discord.channels.get(id) ?? null; },
      get client() { return discord.client; },
      reactions: { cache: new Collection<string, { me: boolean }>() },
      react: async (emoji: string) => {
        await discord.beforeReaction();
        message.reactions.cache.set(emoji, { me: true });
      },
      reply: async (text: string | { content: string }) => {
        const content = typeof text === "string" ? text : text.content;
        replies.push(content);
        return channel.add(BOT, content, undefined, id);
      },
      startThread: async () => {
        if (discord.channels.has(id)) throw new Error("The message already has a thread");
        const thread = discord.channel(ChannelType.PublicThread, { id, parentId: channel.id });
        await discord.afterThread();
        return thread;
      },
    };
    this.messageList.push(message);
    return message;
  }
}
