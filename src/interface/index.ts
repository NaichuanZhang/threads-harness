// Everything for apps, and for plugins that wake agents, put together. Made before the bot connects, because the first
// message or command can come at once.

import { setCheckService } from "../bot/plugin-check.js";
import { setWakeService } from "../bot/wakes.js";
import { CheckService } from "../plugins/check-service.js";
import { pruneEvents } from "./event-store.js";
import { EventLog } from "./events.js";
import { pruneAppMessages } from "./message-store.js";
import { Outbox } from "./outbox.js";
import { loadKept } from "./place-store.js";
import { posterFor, type Poster } from "./post.js";
import { Presses, setPresses } from "./presses.js";
import { AppRoutes } from "./routes.js";
import { pruneOpenLists } from "./store.js";
import { WakeService } from "./wake-service.js";

export class AppInterface {
  readonly routes: AppRoutes;
  private readonly wakes: WakeService;
  private readonly checks: CheckService;
  private readonly events: EventLog;
  private readonly presses: Presses;

  constructor(client: any, poster: Poster = posterFor(client)) {
    loadKept();
    this.wakes = new WakeService(client);
    this.checks = new CheckService(client, this.wakes);
    this.wakes.setChecks(this.checks);
    this.events = new EventLog(client);
    const outbox = new Outbox(poster);
    this.presses = new Presses(this.events, outbox);
    this.routes = new AppRoutes(client, { wakes: this.wakes, events: this.events, outbox, presses: this.presses });
    setWakeService(this.wakes);
    setCheckService(this.checks);
    setPresses(this.presses);
    this.events.start();
  }

  /** Once the bot is connected and apps can reach it. */
  startWaking(): void {
    this.wakes.start();
    this.checks.start();
  }

  stop(): void {
    this.checks.stop();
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
