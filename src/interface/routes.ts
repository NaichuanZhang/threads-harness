// ---------------------------------------------------------------------------
// The interface for apps, on the control socket under /v0/
//
//   PUT /v0/open/:name   the whole list of what is open in one place
//   GET /v0/open         the app's lists, with the state of each item
//   GET /v0/open/:name   one of them
//
// Every request names its app in a TH-App header. For app authors: docs/interface.md.
// ---------------------------------------------------------------------------

import { z } from "zod";
import { getAppConfig } from "../shared/config.js";
import { guestThreadFor } from "../shared/access.js";
import type { App } from "../shared/apps.js";
import type { OpenList, SentList } from "./open-list.js";
import { findPlace, whyNotThere, type Target } from "./places.js";
import { allLists, areAppsStopped, getList } from "./store.js";
import { appFor, type WakeService } from "./wake-service.js";

const LISTS_PER_APP = 50;

const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const LEAST_WAIT_MS = UNIT_MS.m;
const LONGEST_WAIT_MS = 7 * UNIT_MS.d;

function waitMs(text: string): number | undefined {
  const [, count, unit] = /^(\d{1,6})([smhd])$/.exec(text) ?? [];
  const ms = Number(count) * UNIT_MS[unit as keyof typeof UNIT_MS];
  return ms >= LEAST_WAIT_MS && ms <= LONGEST_WAIT_MS ? ms : undefined;
}

function waitText(ms: number): string {
  const unit = (["d", "h", "m"] as const).find((one) => ms % UNIT_MS[one] === 0) ?? "s";
  return `${ms / UNIT_MS[unit]}${unit}`;
}

/** Items are shown as lines of a list. */
const oneLine = (longest: number) =>
  z.string().trim().min(1).max(longest).regex(/^[^\r\n\u2028\u2029]*$/, "must be one line");

const sentList = z.strictObject({
  place: z.string().regex(/^discord:\d{15,22}$/, 'must be "discord:" and the id of a thread or DM'),
  text: z.string().trim().min(1).max(4000),
  items: z
    .array(z.strictObject({ id: oneLine(100), text: oneLine(500) }))
    .max(100)
    .refine((items) => new Set(items.map(({ id }) => id)).size === items.length, "two items have the same id"),
  againAfter: z
    .string()
    .default("10m")
    .refine((text) => waitMs(text) !== undefined, 'must be a time such as "10m", "2h" or "1d", from 1m to 7d'),
  tries: z.number().int().min(1).max(20).default(3),
});

const listName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "the name of a list has letters, digits, dots, - and _, at most 64");

export interface AppRequest {
  method: string;
  /** What comes after /v0/. */
  path: readonly string[];
  /** The TH-App header. */
  app: string | undefined;
  body: () => Promise<unknown>;
}

export interface AppReply {
  status: number;
  body: unknown;
}

/** Ends a request with this status and reason. */
class Refusal extends Error {
  constructor(readonly status: 400 | 403 | 404, reason: string) {
    super(reason);
  }
}

function checked<T>(schema: z.ZodType<T>, input: unknown): T {
  const { data, error } = schema.safeParse(input);
  if (error) throw new Refusal(400, z.prettifyError(error));
  return data as T;
}

const time = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function shown(list: OpenList): object {
  const { name, placeId, text, againAfterMs, maxTries, items, paused } = list;
  return {
    name,
    place: `discord:${placeId}`,
    text,
    againAfter: waitText(againAfterMs),
    tries: maxTries,
    /** Somebody paused it, or stopped all apps. Nothing wakes until they go on. */
    paused: paused || areAppsStopped(),
    items: items.map(({ id, text, state, since, wokenAt }) => ({ id, text, state, since: time(since), wokenAt: time(wokenAt) })),
  };
}

/** The entry of this app, which has to have "wake". */
function wakingApp(name: string): App {
  const app = appFor(name);
  if (app) return app;
  const isKnown = Object.hasOwn(getAppConfig().apps, name);
  throw new Refusal(403, isKnown ? `the app "${name}" does not have the need "wake"` : `there is no app "${name}" in data/config.json`);
}

/** With the same items in the same place there is nothing to ask Discord: each wake asks again. */
function isKnownPlace(before: OpenList | undefined, sent: SentList): before is OpenList {
  return before?.placeId === sent.placeId && before.parentId !== undefined
    && sent.items.every(({ id }) => before.items.some((item) => item.id === id));
}

export class AppRoutes {
  /** Requests as they came in, and the newest one stored for each list: Discord can answer them in another order. */
  private count = 0;
  private readonly newest = new Map<string, number>();

  constructor(private readonly client: any, private readonly wakes: WakeService) {}

  async handle({ method, path, app, body }: AppRequest): Promise<AppReply> {
    try {
      if (!app) throw new Refusal(400, "say which app this is, in a TH-App header");
      const [resource, name, ...more] = path;
      if (resource !== "open" || more.length > 0) throw new Refusal(404, "route not found");
      if (method === "GET" && name === undefined) return { status: 200, body: { lists: this.listsOf(app).map(shown) } };
      if (method === "GET") return { status: 200, body: shown(this.listOf(app, name)) };
      if (method === "PUT" && name !== undefined) return { status: 200, body: shown(await this.receive({ app, name: checked(listName, name) }, await body())) };
      throw new Refusal(404, "route not found");
    } catch (err) {
      if (err instanceof Refusal) return { status: err.status, body: { error: err.message } };
      throw err;
    }
  }

  private listsOf(app: string): OpenList[] {
    wakingApp(app);
    return allLists().filter((list) => list.app === app);
  }

  private listOf(app: string, name: string): OpenList {
    wakingApp(app);
    const list = getList({ app, name });
    if (!list) throw new Refusal(404, `there is no list "${name}"`);
    return list;
  }

  private async receive(key: { app: string; name: string }, body: unknown): Promise<OpenList> {
    const turn = ++this.count;
    const { place, text, items, againAfter, tries } = checked(sentList, body);
    const sent: SentList = { placeId: place.slice("discord:".length), text, items, againAfterMs: waitMs(againAfter)!, maxTries: tries };
    // Closing what is there needs no approval, and no place that still exists.
    const isClosing = items.length === 0 && getList(key) !== undefined;
    const target = isClosing ? undefined : await this.allowed(key, sent);

    const id = `${key.app}/${key.name}`;
    const stored = getList(key);
    if (stored && turn < (this.newest.get(id) ?? 0)) return stored;
    this.newest.set(id, turn);
    return this.wakes.receive(key, sent, target);
  }

  /** The place, when Discord was asked and has it. Throws when the app may not send this. */
  private async allowed(key: { app: string; name: string }, sent: SentList): Promise<Target | undefined> {
    const app = wakingApp(key.app);
    const mayNot = (reason: string | undefined) => {
      if (reason) throw new Refusal(403, `"${key.app}" cannot wake the agent there: ${reason}`);
    };
    const before = getList(key);
    const open = allLists().filter((list) => list.app === key.app && list.name !== key.name && list.items.length > 0);
    if (open.length >= LISTS_PER_APP) throw new Refusal(400, `an app can have ${LISTS_PER_APP} lists with something on them`);
    if (isKnownPlace(before, sent)) {
      mayNot(whyNotThere(app, { ...before, id: sent.placeId }));
      return undefined;
    }

    const found = await findPlace(this.client, sent.placeId);
    if ("target" in found) {
      mayNot(whyNotThere(app, found.target));
      return found.target;
    }
    if (found.problem === "gone") throw new Refusal(404, "there is no such place, or the bot cannot see it");
    if (found.problem === "other") throw new Refusal(400, "an agent can be woken in a thread or a DM, and this is neither");
    // Discord does not answer. The wake waits, and all of this is looked at again before it.
    if (guestThreadFor(sent.placeId)) mayNot("guests read along there");
    return undefined;
  }
}
