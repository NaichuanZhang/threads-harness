// A direct message to the operator, for what has no thread to be said in.

import { createLogger } from "../logging/logger.js";
import { getAppConfig } from "../shared/config.js";

const log = createLogger("apps");

/** Whether it arrived. What it says is in /logs otherwise. */
export async function tellOperator(client: any, content: string): Promise<boolean> {
  const { operatorUserId } = getAppConfig().discord;
  try {
    if (!operatorUserId) throw new Error("there is no operator in data/config.json");
    await (await client.users.createDM(operatorUserId)).send({ content, allowedMentions: { parse: [] } });
    return true;
  } catch (err) {
    log.error("The operator could not be told", err, { content });
    return false;
  }
}
