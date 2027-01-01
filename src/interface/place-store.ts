// What apps keep about their places: the rows, and the copy that the config is read with.
// The rules are in shared/app-places.ts.

import { getDb } from "../db/index.js";
import { createLogger } from "../logging/logger.js";
import { overruled, readKept, rescueKept, type Kept, type KeptBy } from "../shared/app-places.js";
import { getFileConfig, keptByApps, setKept } from "../shared/config.js";

const log = createLogger("apps");

/** Before anything can start an agent, and after each change. */
export function loadKept(): void {
  const rows = getDb().prepare("SELECT app, kept, keep_open FROM app_places ORDER BY app").all() as { app: string; kept: string; keep_open: string }[];
  const unread: string[] = [];
  const all = rows.map(({ app, kept, keep_open: keepOpen }): KeptBy => {
    let stored: unknown;
    try {
      stored = JSON.parse(kept);
      return { app, ...readKept(stored, JSON.parse(keepOpen)) };
    } catch (err) {
      // Nobody gets an agent then, see sdk/agent-setup.ts. What can be told of it stays for the app's next list.
      log.error(`Cannot read which places the app "${app}" keeps. Nobody gets an agent until it says so again, or DELETE /places/${app} on the control socket removes it`, err, { app });
      unread.push(app);
      return { app, ...rescueKept(stored) };
    }
  });
  setKept(all, unread);
}

export function saveKept(app: string, { keepOpen, ...kept }: Kept): void {
  getDb().prepare("INSERT OR REPLACE INTO app_places (app, kept, keep_open, at) VALUES (?, ?, ?, ?)").run(app, JSON.stringify(kept), JSON.stringify(keepOpen), Date.now());
  loadKept();
}

export const keptBy = (app: string): KeptBy | undefined => keptByApps().all.find((one) => one.app === app);

/** As the app and the operator see it, with what the config overrules and `more` that does not work. */
export function viewOf(kept: Kept | undefined, more: readonly object[] = []): object {
  const { places, contexts, answers, keepOpen } = kept ?? { places: [], contexts: {}, answers: {}, keepOpen: [] };
  return { places, contexts, answers, keepOpen, problems: [...(kept ? overruled(getFileConfig(), kept) : []), ...more] };
}

/** What every app keeps, for the operator. */
export function allKept(): object {
  const { all, unread } = keptByApps();
  return Object.fromEntries(all.map((kept) => [kept.app, { ...viewOf(kept), ...(unread.includes(kept.app) ? { unreadable: true } : {}) }]));
}

/** The operator takes back what an app said. Places that it kept apart are like any other then. */
export function forgetPlaces(app: string): boolean {
  const { changes } = getDb().prepare("DELETE FROM app_places WHERE app = ?").run(app);
  loadKept();
  if (changes > 0) log.warn("What an app kept about its places was removed", { app });
  return changes > 0;
}
