// ---------------------------------------------------------------------------
// Channels that apps ask for, such as one for each customer
//
// A channel is known by its name here: "there shall be one called orders". So an app can say
// it as often as it likes, and after a lost answer the next request finds what was made.
// ---------------------------------------------------------------------------

import { ChannelType, Routes } from "discord.js";
import { z } from "zod";
import { InTurn } from "./in-turn.js";
import { isRefusal, reasonOf } from "./places.js";
import type { Poster } from "./post.js";
import { idOf, placeOf, placeSchema, Refusal } from "./request.js";

/** What Discord makes of a name: small letters, and no spaces. With another one the channel would not be found again. */
const NAME = /^[\p{L}\p{N}_-]{1,100}$/u;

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

  constructor(private readonly client: any, private readonly discord: Poster) {}

  /** `isNew`: whether this request made it. One that is there stays as it is. */
  put(server: string, name: string, { topic, category }: ChannelSpec): Promise<{ place: string; isNew: boolean }> {
    if (!NAME.test(name) || name !== name.toLowerCase()) throw new Refusal(400, "the name of a channel has small letters, digits, - and _ only, 100 at most");
    return this.inTurn.run("", server, async () => {
      const there = await this.find(server, name);
      if (there) return { place: placeOf(there), isNew: false };
      try {
        const { id } = await this.discord.makeChannel(server, { name, topic, categoryId: category && idOf(category) });
        return { place: placeOf(id), isNew: true };
      } catch (err) {
        if (isRefusal(err)) throw new Refusal(502, reasonOf(err));
        throw new Refusal(503, "Discord did not say whether the channel is there. Send it again: the bot looks for it first");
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
