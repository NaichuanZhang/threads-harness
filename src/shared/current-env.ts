// The environment with `.env` and the key box as they are now, so a key that is added,
// changed or taken out there counts without a restart. process.env has it as it was when
// the bot started. A key in the box comes first: it was given later, and on purpose.

import { join } from "node:path";
import { botEnvReader } from "../daemon/bot-env.js";
import { keyValues } from "../keys/box.js";
import { PROJECT_ROOT } from "./paths.js";

export const ENV_FILE = process.env.DOTENV_CONFIG_PATH || join(PROJECT_ROOT, ".env");

/** Made when this file is loaded, which is while the bot starts: it has to be the `.env` that process.env came from. */
const withoutBox = botEnvReader(ENV_FILE);

export const currentEnv = (): NodeJS.ProcessEnv => ({ ...withoutBox(), ...keyValues() });
