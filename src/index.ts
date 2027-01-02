import "dotenv/config";

import { initDb } from "./db/index.js";
import {
  initSdk,
  planSdkCronRoute,
  stopAllSdkSessions,
} from "./sdk/index.js";
import { submitUnasked } from "./sdk/unasked-turn.js";
import { expireStalePendingQuestions } from "./agent/questions.js";
import { setCronService } from "./agent/tools.js";
import { initSoul, stopSoulWatcher } from "./soul/soul.js";
import { initMemory, stopMemoryWatcher } from "./memory/memory.js";
import { isMem9Enabled } from "./memory/mem9.js";
import { checkChannel, deliverText } from "./cron/deliver.js";
import { CronService, type CronAgentTurnContext } from "./cron/service.js";
import { SkillService } from "./skills/service.js";
import { createClient, startBot, stopBot } from "./bot/client.js";
import { askOperator, setOfferService } from "./bot/skill-offers.js";
import { endAllCalls } from "./voice/call.js";
import { setCommandsSkillService, setCommandsCronService } from "./bot/commands.js";
import { noticeRemovedDashboard } from "./bot/dashboard-notice.js";
import { guestWarnings } from "./guest/answered-by.js";
import { startControlServer } from "./control/server.js";
import { AppInterface } from "./interface/index.js";
import { browserFeatureEnabled, browserRequested } from "./browser/launch.js";
import { stopSharedMcpServers } from "./sdk/shared-mcp.js";
import { stopAllBrowsers, sweepOrphanBrowserProcesses } from "./browser/manager.js";
import { viewHost, viewPort } from "./browser/view-config.js";
import { startBrowserView } from "./browser/view.js";
import { cleanExpiredSessions } from "./agent/sessions.js";
import { goingDown, setRestartHandler } from "./restart.js";
import { readLeftBehind, recoverMessages } from "./bot/recovery.js";
import { setHealthDiscordClient, setServicesReady } from "./control/health.js";
import { pruneLogs } from "./logging/queries.js";
import { pruneFileEdits } from "./db/file-edits.js";
import { pruneSideSessions } from "./db/side-sessions.js";
import { pruneMessageIndex } from "./db/threads.js";
import { ensureThread } from "./shared/discord-utils.js";
import { createLogger } from "./logging/logger.js";
import { listModels, warmModelCache } from "./shared/models.js";
import { warmServerLists } from "./shared/server-list-refresh.js";
import { compactionReport } from "./sdk/compaction.js";
import { profileReport } from "./sdk/profile-setup.js";
import { describeTranscription } from "./audio/whispercpp-transcribe.js";
import { startupReport } from "./providers/registry.js";
import { accessWarnings } from "./shared/access.js";
import { openFileWarnings } from "./shared/private-files.js";
import { rememberNames } from "./plugins/service.js";
import { serverNotModelNote } from "./shared/local-model.js";
import { getAppConfig } from "./shared/config.js";

// Said about the agent that started the bot, when one did. Not about those that the bot starts.
delete process.env.TH_CONTEXT;
delete process.env.TH_PLACE;

/** What ends the bot. SIGHUP: the terminal was closed. */
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

// Set once the Discord client exists (step 4). The cron agent-turn router needs it.
let discordClient: any = null;

// ---------------------------------------------------------------------------
// Cron agent turns
// ---------------------------------------------------------------------------

/**
 * Run a cron `agentTurn` job on a Claude Agent SDK session.
 *
 * Every agent turn runs on the SDK, in a fresh thread per run (or in the thread
 * itself when delivery already points at one, or in the DM when it points
 * there), which also means every job gets a clean session.
 *
 * Submission is fire-and-forget: the session relays its own output to the
 * channel and the run record just says where it went, so cron history holds
 * neither the job's output nor its real pass/fail. It also means the cron
 * per-job timeout does not bound the work — the turn watchdog
 * (`SDK_TURN_TIMEOUT_MS`) does. A per-job `model` override is honoured, since a
 * fresh thread means a session that has not started yet.
 *
 * There is no second runtime to fall back to, so a job that cannot be routed —
 * no delivery channel to host a session, no Discord client, or a route that
 * throws — fails loudly and is recorded as a failed run.
 */
async function runCronAgentTurn(
  message: string,
  model?: string,
  context?: CronAgentTurnContext,
): Promise<string> {
  if (!discordClient) {
    throw new Error("Discord client not ready; cannot host an SDK session");
  }
  // jobs.json can be edited by hand. The job would run on the main model instead.
  const serverNote = model && serverNotModelNote(model);
  if (serverNote) throw new Error(serverNote);

  // Read the delivery channel from the client cache (no API call) so a job
  // pointed at a thread keeps its session in that thread, and a DM target is
  // recognised as one (it can hold a session but not a thread). An uncached
  // channel is treated as a plain channel, which is what a configured cron
  // delivery target almost always is; `ensureThread` no-ops off-guild anyway.
  const cached: any = context?.channelId
    ? discordClient.channels?.cache?.get(context.channelId)
    : null;
  const cachedIsThread =
    cached && typeof cached.isThread === "function" ? cached.isThread() : false;
  const route = planSdkCronRoute({
    channelId: context?.channelId,
    isThread: cachedIsThread,
    parentId: cachedIsThread ? cached.parentId : null,
    isDM: cached ? cached.isDMBased?.() === true : false,
  });

  if (!route) {
    throw new Error(
      "no delivery channel configured; an agentTurn job needs one to host a session",
    );
  }

  const channel: any =
    cached ?? (await discordClient.channels.fetch(route.sessionChannelId));
  if (!channel) throw new Error(`channel ${route.sessionChannelId} not found`);

  // Cron output is thread-only by policy, and each thread is its own session —
  // so a scheduled job gets a clean session per run.
  const target = route.needsThread
    ? await ensureThread(
        channel,
        context?.jobName ? `cron: ${context.jobName}` : "cron job",
        "cron",
      )
    : channel;

  // Not always the operator: the session refuses an agent this person may not
  // use, whatever changed since they added the job.
  const userId = context?.userId || getAppConfig().discord.operatorUserId || "cron";
  submitUnasked(target, {
    text: message,
    userId,
    userName: "cron",
    scheduled: true,
    channelName: context?.jobName ? `cron:${context.jobName}` : "cron",
    model,
  });
  console.log(
    `[cron] Routed agentTurn "${context?.jobName}" to SDK session ${target.id}`,
  );
  return `Routed to SDK session ${target.id}`;
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log("[discordclaw] Starting...");

  // 0. The local socket for the daemon's health probe, skills and apps. First, because it
  // rejects when another bot already runs on this data folder. That one's questions and
  // browsers would otherwise be taken for leftovers, and both would answer every message.
  const control = await startControlServer();

  // 1. Initialize database
  console.log("[discordclaw] Initializing database...");
  initDb();

  // Any question left pending by the previous process can never be answered
  // into a live agent turn — retire them so stale clicks report cleanly.
  const expiredQuestions = expireStalePendingQuestions();
  if (expiredQuestions > 0) {
    console.log(
      `[discordclaw] Expired ${expiredQuestions} pending ask_user question(s) from previous run`,
    );
  }

  // Warm the model catalog in the background so the first /model autocomplete
  // has real data. Never awaited — must not delay or fail boot.
  console.log("[discordclaw] Warming model catalog...");
  warmModelCache();
  warmServerLists();

  // 2. Load soul + start file watcher
  console.log("[discordclaw] Loading soul...");
  await initSoul();

  // 3. Index memory files
  console.log("[discordclaw] Indexing memory...");
  await initMemory();

  rememberNames();

  // 3.5 Initialize skills
  console.log("[discordclaw] Loading skills...");
  const skillService = new SkillService();
  await skillService.init();

  setCommandsSkillService(skillService);
  setOfferService(skillService);

  // From here to the end of the start, a signal ends the bot like this; then
  // shutdown() takes over.
  const endEarly = () => {
    goingDown();
    void stopAllSdkSessions().finally(() => process.exit(0));
  };
  for (const signal of SIGNALS) process.once(signal, endEarly);

  // 3.65 Initialize the Claude Agent SDK runtime (workspace dirs, orphan sweep)
  try {
    initSdk();
  } catch (err) {
    console.warn("[discordclaw] SDK runtime init failed (non-fatal):", err);
  }
  const orphanBrowsers = sweepOrphanBrowserProcesses();
  if (orphanBrowsers > 0) console.log(`[discordclaw] Killed ${orphanBrowsers} orphaned browser process(es)`);
  if (browserRequested() && !browserFeatureEnabled()) {
    console.warn("[discordclaw] BROWSER_ENABLED is set but no Chromium was found; set BROWSER_BIN or install one");
  }

  // 4. Start Discord bot
  console.log("[discordclaw] Connecting to Discord...");
  const client = createClient();
  discordClient = client;
  // For the programs on this machine that use the bot. Commands come in as soon as it connects,
  // and a /stop has to hold what they say is open. Nobody is woken before startWaking() below.
  const apps = new AppInterface(client);
  // Before it connects: from then on, new messages are in there too.
  const leftBehind = readLeftBehind();
  await startBot(client);
  // Not awaited: it can take a while, and it never throws.
  void recoverMessages(client, leftBehind);

  // 5. Start cron service. Only now, because a job can be due at once (one that
  // fell due while the bot was down, or waits for its next try).
  console.log("[discordclaw] Starting cron service...");
  const cronService = new CronService();
  cronService.setExecuteAgentTurn((message, model, context) =>
    runCronAgentTurn(message, model, context),
  );
  cronService.setCheckChannel((channelId) => checkChannel(client, channelId));
  cronService.setSendToDiscord((channelId, text, mentionUser) =>
    deliverText(client, channelId, text, mentionUser),
  );

  // Wire cron → admin DM fallback
  try {
    const operatorId = getAppConfig().discord.operatorUserId;
    if (!operatorId) throw new Error("no discord.operatorUserId in data/config.json");
    const adminUser = await client.users.fetch(operatorId);
    const dmChannel = await adminUser.createDM();
    cronService.setAdminDmChannelId(dmChannel.id);
    console.log(`[discordclaw] Admin DM fallback channel: ${dmChannel.id}`);
  } catch (err) {
    console.warn("[discordclaw] Could not set up admin DM fallback for cron:", err);
  }

  // Not awaited: a slow or refused message must not hold up the start
  void noticeRemovedDashboard(client);

  cronService.start();
  setCommandsCronService(cronService);
  setCronService(cronService);

  // Set health check references
  setHealthDiscordClient(client);

  // 6. The browser's live view, the only network port this bot opens
  const browserView = browserFeatureEnabled()
    ? startBrowserView({ port: viewPort(), host: viewHost() })
    : null;

  control.serve({
    cronService,
    skillService,
    askForSkill: (request) => askOperator(client, request, "an agent or a program on this machine"),
    apps: {
      async handle(request) {
        await leftBehind.looked; // an app reacts and replies as the bot
        return apps.routes.handle(request);
      },
    },
  });
  apps.startWaking();

  // Mark services as ready for health check
  setServicesReady(true);

  // 7. Hourly housekeeping: expired sessions and old log rows
  const SESSION_CLEANUP_INTERVAL = 60 * 60 * 1000;
  const cleanupInterval = setInterval(() => {
    try {
      cleanExpiredSessions();
    } catch (err) {
      console.error("[discordclaw] Session cleanup error:", err);
    }
    try {
      pruneLogs();
      pruneFileEdits();
      pruneSideSessions();
      pruneMessageIndex();
      apps.prune();
    } catch (err) {
      console.error("[discordclaw] Log cleanup error:", err);
    }
  }, SESSION_CLEANUP_INTERVAL);

  // 8. Log startup summary
  const guilds = client.guilds.cache;
  const cronJobs = cronService.list();
  const mem9Ready = isMem9Enabled();
  const browserStatus = !browserView
    ? "off"
    : (await browserView.started)
      ? "on"
      : "on, but the live view is not running (see /logs)";
  const config = getAppConfig();
  const providers = startupReport();
  const warnings = [
    ...providers.warnings,
    ...accessWarnings(config),
    ...guestWarnings(config.discord),
    ...openFileWarnings(),
  ];
  for (const warning of warnings) console.warn(`[discordclaw] ${warning}`);
  for (const problem of profileReport()) createLogger("sdk").error("Nobody gets an answer in the places of a profile", problem);
  console.log("[discordclaw] ========================================");
  console.log(`[discordclaw] Bot online as ${client.user?.tag}`);
  for (const summary of providers.summaries) console.log(`[discordclaw] ${summary}`);
  console.log(`[discordclaw] Guilds: ${guilds.size}`);
  console.log(`[discordclaw] Cron jobs: ${cronJobs.length}`);
  console.log(`[discordclaw] Skills: ${skillService.list().length}`);
  console.log(`[discordclaw] mem9: ${mem9Ready ? "enabled (cloud memory)" : "disabled (local only)"}`);
  console.log(`[discordclaw] Browser: ${browserStatus}`);
  console.log(`[discordclaw] Voice messages: ${await describeTranscription()}`);
  console.log("[discordclaw] ========================================");
  // The sizes of the models come from their providers, which the start does not wait for.
  void listModels()
    .then(() => {
      const { summaries, warnings } = compactionReport();
      for (const summary of summaries) console.log(`[discordclaw] ${summary}`);
      for (const warning of warnings) createLogger("sdk").warn(warning);
    })
    .catch((err: unknown) => createLogger("sdk").error("Could not say when conversations are summarised", err));

  // ---------------------------------------------------------------------------
  // Graceful shutdown
  // ---------------------------------------------------------------------------

  let stopping = false;

  async function shutdown(signal: string): Promise<void> {
    if (stopping) return; // closing a terminal can signal us more than once
    stopping = true;
    goingDown(); // SIGHUP: initSdk() does it for the other two
    // Its output is gone too, and a failed log line must not cut this short.
    for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
    console.log(`\n[discordclaw] Received ${signal}, shutting down...`);

    // Stop periodic cleanup
    clearInterval(cleanupInterval);

    // Stop cron and the apps first (prevents new work from starting)
    cronService.stop();
    apps.stop();

    // Stop file watchers
    stopSoulWatcher();
    stopMemoryWatcher();
    setOfferService(undefined);
    skillService.stop();
    endAllCalls();

    // initSdk() does this for SIGINT and SIGTERM only
    void stopAllSdkSessions();

    // Kill headless browsers (and their profiles) before their live view goes
    await stopAllBrowsers().catch(() => 0);
    await Promise.all([stopSharedMcpServers(), apps.stopServices()]); // each can take seconds, and the watchdog waits ten

    // Close live view and control socket
    browserView?.close();
    control.close();

    // Disconnect Discord
    await stopBot(client);

    console.log("[discordclaw] Shutdown complete");
    process.exit(0);
  }

  for (const signal of SIGNALS) {
    process.on(signal, () => shutdown(signal));
    process.off(signal, endEarly);
  }

  // Wire restart: graceful shutdown → exit 100 (daemon handles deploy + restart)
  setRestartHandler(() => {
    console.log("[discordclaw] Restart requested — signaling daemon (exit 100)...");
    (async () => {
      clearInterval(cleanupInterval);
      cronService.stop();
      apps.stop();
      stopSoulWatcher();
      stopMemoryWatcher();
      setOfferService(undefined);
      skillService.stop();
      endAllCalls();
      await stopAllBrowsers().catch(() => 0);
      await Promise.all([stopSharedMcpServers(), apps.stopServices()]);
      browserView?.close();
      control.close();
      // process.exit() runs neither SIGTERM nor beforeExit, so the session
      // teardown hooks never fire — without this, every SDK child is orphaned
      // until the next boot's sweep.
      const stoppedSessions = await stopAllSdkSessions();
      if (stoppedSessions > 0) {
        console.log(`[discordclaw] Stopped ${stoppedSessions} SDK session(s)`);
      }
      await stopBot(client);

      process.exit(100);
    })();
  });
}

// ---------------------------------------------------------------------------
// Crash handlers — ensure unhandled errors produce a clean exit for the daemon
// ---------------------------------------------------------------------------
process.on("uncaughtException", (err) => {
  console.error("[discordclaw] Uncaught exception:", err);
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  console.error("[discordclaw] Unhandled rejection:", reason);
  process.exit(1);
});

main().catch((err) => {
  console.error("[discordclaw] Fatal error:", err);
  process.exit(1);
});
