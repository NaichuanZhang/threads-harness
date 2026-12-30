// ---------------------------------------------------------------------------
// What an app says is open. For the need "wake".
//
//   PUT /v0/open/:name   the whole list of what is open in one place
//   GET /v0/open         the app's lists, with the state of each item
//   GET /v0/open/:name   one of them
// ---------------------------------------------------------------------------

import { z } from "zod";
import { guestThreadFor } from "../shared/access.js";
import { GATHER_MS, type OpenList, type SentList } from "./open-list.js";
import { findPlace, whyNotThere, type Target } from "./places.js";
import { checked, idOf, placeOf, placeSchema, Refusal, requireApp, time, type AppReply, type AppRequest } from "./request.js";
import { allLists, areAppsStopped, getList } from "./store.js";
import type { WakeService } from "./wake-service.js";

const LISTS_PER_APP = 50;

const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
type Span = readonly [least: number, longest: number];
const AGAIN: Span = [UNIT_MS.m, 7 * UNIT_MS.d];
const GATHER: Span = [0, UNIT_MS.h];

function waitMs(text: string, [least, longest]: Span): number | undefined {
  const [, count, unit] = /^(\d{1,6})([smhd])$/.exec(text) ?? [];
  const ms = Number(count) * UNIT_MS[unit as keyof typeof UNIT_MS];
  return ms >= least && ms <= longest ? ms : undefined;
}

function waitText(ms: number): string {
  if (ms === 0) return "0s";
  const unit = (["d", "h", "m"] as const).find((one) => ms % UNIT_MS[one] === 0) ?? "s";
  return `${ms / UNIT_MS[unit]}${unit}`;
}

/** Items are shown as lines of a list. */
const oneLine = (longest: number) =>
  z.string().trim().min(1).max(longest).regex(/^[^\r\n\u2028\u2029]*$/, "must be one line");

const sentList = z.strictObject({
  place: placeSchema,
  text: z.string().trim().min(1).max(4000),
  items: z
    .array(z.strictObject({ id: oneLine(100), text: oneLine(500) }))
    .max(100)
    .refine((items) => new Set(items.map(({ id }) => id)).size === items.length, "two items have the same id"),
  againAfter: z
    .string()
    .default("10m")
    .refine((text) => waitMs(text, AGAIN) !== undefined, 'must be a time such as "10m", "2h" or "1d", from 1m to 7d'),
  gather: z
    .string()
    .default(waitText(GATHER_MS))
    .refine((text) => waitMs(text, GATHER) !== undefined, 'must be a time such as "5s" or "1m", from 0s to 1h'),
  tries: z.number().int().min(1).max(20).default(3),
});

const listName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "the name of a list has letters, digits, dots, - and _, at most 64");

function shown(list: OpenList): object {
  const { name, placeId, text, againAfterMs, gatherMs = GATHER_MS, maxTries, items, paused } = list;
  return {
    name,
    place: placeOf(placeId),
    text,
    againAfter: waitText(againAfterMs),
    gather: waitText(gatherMs),
    tries: maxTries,
    /** Somebody paused it, or stopped all apps. Nothing wakes until they go on. */
    paused: paused || areAppsStopped(),
    items: items.map(({ id, text, state, since, wokenAt }) => ({ id, text, state, since: time(since), wokenAt: time(wokenAt) })),
  };
}

/** With the same items in the same place there is nothing to ask Discord: each wake asks again. */
function isKnownPlace(before: OpenList | undefined, sent: SentList): before is OpenList {
  return before?.placeId === sent.placeId && before.parentId !== undefined
    && sent.items.every(({ id }) => before.items.some((item) => item.id === id));
}

export class WakeRoutes {
  /** Requests as they came in, and the newest one stored for each list: Discord can answer them in another order. */
  private count = 0;
  private readonly newest = new Map<string, number>();

  constructor(private readonly client: any, private readonly wakes: WakeService) {}

  /** Undefined: not a request for this. */
  async handle({ method, path, body }: AppRequest, app: string): Promise<AppReply | undefined> {
    const [resource, name, ...more] = path;
    if (resource !== "open" || more.length > 0) return undefined;
    if (method === "GET" && name === undefined) return { status: 200, body: { lists: this.listsOf(app).map(shown) } };
    if (method === "GET") return { status: 200, body: shown(this.listOf(app, name)) };
    if (method === "PUT" && name !== undefined) return { status: 200, body: shown(await this.receive({ app, name: checked(listName, name) }, await body())) };
    return undefined;
  }

  private listsOf(app: string): OpenList[] {
    requireApp(app, "wake");
    return allLists().filter((list) => list.app === app);
  }

  private listOf(app: string, name: string): OpenList {
    requireApp(app, "wake");
    const list = getList({ app, name });
    if (!list) throw new Refusal(404, `there is no list "${name}"`);
    return list;
  }

  private async receive(key: { app: string; name: string }, body: unknown): Promise<OpenList> {
    const turn = ++this.count;
    const { place, text, items, againAfter, gather, tries } = checked(sentList, body);
    const sent: SentList = { placeId: idOf(place), text, items, againAfterMs: waitMs(againAfter, AGAIN)!, gatherMs: waitMs(gather, GATHER)!, maxTries: tries };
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
    const app = requireApp(key.app, "wake");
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
