// Where an app works, which it says itself. For the need "places".
//
//   PUT, GET /v0/places                 its places, what belongs together, and how far the bot answers there
//   PUT      /v0/places/<place>/model   who answers in one of them, as a person sets it with /model and /effort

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
import { fetchPlace } from "./places.js";
import { appWith, checked, idOf, placeInPath, Refusal, requireApp, type AppReply, type AppRequest } from "./request.js";

const log = createLogger("apps");

const modelRequest = z
  .strictObject({
    model: z.string().trim().min(1).max(200).optional(),
    effort: z.enum([...TUNING.effort.values, "default"]).optional(),
  })
  .refine(({ model, effort }) => model !== undefined || effort !== undefined, "say a model, an effort, or both");

const sizeOf = ({ places, contexts, answers }: Kept): object => ({
  places: places.length, contexts: Object.keys(contexts).length, answers: Object.keys(answers).length,
});

export class PlaceRoutes {
  constructor(private readonly client: any) {}

  /** Undefined: not a request for this. */
  async handle({ method, path, body }: AppRequest, app: string): Promise<AppReply | undefined> {
    const [resource, place, what, ...more] = path;
    if (resource !== "places" || more.length > 0) return undefined;
    if (place === undefined) {
      if (method === "GET") {
        requireApp(app, "places");
        return { status: 200, body: viewOf(keptBy(app)) };
      }
      return method === "PUT" ? this.keep(app, await body()) : undefined;
    }
    return method === "PUT" && what === "model" ? this.setModel(app, placeInPath(place), await body()) : undefined;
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
    }
    return { status: 200, body: viewOf(kept) };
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
    if ("problem" in done) throw new Refusal(done.isRefused ? 502 : 400, done.problem);
    log.info("An app said who answers in a place", { app: name, channelId: id, ...done });
    return { status: 200, body: done };
  }
}
