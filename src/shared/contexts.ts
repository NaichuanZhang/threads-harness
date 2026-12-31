// Places that share what they know with each other only, from `contexts` in data/config.json.
//
// For work that must not mix, such as that for different customers. An agent in a context
// has its own memory, finds the threads of its context only, and is not given the notes
// that all sessions share. Agents elsewhere still see everything. It keeps things apart
// that would otherwise get in by themselves. It is no wall: an agent with a shell can
// open any file. For that there are profiles.

import path from "node:path";
import { z } from "zod";

const context = z.strictObject({
  /** Channels with their threads, threads and DMs. Not whole servers or categories. */
  places: z.array(z.string().regex(/^discord:\d{15,22}$/, 'must be "discord:" and the id of a channel, thread or DM')).default([]),
  /** Each thread of a listed channel is a context of its own. */
  threadsApart: z.boolean().default(false),
});

export const contextsSchema = z
  .record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/, "must be lowercase letters, digits and -, at most 48, and not start with -"), context)
  .default({});

type Contexts = z.infer<typeof contextsSchema>;

/** The context of one place. */
export interface Context {
  /** Also the name of its folder for memory. */
  name: string;
  /** Ids. A channel stands for its threads too, but for those in `except`. */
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

/** The context of a place. The thread's own comes before that of its channel. */
export function findContext({ contexts }: { contexts: Contexts }, channelId: string, parentId?: string | null): Context | undefined {
  for (const id of [channelId, parentId]) {
    const found = id && Object.entries(contexts).find(([, one]) => idsOf(one).includes(id));
    if (!found) continue;
    const [name, one] = found;
    // A dot is in no name, so this cannot be one from the file.
    if (one.threadsApart) return { name: id === channelId ? name : `${name}.${channelId}`, within: [channelId], except: [] };
    const except = Object.entries(contexts).flatMap(([other, { places }]) => (other === name ? [] : places.map((place) => place.slice("discord:".length))));
    return { name, within: idsOf(one), except };
  }
  return undefined;
}

/** Whether a place that Discord returned belongs to it. `parentId` of anything but a thread is its category. */
export const isInContext = ({ within, except }: Pick<Context, "within" | "except">, { id, parentId }: { id: string; parentId?: string | null }): boolean =>
  within.includes(id) || (parentId != null && within.includes(parentId) && !except.includes(id));

/** A context that lists something around a channel. It would not count, and nobody would notice. */
export function contextAround({ contexts }: { contexts: Contexts }, around: readonly (string | null | undefined)[]): string | undefined {
  return Object.entries(contexts).find(([, one]) => idsOf(one).some((id) => around.includes(id)))?.[0];
}

/** Where its memory is, relative to data/. */
export const contextMemory = ({ name }: Pick<Context, "name">): string => path.join("memory", "contexts", name);
