// ---------------------------------------------------------------------------
// What a bot token can tell us: which application it belongs to, who owns that
// application, whether Message Content Intent is on, and where the bot is.
// ---------------------------------------------------------------------------

import {
  ApplicationFlags,
  DiscordAPIError,
  OAuth2Scopes,
  PermissionFlagsBits,
  REST,
  Routes,
  type RESTOptions,
} from "discord.js";
import { z } from "zod";

const REQUEST_TIMEOUT_MS = 10_000;

/** Keep in step with the list in docs/configuration.md. */
const BOT_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.SendMessagesInThreads,
  PermissionFlagsBits.CreatePublicThreads,
  PermissionFlagsBits.ManageThreads,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.AddReactions,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.SendPolls,
  PermissionFlagsBits.SendVoiceMessages,
  PermissionFlagsBits.PinMessages,
  PermissionFlagsBits.CreateEvents,
  PermissionFlagsBits.Connect,
  PermissionFlagsBits.Speak,
];

/** The first part of a bot token is its application id in base64. Null = not a bot token. */
export function appIdFromToken(token: string): string | null {
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
  const id = Buffer.from(token.split(".")[0], "base64url").toString("utf8");
  return /^\d{15,22}$/.test(id) ? id : null;
}

/** The link that adds the bot to a server with everything it needs. */
export function inviteUrl(appId: string): string {
  const params = new URLSearchParams({
    client_id: appId,
    scope: [OAuth2Scopes.Bot, OAuth2Scopes.ApplicationsCommands].join(" "),
    permissions: BOT_PERMISSIONS.reduce((sum, bit) => sum | bit, 0n).toString(),
  });
  return `https://discord.com/oauth2/authorize?${params}`;
}

export const botPageUrl = (appId: string) => `https://discord.com/developers/applications/${appId}/bot`;

const user = z.object({ id: z.string(), username: z.string() });
const application = z.object({
  id: z.string(),
  name: z.string(),
  flags: z.number().default(0),
  owner: user.optional(),
  team: z
    .object({ owner_user_id: z.string(), members: z.array(z.object({ user })) })
    .nullish(),
});
const guilds = z.array(z.object({ name: z.string() }));

export type Person = { id: string; name: string };
export type DiscordApp = { id: string; name: string; owner?: Person; readsMessages: boolean };

export class DiscordTokenRejected extends Error {}

/** For a team's app, `owner` is the team's stand-in account; the person is in `team`. */
function ownerOf({ owner, team }: z.infer<typeof application>): Person | undefined {
  if (team) {
    const member = team.members.find((m) => m.user.id === team.owner_user_id);
    return { id: team.owner_user_id, name: member?.user.username ?? "the team's owner" };
  }
  return owner && { id: owner.id, name: owner.username };
}

export function discordApi(token: string, fetchFn: typeof fetch) {
  const rest = new REST({
    version: "10",
    timeout: REQUEST_TIMEOUT_MS,
    retries: 1,
    makeRequest: ((url: string, init: RequestInit) => fetchFn(url, init)) as unknown as RESTOptions["makeRequest"],
  }).setToken(token);

  async function get<T>(route: `/${string}`, schema: z.ZodType<T>): Promise<T> {
    let body: unknown;
    try {
      body = await rest.get(route);
    } catch (err) {
      if (err instanceof DiscordAPIError && err.status === 401) throw new DiscordTokenRejected();
      // The message only: the error object holds the request.
      throw new Error(`Could not reach Discord: ${err instanceof Error ? err.message : String(err)}`);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new Error(`Discord sent an answer this version does not understand (${route})`);
    return parsed.data;
  }

  return {
    async app(): Promise<DiscordApp> {
      const app = await get(Routes.currentApplication(), application);
      const intent = ApplicationFlags.GatewayMessageContent | ApplicationFlags.GatewayMessageContentLimited;
      return { id: app.id, name: app.name, owner: ownerOf(app), readsMessages: (app.flags & intent) !== 0 };
    },
    async serverNames(): Promise<string[]> {
      return (await get(Routes.userGuilds(), guilds)).map((guild) => guild.name);
    },
  };
}

export type DiscordApi = ReturnType<typeof discordApi>;
