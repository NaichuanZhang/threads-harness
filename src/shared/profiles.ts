// ---------------------------------------------------------------------------
// Profiles: what an agent is and may do in a place, from `profiles` in data/config.json
//
// Without one, an agent has a shell, every key of the bot and the operator's notes. With
// one it has what the profile lists and nothing else, so it can also talk to people who
// may not use the bot. A place whose profile cannot be applied in full gets no answer:
// it must never come out as a session without limits.
// ---------------------------------------------------------------------------

import { z } from "zod";
import type { AppConfig } from "./config.js";
import { EFFORT_LEVELS } from "./server-effort.js";

/** The bot's own tools that make sense inside limits. They only reach the place itself. */
export const PROFILE_TOOLS = ["ask_user", "ask_form", "add_reaction", "send_file", "get_channel_history"] as const;

const APP_TOOL = /^app:([a-z0-9-]+)(?:\/([a-z][a-z0-9_]*))?$/;
const HOST = /^(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

const userId = z.string().regex(/^\d{15,22}$/, "must be a Discord id (15-22 digits, as a string)");
const notice = z.string().min(1).max(500);

const profile = z.strictObject({
  /** Who the agent is and what it does. A path relative to data/. */
  instructions: z.string().min(1),
  /** none: it cannot run anything. walled: it can, but sees its own folder and `hosts` only. */
  shell: z.enum(["none", "walled"]),
  /** What programs of a walled shell may reach: `example.com`, `*.example.com`. */
  hosts: z.array(z.string().regex(HOST, "must be a name such as example.com or *.example.com")).default([]),
  /** A model of Claude, or a model server that speaks Anthropic's protocol. Empty: the usual one. */
  model: z.string().default(""),
  effort: z.enum(EFFORT_LEVELS).optional(),
  /** All it has: `app:<app>`, `app:<app>/<tool>` and some of the bot's own. */
  tools: z.array(z.union([z.enum(PROFILE_TOOLS), z.string().regex(APP_TOOL, `must be app:<app>, app:<app>/<tool> or one of ${PROFILE_TOOLS.join(", ")}`)])).default([]),
  /** Names of installed skills. */
  skills: z.array(z.string().min(1)).default([]),
  /** Threads, DMs, and channels with their threads. Not whole servers or categories. */
  places: z.array(z.string().regex(/^discord:\d{15,22}$/, 'must be "discord:" and the id of a channel, thread or DM')).default([]),
  /** Who may talk to it besides those who may use the bot. */
  people: z.array(userId).default([]),
  /** Answers per day for each of `people`. */
  dailyLimit: z.number().int().positive().default(30),
  /** Leaves out the bot's own lines: what the agent does, the model, the cost. Usual where `people` read along. */
  quiet: z.boolean().optional(),
  /** Fixed replies, so they can be in people's own language. */
  notices: z
    .strictObject({
      limit: notice.default("I've reached today's limit here. Please try again tomorrow."),
      error: notice.default("Sorry, I can't answer right now. Please try again later."),
    })
    .prefault({}),
});

export type ProfileConfig = z.infer<typeof profile>;
export type Profile = ProfileConfig & { name: string };

export const profilesSchema = z.record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "must be lowercase letters, digits and -, at most 32, and not start with -"), profile).default({});

/** The app and the tool that an entry of `tools` means. Undefined: one of the bot's own. */
export function appTool(entry: string): { app: string; tool?: string } | undefined {
  const [, app, tool] = APP_TOOL.exec(entry) ?? [];
  return app === undefined ? undefined : { app, ...(tool ? { tool } : {}) };
}

export const isQuiet = ({ quiet, people }: ProfileConfig): boolean => quiet ?? people.length > 0;

/**
 * What is missing of an app or its tool. Not a mistake in the file: an app can go, and that
 * costs the places of this profile their answers, not everybody the whole config.
 */
export function toolProblem(entry: string, apps: AppConfig["apps"]): string | undefined {
  const named = appTool(entry);
  if (!named) return undefined;
  const app = Object.hasOwn(apps, named.app) ? apps[named.app] : undefined;
  if (!app) return `there is no app "${named.app}"`;
  if (!app.needs.includes("tools")) return `the app "${named.app}" does not have the need "tools"`;
  if (app.tools.some(({ name }) => named.tool === undefined || name === named.tool)) return undefined;
  return named.tool ? `the app "${named.app}" has no tool "${named.tool}"` : `the app "${named.app}" has no tools`;
}

/** What is wrong with the profiles as a whole. Checked when the file is read, so a mistake keeps the settings of before. */
export function profileProblems({ profiles }: Pick<AppConfig, "profiles">): { path: string[]; message: string }[] {
  const taken = new Map<string, string>();
  return Object.entries(profiles).flatMap(([name, { places, tools, hosts, shell }]) => {
    const at = (field: string, message: string) => ({ path: ["profiles", name, field], message });
    const twice = places.flatMap((place) => {
      const other = taken.get(place);
      taken.set(place, name);
      return other === undefined ? [] : [at("places", `${place} is in the profile "${other}" as well`)];
    });
    const reserved = tools.some((entry) => appTool(entry)?.app === "discordclaw") ? [at("tools", "no app can have that name: it is the bot's own")] : [];
    const unused = hosts.length > 0 && shell === "none" ? [at("hosts", "a profile without a shell reaches no hosts")] : [];
    return [...twice, ...reserved, ...unused];
  });
}

/**
 * The profile for a place. The thread's own comes before that of its channel. Never
 * leave out the channel of a thread: it would pass for a place without a profile.
 */
export function findProfile({ profiles }: Pick<AppConfig, "profiles">, channelId: string, parentId?: string | null): Profile | undefined {
  for (const id of [channelId, parentId]) {
    const found = id && Object.entries(profiles).find(([, { places }]) => places.includes(`discord:${id}`));
    if (found) return { name: found[0], ...found[1] };
  }
  return undefined;
}

/** A profile that lists something around a channel: a server or a category. It would not count, and everything in there would get agents without limits. */
export function profileForAll({ profiles }: Pick<AppConfig, "profiles">, around: readonly (string | null | undefined)[]): string | undefined {
  return Object.entries(profiles).find(([, { places }]) => around.some((id) => id && places.includes(`discord:${id}`)))?.[0];
}
