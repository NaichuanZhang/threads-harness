// A message from a voice call to somebody in a channel. Nothing is sent before the person
// has heard what it will say: names are easily misheard, and it cannot be taken back.

import { ChannelType, SnowflakeUtil, type GuildMember, type NewsChannel, type PermissionsString, type TextChannel, type VoiceBasedChannel } from "discord.js";
import { guestThreadFor } from "../shared/access.js";

const MAX_CHARS = 1_500;
const MAX_NAME_CHARS = 60;
const MAX_MATCHES = 5;
/** Of people the bot only remembers: each is looked up again. */
const MAX_REMEMBERED = 5;
const WRITE: PermissionsString[] = ["ViewChannel", "SendMessages"];
/** What was read aloud longer ago than this, nobody remembers word for word. */
const DRAFT_MS = 5 * 60_000;

type Writable = TextChannel | NewsChannel;
interface Draft {
  channel: Writable;
  /** With its category, where another one has the same name. */
  channelName: string;
  to: GuildMember;
  message: string;
  at: number;
  /** Something was said aloud since it was made. */
  wasRead?: boolean;
  /** And then the person spoke. */
  wasAnswered?: boolean;
}

const plain = (name: string): string => name.replace(/^[#@]/, "").trim().toLowerCase();
const nameOf = (member: GuildMember): string => member.displayName.slice(0, MAX_NAME_CHARS);
const namesOf = ({ displayName, user }: GuildMember): string[] => [displayName, user.globalName].flatMap((one) => (one ? [one.toLowerCase()] : []));
/** As one of its words, or as all of it: "alex" in "Alex Young", and not "sam" in "Samira". */
const hasWord = (text: string, word: string): boolean => text === word || ` ${text.replace(/[^\p{L}\p{N}_]+/gu, " ")} `.includes(` ${word} `);

export class VoiceMessages {
  private draft: Draft | undefined;

  constructor(private readonly call: VoiceBasedChannel, private readonly from: GuildMember) {}

  /** The person heard a reply that began at this time. What began before the draft cannot have been about it. */
  botWasHeard(since: number): void {
    if (this.draft && since >= this.draft.at) this.draft.wasRead = true;
  }

  personSpeaks(): void {
    if (this.draft?.wasRead) this.draft.wasAnswered = true;
  }

  /** Where both the person and the bot may write. */
  channels(): Writable[] {
    const { me } = this.call.guild.members;
    return [...this.call.guild.channels.cache.values()]
      .filter((one): one is Writable => one.type === ChannelType.GuildText || one.type === ChannelType.GuildAnnouncement)
      .filter((one) => !guestThreadFor(one.id) && one.permissionsFor(this.from).has(WRITE) && Boolean(me && one.permissionsFor(me).has(WRITE)))
      .sort((a, b) => a.rawPosition - b.rawPosition);
  }

  /** What each is called in the call. Two can have one name, in different categories. */
  names(): { channel: Writable; name: string }[] {
    const all = this.channels();
    const isTwice = ({ name }: Writable) => all.filter((one) => plain(one.name) === plain(name)).length > 1;
    return all.map((channel) => ({ channel, name: isTwice(channel) ? `${channel.name} (${channel.parent?.name ?? "no category"})` : channel.name }));
  }

  async prepare(channelName: string, person: string, message: string): Promise<object> {
    this.draft = undefined;
    if (message.length > MAX_CHARS) return { error: `That is too long for a message. Make it shorter than ${MAX_CHARS} characters` };
    const all = this.names();
    const named = all.find(({ name }) => plain(name) === plain(channelName));
    const alike = all.filter(({ channel }) => plain(channel.name) === plain(channelName));
    if (!named && alike.length > 0) return { several_channels: alike.map(({ name }) => name), next: "Ask which one is meant, do not guess. Then call write_message again with that name" };
    if (!named) return { error: `There is no channel ${channelName} in which the person and I can both write` };
    const { channel, name } = named;
    const found = await this.find(plain(person));
    if (found.length === 0) return { error: `Nobody called ${person} is on this server. Ask how the name is written` };
    if (found.length > 1) return { several_people: found.slice(0, MAX_MATCHES).map((one) => ({ name: nameOf(one), username: one.user.username })), next: "Ask which one is meant, do not guess. Then call write_message again with that username" };
    const [to] = found;
    if (!channel.permissionsFor(to).has("ViewChannel")) return { error: `${nameOf(to)} cannot see ${name}` };
    this.draft = { channel, channelName: name, to, message, at: Date.now() };
    return {
      not_sent_yet: { channel: name, to: nameOf(to), message },
      next: "Say aloud the channel, the name and the message, and ask whether to send it. Call send_message only after they have said yes",
    };
  }

  async send(): Promise<object> {
    const { draft } = this;
    if (!draft || Date.now() - draft.at > DRAFT_MS) return { error: "There is no message to send. write_message makes one" };
    if (!draft.wasAnswered) return { error: "They have not answered yet. Say aloud the channel, the name and the message, ask whether to send it, and wait for the answer" };
    this.draft = undefined; // never twice
    const { channel, channelName, to, message } = draft;
    try {
      await channel.send({
        content: `<@${to.id}> ${message}\n-# 🎙️ ${nameOf(this.from)} said this in a voice call`,
        allowedMentions: { users: [to.id] },
        // discord.js sends it again by itself when an answer is lost. With this it stays one message.
        nonce: SnowflakeUtil.generate().toString(),
        enforceNonce: true,
      });
    } catch (err) {
      const status = (err as { status?: number }).status ?? 0;
      if (status >= 400 && status < 500) throw err;
      return { error: `Discord did not say whether it arrived. Have them look in ${channelName} before you write it again` };
    }
    return { sent: true, channel: channelName, to: nameOf(to) };
  }

  /** Everybody it could be. Only a username is nobody else's. */
  private async find(name: string): Promise<GuildMember[]> {
    if (!name) return [];
    const { members } = this.call.guild;
    // Discord looks at how a name begins.
    const offered = await members.search({ query: name, limit: 20 });
    const people = [...offered.values(), ...(await this.remembered(name, offered))].filter((one) => !one.user.bot);
    const user = people.find((one) => one.user.username.toLowerCase() === name);
    if (user) return [user];
    const called = people.filter((one) => namesOf(one).some((each) => hasWord(each, name)));
    return called.length > 0 ? called : people;
  }

  /** People the bot has met, by any part of their name. They can have left, or have another name by now. */
  private async remembered(name: string, except: { has(id: string): boolean }): Promise<GuildMember[]> {
    const { members } = this.call.guild;
    const fits = (one: GuildMember) => namesOf(one).some((each) => each.includes(name));
    const known = [...members.cache.values()].filter((one) => !except.has(one.id) && fits(one)).slice(0, MAX_REMEMBERED);
    const now = await Promise.all(known.map(({ id }) => members.fetch({ user: id, force: true }).catch(() => undefined)));
    return now.filter((one): one is GuildMember => one !== undefined && fits(one));
  }
}
