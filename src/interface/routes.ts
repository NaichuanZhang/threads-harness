// ---------------------------------------------------------------------------
// The interface for apps, on the control socket under /v0/
//
// Every request names its app in a TH-App header. For app authors: docs/interface.md.
// ---------------------------------------------------------------------------

import { ChatRoutes } from "./chat-routes.js";
import type { EventLog } from "./events.js";
import type { Outbox } from "./outbox.js";
import { PlaceRoutes } from "./place-routes.js";
import type { Presses } from "./presses.js";
import { Refusal, type AppReply, type AppRequest } from "./request.js";
import { WakeRoutes } from "./wake-routes.js";
import type { WakeService } from "./wake-service.js";

export interface AppServices {
  wakes: WakeService;
  events: EventLog;
  outbox: Outbox;
  presses: Presses;
}

export class AppRoutes {
  private readonly routes: ReadonlyArray<{ handle(request: AppRequest, app: string): Promise<AppReply | undefined> }>;

  constructor(client: any, { wakes, events, outbox, presses }: AppServices) {
    this.routes = [new WakeRoutes(client, wakes), new PlaceRoutes(client), new ChatRoutes(client, events, outbox, presses)];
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
