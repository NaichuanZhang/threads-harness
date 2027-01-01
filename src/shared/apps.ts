// Programs that may use the bot over its local socket, from `apps` in data/config.json.
//
// An entry is the operator's approval: what the program may do, and where. It catches
// mistakes and says who did what. It is no wall: whoever can open the socket runs as
// the bot's own user, and could do all of it anyway.

import { z } from "zod";
import { commandToolSchema } from "./command-spec.js";

/** What an app can ask for. `places`: it keeps its own, see app-places.ts. `profiles` does nothing: they are the operator's, in the same file. */
const NEEDS = ["wake", "chat", "places", "profiles", "tools"] as const;
export type AppNeed = (typeof NEEDS)[number];

const app = z.strictObject({
  needs: z.array(z.enum(NEEDS)).default([]),
  /** Servers, channels, threads and DMs. A channel covers its threads. Nothing listed: nowhere. */
  places: z.array(z.string().regex(/^discord:\d{15,22}$/, 'must be "discord:" and an id')).default([]),
  /** In one place, repeats included. Above it the agent is woken every ten minutes at most. */
  wakesPerHour: z.number().int().positive().default(20),
  /** What it can do for an agent. A profile gives them to one, see profiles.ts. */
  tools: z.array(commandToolSchema).default([]),
});

export type App = z.infer<typeof app>;

export const appsSchema = z
  .record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "must be lowercase letters, digits and -, at most 32, and not start with -"), app)
  .default({});

/** Where something is. `parentId`: the channel of a thread. */
export interface Whereabouts {
  id: string;
  parentId?: string | null;
  guildId?: string | null;
}

/** May the app work there? */
export function coversPlace({ places }: App, { id, parentId, guildId }: Whereabouts): boolean {
  return [id, parentId, guildId].some((one) => one != null && places.includes(`discord:${one}`));
}

/** Is that place listed itself, and not only the channel or server it is in? */
export const namesPlace = ({ places }: App, id: string): boolean => places.includes(`discord:${id}`);
