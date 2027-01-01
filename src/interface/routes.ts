// ---------------------------------------------------------------------------
// The interface for apps, on the control socket under /v0/
//
// Every request names its app in a TH-App header. For app authors: docs/interface.md.
// ---------------------------------------------------------------------------

import { ChatRoutes } from "./chat-routes.js";
import type { EventLog } from "./events.js";
import type { OpenThreads } from "./open-threads.js";
import type { Outbox } from "./outbox.js";
import { PlaceRoutes } from "./place-routes.js";
import type { Poster } from "./post.js";
import type { Presses } from "./presses.js";
import { Refusal, type AppReply, type AppRequest } from "./request.js";
import { ServerRoutes } from "./server-routes.js";
import type { ThreadMaker } from "./thread-maker.js";
import { WakeRoutes } from "./wake-routes.js";
import type { WakeService } from "./wake-service.js";

export interface AppServices {
  wakes: WakeService;
  events: EventLog;
  outbox: Outbox;
  presses: Presses;
  threads: ThreadMaker;
  open: OpenThreads;
  discord: Poster;
}

export class AppRoutes {
  private readonly routes: ReadonlyArray<{ handle(request: AppRequest, app: string): Promise<AppReply | undefined> }>;

  constructor(client: any, { wakes, events, outbox, presses, threads, open, discord }: AppServices) {
    this.routes = [new WakeRoutes(client, wakes), new PlaceRoutes(client, discord, open), new ServerRoutes(client, discord), new ChatRoutes(client, events, outbox, presses, threads)];
  }

  async handle(request: AppRequest): Promise<AppReply> {
    try {
      const { app } = request;
      if (!app) throw new Refusal(400, "say which app this is, in a TH-App header");
      for (const each of this.routes) {
        const reply = await each.handle(request, app);
        if (reply) return reply;
      }
      throw new Refusal(404, "route not found");
    } catch (err) {
      if (err instanceof Refusal) return { status: err.status, body: { error: err.message, ...err.more } };
      throw err;
    }
  }
}
