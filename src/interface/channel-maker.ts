// ---------------------------------------------------------------------------
// Channels that apps ask for, such as one for each customer
//
// A channel is known by its name here: "there shall be one called orders". So an app can say
// it as often as it likes, and after a lost answer the next request finds what was made.
// ---------------------------------------------------------------------------

import { ChannelType, Routes } from "discord.js";
import { z } from "zod";
import { isMissingPermission } from "../agent/discord-errors.js";
import { InTurn } from "./in-turn.js";
import { isRefusal, reasonOf } from "./places.js";
import type { Poster } from "./post.js";
import { idOf, placeOf, placeSchema, Refusal } from "./request.js";

/** What Discord makes of a name: small letters, no spaces, and one hyphen between two words. With another one the channel would not be found again. */
const NAME = /^(?=.{1,100}$)[\p{L}\p{N}_]+(-[\p{L}\p{N}_]+)*$/u;
/** One that was asked for can take this long to be in Discord's list. */
const SETTLES_MS = 10_000;

export const channelSchema = z.strictObject({
  topic: z.string().trim().min(1).max(1024).optional(),
  /** The category it goes into. */
  category: placeSchema.optional(),
});
type ChannelSpec = z.infer<typeof channelSchema>;

interface RawChannel {
  id: string;
  name: string;
  type: ChannelType;
}

export class ChannelMaker {
  private readonly inTurn = new InTurn();
  /** When a channel was asked for of which nobody knows yet whether it is there. */
  private readonly unsure = new Map<string, number>();

  constructor(private readonly client: any, private readonly discord: Poster) {}

  /** `isNew`: whether this request made it. One that is there stays as it is. */
  put(server: string, name: string, { topic, category }: ChannelSpec): Promise<{ place: string; isNew: boolean }> {
    if (!NAME.test(name) || name !== name.toLowerCase()) throw new Refusal(400, "the name of a channel has small letters, digits and _, with one - between two words, 100 at most");
    return this.inTurn.run("", server, async () => {
      const key = `${server}/${name}`;
      const there = await this.find(server, name);
      const left = (this.unsure.get(key) ?? 0) + SETTLES_MS - Date.now();
      if (!there && left > 0) throw new Refusal(503, `Discord did not say whether the channel is there. Send it again in ${Math.ceil(left / 1000)} seconds`);
      this.unsure.delete(key);
      if (there) return { place: placeOf(there), isNew: false };
      try {
        const { id } = await this.discord.makeChannel(server, { name, topic, categoryId: category && idOf(category) });
        return { place: placeOf(id), isNew: true };
      } catch (err) {
        if (isMissingPermission(err)) throw new Refusal(502, "the bot does not have the permission Manage Channels in that server");
        if (isRefusal(err)) throw new Refusal(502, reasonOf(err));
        this.unsure.set(key, Date.now());
        throw new Refusal(503, `Discord did not say whether the channel is there. Send it again in ${SETTLES_MS / 1000} seconds: the bot looks for it first`);
      }
    });
  }

  /** Asked of Discord, and not looked up: the bot may not have heard yet of one that was made a moment ago. */
  private async find(server: string, name: string): Promise<string | undefined> {
    const channels = (await this.client.rest.get(Routes.guildChannels(server)).catch(() => {
      throw new Refusal(503, "Discord does not answer");
    })) as RawChannel[];
    return channels.find((one) => one.type === ChannelType.GuildText && one.name === name)?.id;
  }
}
