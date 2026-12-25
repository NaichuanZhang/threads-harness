// The providers there are. See types.ts for how to add one.

import { claude } from "./claude/index.js";
import type { AgentProvider } from "./types.js";

export const PROVIDERS: readonly AgentProvider[] = [claude];
