// Tells the owner of an updated install that the web dashboard is gone.
//
// Only an install that still has the dashboard's settings hears about it: a
// warning in the log on every start, and one direct message, ever.

import type { Client } from "discord.js";
import { OLD_VIEW_SETTINGS } from "../browser/view-config.js";
import { getConfig, setConfig } from "../db/index.js";
import { createLogger } from "../logging/logger.js";
import { getAppConfig } from "../shared/config.js";

const log = createLogger("startup");

/** Row in the `config` table: when the message was sent. */
const SENT_KEY = "dashboard_notice_sent_at";

/** What to do with each dashboard setting that is still there. Names only, never values. */
function leftovers(env: NodeJS.ProcessEnv): string[] {
  const renamed = Object.entries(OLD_VIEW_SETTINGS).filter(([, old]) => env[old] !== undefined);
  return [
    ...renamed.map(([name, old]) => (env[name] ? `remove \`${old}\`` : `rename \`${old}\` to \`${name}\``)),
    ...(env.GATEWAY_TOKEN === undefined ? [] : ["remove `GATEWAY_TOKEN`"]),
  ];
}

function noticeText(steps: string[]): string {
  return [
    "**The web dashboard is gone.** Commands replace it:",
    "- `/logs`: recent errors, and with `all:true` everything else",
    "- `/soul`: the personality",
    "- `/config`: settings of a channel",
    "- `/skills`: installed skills",
    "",
    "Your `.env` still has settings from it:",
    ...steps.map((step) => `- ${step}`),
    "",
    "Without the browser tools you can remove all of them. Then restart the bot's service.",
    "If a script or monitor used the dashboard's address, see `docs/configuration.md`. This message comes only once.",
  ].join("\n");
}

/** Never throws: a message that cannot be sent waits for the next start. */
export async function noticeRemovedDashboard(
  client: Pick<Client, "users">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const steps = leftovers(env);
  if (steps.length === 0) return;
  log.warn(`The web dashboard is gone, but its settings are still there: ${steps.join(", ")}.`);
  try {
    if (getConfig(SENT_KEY)) return;
    const { operatorUserId } = getAppConfig().discord;
    if (!operatorUserId) throw new Error("no discord.operatorUserId in data/config.json");
    const operator = await client.users.fetch(operatorUserId);
    await operator.send(noticeText(steps));
    setConfig(SENT_KEY, new Date().toISOString());
  } catch (err) {
    log.warn(`Could not tell the operator that the dashboard is gone, will try again at the next start: ${err instanceof Error ? err.message : String(err)}`);
  }
}
