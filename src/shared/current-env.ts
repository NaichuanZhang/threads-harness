// The environment with `.env` as it is now, so a key that is added, changed or taken out
// there counts without a restart. process.env has it as it was when the bot started.

import { join } from "node:path";
import { botEnvReader } from "../daemon/bot-env.js";
import { PROJECT_ROOT } from "./paths.js";

/** Read when this file is loaded, which is while the bot starts: it has to be the `.env` that process.env came from. */
export const currentEnv = botEnvReader(process.env.DOTENV_CONFIG_PATH || join(PROJECT_ROOT, ".env"));
