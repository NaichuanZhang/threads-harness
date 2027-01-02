// ---------------------------------------------------------------------------
// Agent sessions — public surface
//
// Every Discord channel, thread and DM is served by one long-lived session, and
// so is every cron `agentTurn` (see cron-route.ts for where it is keyed). A
// session is the Discord side: queue, relay, footer, subagent board, watchdog.
// The agent behind it comes from src/providers.
//
// Sessions are unrestricted: tool calls are unguarded and the agent inherits
// the full process environment, secrets included.
// ---------------------------------------------------------------------------

export {
  SDK_DIR,
  SDK_WORKSPACE_DIR,
  SdkSession,
  activeSdkChannelIds,
  activeSdkSessionCount,
  activeSdkSessions,
  applySdkKeys,
  applySdkModel,
  applySdkTuning,
  type SdkLiveSession,
  ensureSdkDirs,
  hasLiveSdkSession,
  hasSdkModel,
  isSdkSessionBusy,
  loadSdkSessionId,
  plannedProvider,
  refusedProvider,
  storedProvider,
  storedServer,
  initSdk,
  interruptSdkSession,
  resetSdkSession,
  stopAllSdkSessions,
  stopSdkSession,
  submitToSdkSession,
  sdkSessionChannelIdsUnder,
  interruptSdkSessionsUnder,
  stopSdkSessionsUnder,
  resetSdkSessionScope,
  sweepOrphanSdkProcesses,
  type SdkChannelTarget,
  type SdkIncomingMessage,
  type SdkInterruptResult,
  type ModelSwitch,
} from "./session.js";

export { destinationOf, plannedAgent, routerDecides, type PlannedAgent } from "./destination.js";
export { forkSettings, seedForkNotes, type ForkOrigin } from "./fork.js";
export { pickSdkEnv } from "./env.js";

export { createBridgeMcpServer, BRIDGE_MCP_SERVER_NAME } from "./bridge.js";
export {
  planSdkCronRoute,
  type CronSdkRoute,
  type CronSdkRouteInput,
} from "./cron-route.js";

export {
  SDK_SESSIONS_DIR,
  ensureSdkSessionDir,
  isInsideDir,
  sdkSessionDir,
  sdkSessionInboxDir,
} from "./session-dirs.js";
