// A message from a voice call to somebody in a channel. Nothing is sent before the person
// has heard what it will say: names are easily misheard, and it cannot be taken back.

import { ChannelType, type GuildMember, type NewsChannel, type PermissionsString, type TextChannel, type VoiceBasedChannel } from "discord.js";
import { guestThreadFor } from "../shared/access.js";

const MAX_CHARS = 1_500;
const MAX_NAME_CHARS = 60;
const MAX_MATCHES = 5;
const WRITE: PermissionsString[] = ["ViewChannel", "SendMessages"];
/** What was read aloud longer ago than this, nobody remembers word for word. */
const DRAFT_MS = 5 * 60_000;

type Writable = TextChannel | NewsChannel;
interface Draft { channel: Writable; to: GuildMember; message: string; at: number; spokenBefore: number }

const plain = (name: string): string => name.replace(/^[#@]/, "").trim().toLowerCase();
const nameOf = (member: GuildMember): string => member.displayName.slice(0, MAX_NAME_CHARS);

export class VoiceMessages {
  private draft: Draft | undefined;
  /** How often the person has begun to speak. */
  private spoken = 0;

  constructor(private readonly call: VoiceBasedChannel, private readonly from: GuildMember) {}

  personSpeaks(): void {
    this.spoken++;
  }

  /** Where both the person and the bot may write. */
  channels(): Writable[] {
    const { me } = this.call.guild.members;
    return [...this.call.guild.channels.cache.values()]
      .filter((one): one is Writable => one.type === ChannelType.GuildText || one.type === ChannelType.GuildAnnouncement)
      .filter((one) => !guestThreadFor(one.id) && one.permissionsFor(this.from).has(WRITE) && Boolean(me && one.permissionsFor(me).has(WRITE)))
      .sort((a, b) => a.rawPosition - b.rawPosition);
  }

  async prepare(channelName: string, person: string, message: string): Promise<object> {
    this.draft = undefined;
    if (message.length > MAX_CHARS) return { error: `That is too long for a message. Make it shorter than ${MAX_CHARS} characters` };
    const channel = this.channels().find((one) => plain(one.name) === plain(channelName));
    if (!channel) return { error: `There is no channel ${channelName} in which the person and I can both write` };
    const found = await this.find(plain(person));
    if (found.length === 0) return { error: `Nobody called ${person} is on this server. Ask how the name is written` };
    if (found.length > 1) return { several_people: found.slice(0, MAX_MATCHES).map((one) => ({ name: nameOf(one), username: one.user.username })), next: "Ask which one is meant, do not guess. Then call write_message again with that username" };
    const [to] = found;
    if (!channel.permissionsFor(to).has("ViewChannel")) return { error: `${nameOf(to)} cannot see ${channel.name}` };
    this.draft = { channel, to, message, at: Date.now(), spokenBefore: this.spoken };
    return {
      not_sent_yet: { channel: channel.name, to: nameOf(to), message },
      next: "Say aloud the channel, the name and the message, and ask whether to send it. Call send_message only after they have said yes",
    };
  }

  async send(): Promise<object> {
    const { draft } = this;
    if (!draft || Date.now() - draft.at > DRAFT_MS) return { error: "There is no message to send. write_message makes one" };
    if (this.spoken === draft.spokenBefore) return { error: "They have not answered yet. Ask whether to send it, and wait for the answer" };
    this.draft = undefined; // never twice
    const { channel, to, message } = draft;
    await channel.send({
      content: `<@${to.id}> ${message}\n-# 🎙️ ${nameOf(this.from)} said this in a voice call`,
      allowedMentions: { users: [to.id] },
    });
    return { sent: true, channel: channel.name, to: nameOf(to) };
  }

  /** One with exactly this name, or else everybody it could be. */
  private async find(name: string): Promise<GuildMember[]> {
    if (!name) return [];
    const { members } = this.call.guild;
    // Discord looks at how a name begins, and the bot knows some people already.
    const offered = await members.search({ query: name, limit: 20 });
    const known = members.cache.filter((one) => one.displayName.toLowerCase().includes(name));
    const people = [...new Map([...offered, ...known]).values()].filter((one) => !one.user.bot);
    const exact = people.filter((one) => [one.displayName, one.user.username, one.user.globalName].some((each) => each?.toLowerCase() === name));
    return exact.length > 0 ? exact : people;
  }
}
