// The places that apps keep themselves, over PUT /v0/places (docs/interface.md), and how they are
// laid over data/config.json. Everybody reads the result from getAppConfig(), so nobody else has to
// know who wrote an entry. Why it is like this: docs/decisions/0002-an-app-keeps-its-own-places.md.

import { z } from "zod";
import type { App } from "./apps.js";
import { contextProblems, contextsSchema, type Contexts } from "./contexts.js";

const MOST_PLACES = 5_000;
const MOST_CONTEXTS = 1_000;
const MOST_OPEN = 1_000;

const place = z.string().regex(/^discord:\d{15,22}$/, 'must be "discord:" and the id of a server, channel, thread or DM');

/** How the bot answers people in a place by itself: only who mentions it, or nobody. */
export type AnswerRule = "mentions" | "never";

const keptSchema = z.strictObject({
  places: z.array(place),
  contexts: contextsSchema,
  answers: z.record(place, z.enum(["mentions", "never"])),
});

/** What one app keeps. `keepOpen`: threads that Discord is not to put away when nobody has written there for days. */
export type Kept = z.infer<typeof keptSchema> & { keepOpen: string[] };

/** Of one app, as it is in the database. */
export interface KeptBy extends Kept {
  app: string;
}

/** `keepOpen` has a column of its own: a version that does not know it could not read the rest otherwise. */
export const readKept = (stored: unknown, keepOpen: unknown): Kept => ({ ...keptSchema.parse(stored), keepOpen: z.array(place).catch([]).parse(keepOpen) });

/** As much of it as tells what it kept apart. A newer version can have more in there. */
const rescued = z.object({ contexts: z.record(z.string(), z.object({ places: z.array(place), threadsApart: z.boolean().default(true) })) });

/** What can be told of a row that is not as it should be. */
export const rescueKept = (stored: unknown): Kept => ({ places: [], contexts: rescued.safeParse(stored).data?.contexts ?? {}, answers: {}, keepOpen: [] });

/** What an app sends: all of it. `released` are places that it takes out of their context for good. */
export const keptRequest = keptSchema.extend({ released: z.array(place).default([]), keepOpen: z.array(place).default([]) }).superRefine(({ places, contexts, answers, released, keepOpen }, ctx) => {
  for (const { path, message } of contextProblems({ contexts })) ctx.addIssue({ code: "custom", path, message });
  const kept = inContexts(contexts);
  const both = released.find((one) => kept.includes(one));
  if (both) ctx.addIssue({ code: "custom", path: ["released"], message: `${both} is in a context as well` });
  if (places.length + kept.length + Object.keys(answers).length > MOST_PLACES) ctx.addIssue({ code: "custom", message: `at most ${MOST_PLACES} places in all` });
  if (keepOpen.length > MOST_OPEN) ctx.addIssue({ code: "custom", path: ["keepOpen"], message: `at most ${MOST_OPEN}: Discord has no more open threads in a server` });
  if (Object.keys(contexts).length > MOST_CONTEXTS) ctx.addIssue({ code: "custom", path: ["contexts"], message: `at most ${MOST_CONTEXTS}` });
});

const inContexts = (contexts: Contexts): string[] => Object.values(contexts).flatMap(({ places }) => places);
/** All that are named, in whatever part. */
export const placesIn = ({ places, contexts, answers }: Kept): string[] => [...places, ...inContexts(contexts), ...Object.keys(answers)];
const unique = (places: readonly string[]): string[] => [...new Set(places)];
const entry = (places: readonly string[], threadsApart: boolean): Contexts[string] => ({ places: unique(places), threadsApart });

/**
 * What counts after this request. A place that is in no context any more stays in the one it
 * was in: a list that came out short must not put the work for one customer before another.
 */
export function afterRequest(before: Kept | undefined, { released, ...sent }: z.infer<typeof keptRequest>): Kept {
  const settled = new Set([...inContexts(sent.contexts), ...released]);
  const left = Object.entries(before?.contexts ?? {}).flatMap(([name, { places, threadsApart }]) => {
    const staying = places.filter((one) => !settled.has(one));
    return staying.length > 0 ? [[name, staying, threadsApart] as const] : [];
  });
  const contexts: Contexts = Object.fromEntries(Object.entries(sent.contexts).map(([name, { places, threadsApart }]) => [name, entry(places, threadsApart)]));
  for (const [name, staying, threadsApart] of left) {
    const now = Object.hasOwn(contexts, name) ? contexts[name] : undefined;
    // What was said about those that stay counts for them: a threadsApart that is missing now can be part of the mistake.
    contexts[name] = entry([...(now?.places ?? []), ...staying], threadsApart || now?.threadsApart === true);
  }
  return { places: unique(sent.places), contexts, answers: sent.answers, keepOpen: unique(sent.keepOpen) };
}

/** The first place or name that another app has in a context of its own. */
export function claimedBy(others: readonly KeptBy[], { contexts }: Kept): { app: string; what: string } | undefined {
  const mine = new Set(inContexts(contexts));
  for (const { app, contexts: theirs } of others) {
    for (const [name, { places }] of Object.entries(theirs)) {
      if (Object.hasOwn(contexts, name)) return { app, what: `the context "${name}"` };
      const shared = places.find((one) => mine.has(one));
      if (shared) return { app, what: `${shared} in its context "${name}"` };
    }
  }
  return undefined;
}

interface Limits {
  apps: Record<string, App>;
  contexts: Contexts;
}

/** Which context of the config each place is in. */
function takenIn({ contexts }: Pick<Limits, "contexts">): Map<string, string> {
  return new Map(Object.entries(contexts).flatMap(([name, { places }]) => places.map((one) => [one, name] as const)));
}

export interface PlaceProblem {
  place: string;
  context: string;
  reason: string;
}

/** What does not count, because the config says otherwise. It can be edited at any time, so this is asked each time. */
export function overruled(file: Pick<Limits, "contexts">, { contexts }: Kept): PlaceProblem[] {
  const taken = takenIn(file);
  return Object.entries(contexts).flatMap(([name, { places }]) =>
    places.flatMap((one) => {
      const other = taken.get(one);
      return other === undefined || other === name ? [] : [{ place: one, context: name, reason: `data/config.json has it in the context "${other}", and that counts` }];
    }),
  );
}

/** The config with what the apps keep. The file's own comes first, and nothing in it is changed. */
export function layOver<T extends Limits>(file: T, all: readonly KeptBy[]): T {
  if (all.length === 0) return file;
  const taken = takenIn(file);
  const contexts: Contexts = { ...file.contexts };
  const apps: Record<string, App> = { ...file.apps };
  for (const { app, places, contexts: theirs } of all) {
    if (Object.hasOwn(apps, app) && apps[app]!.needs.includes("places")) apps[app] = { ...apps[app]!, places: unique([...apps[app]!.places, ...places]) };
    for (const [name, { places: ids, threadsApart }] of Object.entries(theirs)) {
      const free = ids.filter((one) => (taken.get(one) ?? name) === name);
      for (const one of free) taken.set(one, name);
      const now = Object.hasOwn(contexts, name) ? contexts[name] : undefined;
      contexts[name] = entry([...(now?.places ?? []), ...free], threadsApart || now?.threadsApart === true);
    }
  }
  return { ...file, apps, contexts };
}
