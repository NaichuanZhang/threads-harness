// Where an app works, which it says itself. For the need "places".
//
//   PUT, GET /v0/places                 its places, what belongs together, and how far the bot answers there
//   PUT      /v0/places/<place>/model   who answers in one of them, as a person sets it with /model and /effort
//   PUT      /v0/places/<place>/name    what a thread is called

import { isDeepStrictEqual } from "node:util";
import { ChannelType } from "discord.js";
import { z } from "zod";
import { setModelFor } from "../bot/model-switch.js";
import { createLogger } from "../logging/logger.js";
import { TUNING } from "../sdk/tuning.js";
import { guestThreadFor } from "../shared/access.js";
import { afterRequest, claimedBy, keptRequest, placesIn, type Kept } from "../shared/app-places.js";
import { keptByApps, profileAt } from "../shared/config.js";
import { keptBy, saveKept, viewOf } from "./place-store.js";
import type { OpenThreads } from "./open-threads.js";
import { fetchPlace, isRefusal, reasonOf } from "./places.js";
import type { Poster } from "./post.js";
import { appWith, checked, idOf, placeInPath, Refusal, requireApp, type AppReply, type AppRequest } from "./request.js";

const log = createLogger("apps");

const modelRequest = z
  .strictObject({
    model: z.string().trim().min(1).max(200).optional(),
    effort: z.enum([...TUNING.effort.values, "default"]).optional(),
  })
  .refine(({ model, effort }) => model !== undefined || effort !== undefined, "say a model, an effort, or both");

const sizeOf = ({ places, contexts, answers, keepOpen }: Kept): object => ({
  places: places.length, contexts: Object.keys(contexts).length, answers: Object.keys(answers).length, keepOpen: keepOpen.length,
});

const nameRequest = z.strictObject({ name: z.string().trim().min(1).max(100) });

export class PlaceRoutes {
  constructor(private readonly client: any, private readonly discord: Poster, private readonly open: OpenThreads) {}

  /** Undefined: not a request for this. */
  async handle({ method, path, body }: AppRequest, app: string): Promise<AppReply | undefined> {
    const [resource, place, what, ...more] = path;
    if (resource !== "places" || more.length > 0) return undefined;
    if (place === undefined) {
      if (method === "GET") {
        requireApp(app, "places");
        return { status: 200, body: this.view(keptBy(app)) };
      }
      return method === "PUT" ? this.keep(app, await body()) : undefined;
    }
    if (method !== "PUT") return undefined;
    if (what === "name") return this.rename(app, placeInPath(place), await body());
    return what === "model" ? this.setModel(app, placeInPath(place), await body()) : undefined;
  }

  private keep(app: string, body: unknown): AppReply {
    requireApp(app, "places");
    const before = keptBy(app);
    const { app: _app, ...had } = before ?? { app };
    const sent = checked(keptRequest, body);
    const isCategory = (place: string): boolean => this.client.channels.cache.get(idOf(place))?.type === ChannelType.GuildCategory;
    const category = placesIn(sent).find(isCategory);
    if (category) throw new Refusal(400, `${category} is a category. List its channels instead`);
    // One that nobody knew as such when it came does not stay behind.
    const kept = afterRequest(before, { ...sent, released: [...sent.released, ...(before ? placesIn(before).filter(isCategory) : [])] });
    const claim = claimedBy(keptByApps().all.filter((one) => one.app !== app), kept);
    if (claim) {
      const isGone = !appWith(claim.app, "places");
      throw new Refusal(409, `the app "${claim.app}" has ${claim.what}` + (isGone ? `, and no longer the need "places" in data/config.json. DELETE /places/${claim.app} on the control socket removes what it left` : ""));
    }
    if (!isDeepStrictEqual(had, kept) || keptByApps().unread.includes(app)) {
      saveKept(app, kept);
      log.info("An app changed its places", { app, ...sizeOf(kept) });
      void this.open.look(kept.keepOpen.filter((one) => !before?.keepOpen.includes(one)));
    }
    return { status: 200, body: this.view(kept) };
  }

  private view(kept: Kept | undefined): object {
    return viewOf(kept, this.open.problemsOf(kept?.keepOpen ?? []));
  }

  private async rename(name: string, id: string, body: unknown): Promise<AppReply> {
    const app = requireApp(name, "places");
    const { name: wanted } = checked(nameRequest, body);
    const channel = await fetchPlace(this.client, name, app, id);
    if (!channel.isThread()) throw new Refusal(400, "only a thread can get another name");
    if (channel.name === wanted) return { status: 200, body: { name: wanted } };
    try {
      await this.discord.rename(id, wanted);
    } catch (err) {
      const waits = (err as { retryAfter?: number }).retryAfter;
      if (waits !== undefined) throw new Refusal(503, `Discord allows two new names in ten minutes. Try it again in ${Math.ceil(waits / 1000)} seconds`);
      throw isRefusal(err) ? new Refusal(502, reasonOf(err)) : new Refusal(503, "Discord does not answer");
    }
    return { status: 200, body: { name: wanted } };
  }

  private async setModel(name: string, id: string, body: unknown): Promise<AppReply> {
    const app = requireApp(name, "places");
    const { model, effort } = checked(modelRequest, body);
    const channel = await fetchPlace(this.client, name, app, id);
    if (!channel.isThread() && !channel.isDMBased()) throw new Refusal(400, "a model is set for a thread or a DM, and this is neither");
    if (guestThreadFor(id)) throw new Refusal(403, "that thread is for guests, and the config says who answers there");
    const parentId: string | null = channel.isThread() ? channel.parentId : null;
    const profile = profileAt(id, parentId);
    if (profile) throw new Refusal(409, `the profile "${profile.name}" says who answers there`);

    const done = await setModelFor({ channelId: id, parentId, guildId: channel.guildId }, { model, effort });
    if ("problem" in done) throw new Refusal(done.canPass ? 503 : done.isRefused ? 502 : 400, done.problem);
    log.info("An app said who answers in a place", { app: name, channelId: id, ...done });
    return { status: 200, body: done };
  }
}
