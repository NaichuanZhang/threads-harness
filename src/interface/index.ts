// Everything for apps, put together. Made before the bot connects, because the first
// message or command can come at once.

import { setWakeService } from "../bot/wakes.js";
import { pruneEvents } from "./event-store.js";
import { EventLog } from "./events.js";
import { pruneAppMessages } from "./message-store.js";
import { Outbox } from "./outbox.js";
import { posterFor, type Poster } from "./post.js";
import { Presses, setPresses } from "./presses.js";
import { AppRoutes } from "./routes.js";
import { pruneOpenLists } from "./store.js";
import { WakeService } from "./wake-service.js";

export class AppInterface {
  readonly routes: AppRoutes;
  private readonly wakes: WakeService;
  private readonly events: EventLog;
  private readonly presses: Presses;

  constructor(client: any, poster: Poster = posterFor(client)) {
    this.wakes = new WakeService(client);
    this.events = new EventLog(client);
    const outbox = new Outbox(poster);
    this.presses = new Presses(this.events, outbox);
    this.routes = new AppRoutes(client, { wakes: this.wakes, events: this.events, outbox, presses: this.presses });
    setWakeService(this.wakes);
    setPresses(this.presses);
    this.events.start();
  }

  /** Once the bot is connected and apps can reach it. */
  startWaking(): void {
    this.wakes.start();
  }

  stop(): void {
    this.wakes.stop();
    this.events.stop();
    this.presses.stop();
  }

  prune(): void {
    pruneOpenLists();
    pruneEvents();
    pruneAppMessages();
  }
}
