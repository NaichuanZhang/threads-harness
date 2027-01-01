// Places that share what they know with each other only, from `contexts` in data/config.json
// and from apps that keep their own (app-places.ts).
//
// For work that must not mix, such as that for different customers. An agent in a context
// has its own memory, finds the threads of its context only, and is not given the notes
// that all sessions share. Agents elsewhere still see everything. It keeps things apart
// that would otherwise get in by themselves. It is no wall: an agent with a shell can
// open any file. For that there are profiles.

import path from "node:path";
import { z } from "zod";

const context = z.strictObject({
  /** Threads, DMs, channels with their threads, and whole servers. Not categories. */
  places: z.array(z.string().regex(/^discord:\d{15,22}$/, 'must be "discord:" and the id of a server, channel, thread or DM')).default([]),
  /** Each thread in the listed places is a context of its own. */
  threadsApart: z.boolean().default(false),
});

export const contextsSchema = z.record(
  z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/, "must be lowercase letters, digits and -, at most 48, and not start with -"),
  context,
);

export type Contexts = z.infer<typeof contextsSchema>;

/** The context of one place. */
export interface Context {
  /** Also the name of its folder for memory. */
  name: string;
  /** Ids. A channel stands for its threads too, and a server for all in it, but for those in `except`. */
  within: string[];
  /** Places that have another context, whatever channel they are in. */
  except: string[];
}

const idsOf = ({ places }: Contexts[string]): string[] => places.map((place) => place.slice("discord:".length));

/** A place can only be in one. Checked when the file is read. */
export function contextProblems({ contexts }: { contexts: Contexts }): { path: string[]; message: string }[] {
  const taken = new Map<string, string>();
  return Object.entries(contexts).flatMap(([name, { places }]) =>
    places.flatMap((place) => {
      const other = taken.get(place);
      taken.set(place, name);
      return other === undefined || other === name ? [] : [{ path: ["contexts", name, "places"], message: `${place} is in the context "${other}" as well` }];
    }),
  );
}

/** Where something is. `parentId`: the channel of a thread, for anything else its category. */
export interface Spot {
  channelId: string;
  parentId?: string | null;
  guildId?: string | null;
}

/** The context of a place. The thread's own comes before that of its channel, and that before the server's. */
export function findContext({ contexts }: { contexts: Contexts }, { channelId, parentId, guildId }: Spot): Context | undefined {
  for (const id of [channelId, parentId, guildId]) {
    const found = id && Object.entries(contexts).find(([, one]) => idsOf(one).includes(id));
    if (!found) continue;
    const [name, one] = found;
    // Also when the thread is listed itself: two of them must not share a name, and so a memory.
    // A dot is in no name, so this cannot be one from the file.
    if (one.threadsApart) return { name: `${name}.${channelId}`, within: [channelId], except: [] };
    const except = Object.entries(contexts).flatMap(([other, { places }]) => (other === name ? [] : places.map((place) => place.slice("discord:".length))));
    return { name, within: idsOf(one), except };
  }
  return undefined;
}

/** Whether a place belongs to it, by the same order. */
export function isInContext({ within, except }: Pick<Context, "within" | "except">, { channelId, parentId, guildId }: Spot): boolean {
  for (const id of [channelId, parentId, guildId]) {
    if (id == null) continue;
    if (within.includes(id)) return true;
    if (except.includes(id)) return false;
  }
  return false;
}

/** A context that lists a category. It would not count for the threads in there, and nobody would notice. */
export const contextOfCategory = ({ contexts }: { contexts: Contexts }, category: string | null | undefined): string | undefined =>
  Object.entries(contexts).find(([, one]) => category != null && idsOf(one).includes(category))?.[0];

/** One folder for each context, relative to data/. */
export const CONTEXTS_MEMORY = path.join("memory", "contexts");

/** Where its memory is, relative to data/. */
export const contextMemory = ({ name }: Pick<Context, "name">): string => path.join(CONTEXTS_MEMORY, name);
