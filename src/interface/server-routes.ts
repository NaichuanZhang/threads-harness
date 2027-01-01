// Where the bot is, for an app that keeps its own places (the need "places"): it has to find
// the channel that somebody means, and to see what is there.
//
//   GET /v0/bot                               who the bot is, and the link that adds it to a server
//   GET /v0/servers                           all it is in
//   GET /v0/servers/<place>                   its channels
//   GET /v0/servers/<place>/threads           the open ones
//   GET /v0/servers/<place>/members/<user>    one person there
//   PUT /v0/servers/<place>/channels/<name>   a text channel with this name is there

import { ChannelType, Routes } from "discord.js";
import { getAppConfig } from "../shared/config.js";
import { inviteUrl } from "../shared/invite.js";
import { channelSchema, ChannelMaker } from "./channel-maker.js";
import { roleOf } from "./message-view.js";
import { isRefusal, reasonOf } from "./places.js";
import type { Poster } from "./post.js";
import { appWith, checked, placeInPath, placeOf, Refusal, requireApp, type AppReply, type AppRequest } from "./request.js";

const TYPES: Partial<Record<ChannelType, string>> = {
  [ChannelType.GuildText]: "text",
  [ChannelType.GuildAnnouncement]: "announcement",
  [ChannelType.GuildForum]: "forum",
  [ChannelType.GuildMedia]: "media",
  [ChannelType.GuildVoice]: "voice",
  [ChannelType.GuildStageVoice]: "stage",
  [ChannelType.GuildCategory]: "category",
};
/** What kind of channel it is. */
export const typeOf = (type: ChannelType): string => TYPES[type] ?? "other";

interface RawThread {
  id: string;
  name: string;
  parent_id?: string | null;
  owner_id?: string;
  last_message_id?: string | null;
}
interface RawMember {
  nick?: string | null;
  user: { id: string; username: string; global_name?: string | null; bot?: boolean };
}

export class ServerRoutes {
  private readonly channels: ChannelMaker;

  constructor(private readonly client: any, discord: Poster) {
    this.channels = new ChannelMaker(client, discord);
  }

  /** Undefined: not a request for this. */
  async handle({ method, path, body }: AppRequest, app: string): Promise<AppReply | undefined> {
    const [resource, server, what, who, ...more] = path;
    if (more.length > 0) return undefined;
    if (method === "PUT" && resource === "servers" && what === "channels" && who !== undefined) {
      requireApp(app, "places");
      return { status: 200, body: { name: who, ...(await this.channels.put(this.server(placeInPath(server)).id, who, checked(channelSchema, await body()))) } };
    }
    if (method !== "GET") return undefined;
    if (resource === "bot" && server === undefined) {
      if (!appWith(app, "places")) requireApp(app, "chat");
      return { status: 200, body: this.bot() };
    }
    if (resource !== "servers") return undefined;
    requireApp(app, "places");
    if (server === undefined) return { status: 200, body: { servers: [...this.client.guilds.cache.values()].map(serverOf) } };
    const guild = this.server(placeInPath(server));
    if (what === undefined) return { status: 200, body: { ...serverOf(guild), channels: channelsOf(guild) } };
    if (what === "threads" && who === undefined) return { status: 200, body: { threads: await this.threads(guild.id) } };
    if (what === "members" && who !== undefined) return { status: 200, body: await this.member(guild.id, who) };
    return undefined;
  }

  private bot(): object {
    const { id, username } = this.client.user;
    return { id, name: username, operator: getAppConfig().discord.operatorUserId, invite: inviteUrl(this.client.application?.id ?? id) };
  }

  private server(id: string): any {
    const guild = this.client.guilds.cache.get(id);
    if (!guild) throw new Refusal(404, "the bot is not in that server");
    if (guild.available === false) throw new Refusal(503, "Discord says that this server is not available now");
    return guild;
  }

  private async threads(id: string): Promise<object[]> {
    const { threads } = await this.ask<{ threads: RawThread[] }>(Routes.guildActiveThreads(id));
    return threads.map(({ id, name, parent_id: parent, owner_id: owner, last_message_id: last }) => ({
      place: placeOf(id), name, parent: parent ? placeOf(parent) : null, owner: owner ?? null, lastMessage: last ?? null,
    }));
  }

  private async member(server: string, who: string): Promise<object> {
    if (!/^\d{15,22}$/.test(who)) throw new Refusal(400, "a person is the id of a user");
    const { nick, user } = await this.ask<RawMember>(Routes.guildMember(server, who), "nobody with this id is in that server");
    return { id: user.id, name: nick || user.global_name || user.username, role: roleOf(user.id, this.client.user.id), bot: user.bot === true };
  }

  private async ask<T>(route: `/${string}`, missing?: string): Promise<T> {
    try {
      return (await this.client.rest.get(route)) as T;
    } catch (err) {
      if (missing && (err as { status?: number }).status === 404) throw new Refusal(404, missing);
      throw isRefusal(err) ? new Refusal(502, reasonOf(err)) : new Refusal(503, "Discord does not answer");
    }
  }
}

/** As Discord's number. */
const numberOf = (permissions: { bitfield: bigint } | null | undefined): string | null => permissions?.bitfield.toString() ?? null;

/** `permissions`: what the bot may do there. A channel can allow or forbid something else. */
const serverOf = ({ id, name, available, members }: any): object => ({ place: placeOf(id), name, ...(available === false ? { available: false } : { permissions: numberOf(members?.me?.permissions) }) });

const channelsOf = (guild: any): object[] =>
  [...guild.channels.cache.values()]
    .filter((channel) => !channel.isThread())
    .map((channel) => ({
      place: placeOf(channel.id), name: channel.name, type: typeOf(channel.type), ...(channel.parentId ? { category: placeOf(channel.parentId) } : {}),
      permissions: guild.members.me ? numberOf(channel.permissionsFor(guild.members.me)) : null,
    }));
