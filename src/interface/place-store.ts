// What apps keep about their places: the rows, and the copy that the config is read with.
// The rules are in shared/app-places.ts.

import { getDb } from "../db/index.js";
import { createLogger } from "../logging/logger.js";
import { overruled, readKept, type Kept, type KeptBy } from "../shared/app-places.js";
import { getFileConfig, keptByApps, setKept } from "../shared/config.js";

const log = createLogger("apps");

/** Before anything can start an agent, and after each change. */
export function loadKept(): void {
  const rows = getDb().prepare("SELECT app, kept FROM app_places ORDER BY app").all() as { app: string; kept: string }[];
  let isWhole = true;
  const all = rows.flatMap(({ app, kept }): KeptBy[] => {
    try {
      return [{ app, ...readKept(JSON.parse(kept)) }];
    } catch (err) {
      // Which places it kept apart is not known, so nobody gets an agent: sdk/agent-setup.ts.
      log.error("Cannot read which places an app keeps", err, { app });
      isWhole = false;
      return [];
    }
  });
  setKept(all, isWhole);
}

export function saveKept(app: string, kept: Kept): void {
  getDb().prepare("INSERT OR REPLACE INTO app_places (app, kept, at) VALUES (?, ?, ?)").run(app, JSON.stringify(kept), Date.now());
  loadKept();
}

export const keptBy = (app: string): KeptBy | undefined => keptByApps().all.find((one) => one.app === app);

/** As the app and the operator see it, with what the config overrules. */
export function viewOf(kept: Kept | undefined): object {
  const { places, contexts, answers } = kept ?? { places: [], contexts: {}, answers: {} };
  return { places, contexts, answers, problems: kept ? overruled(getFileConfig(), kept) : [] };
}

/** What every app keeps, for the operator. */
export const allKept = (): object => Object.fromEntries(keptByApps().all.map((kept) => [kept.app, viewOf(kept)]));

/** The operator takes back what an app said. Places that it kept apart are like any other then. */
export function forgetPlaces(app: string): boolean {
  const { changes } = getDb().prepare("DELETE FROM app_places WHERE app = ?").run(app);
  loadKept();
  if (changes > 0) log.warn("What an app kept about its places was removed", { app });
  return changes > 0;
}
