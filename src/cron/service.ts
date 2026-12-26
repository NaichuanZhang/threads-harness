import { Cron } from "croner";
import { describeError, isTemporaryError, MaybeDeliveredError } from "./errors.js";
import { CronStore } from "./store.js";
import type {
  CronJob,
  CronJobCreate,
  CronJobPatch,
  CronRetry,
  CronRunEntry,
} from "./types.js";

function log(...args: unknown[]): void {
  console.log("[cron]", ...args);
}

const MAX_CONSECUTIVE_ERRORS = 3;
const MAX_TIMER_DELAY_MS = 60_000;
const CRON_JOB_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes (default)

/** Wait before trying again after a connection problem. Doubles with every try, up to the maximum. */
const RETRY_FIRST_DELAY_MS = 30_000;
const RETRY_MAX_DELAY_MS = 5 * 60_000;
/** How long a run is tried again, unless the job's next regular run comes first. */
const RETRY_WINDOW_MS = 24 * 60 * 60_000;

/** When to try a run again after a connection problem, or undefined to give up. */
function planRetry(
  previous: CronRetry | undefined,
  regularMs: number | undefined,
): { atMs: number; retry: CronRetry } | undefined {
  const now = Date.now();
  const attempts = (previous?.attempts ?? 0) + 1;
  const untilMs = previous?.untilMs ?? Math.min(now + RETRY_WINDOW_MS, regularMs ?? Infinity);
  const atMs = now + Math.min(RETRY_FIRST_DELAY_MS * 2 ** (attempts - 1), RETRY_MAX_DELAY_MS);
  return atMs < untilMs ? { atMs, retry: { attempts, untilMs, regularMs } } : undefined;
}

/**
 * Wraps a promise with a timeout. Rejects with an error if the promise
 * doesn't resolve within the given milliseconds.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timeout: ${label} exceeded ${ms / 1000}s limit`));
    }, ms);
    promise.then(
      (val) => { clearTimeout(timer); resolve(val); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

/**
 * Identity and delivery target of the job being run, handed to the agent-turn
 * callback so it can find the channel to host the session and name the thread it
 * posts into.
 */
export interface CronAgentTurnContext {
  channelId?: string;
  /** Who it runs as. Unset: the operator. */
  userId?: string;
  jobId: string;
  jobName: string;
}

export class CronService {
  private store: CronStore;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private ticking = false;
  /** Ids of the jobs that are run by hand or being posted, so that no second run starts next to it. */
  private busy = new Set<string>();
  private sendToDiscord:
    | ((channelId: string, text: string, mentionUser?: string) => Promise<void>)
    | null = null;
  private executeAgentTurn:
    | ((
        message: string,
        model?: string,
        context?: CronAgentTurnContext,
      ) => Promise<string>)
    | null = null;
  private checkChannel: ((channelId: string) => Promise<void>) | null = null;
  private adminDmChannelId: string | null = null;

  constructor() {
    this.store = new CronStore();
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  start(): void {
    log("Starting cron service");
    this.store.load();
    this.running = true;

    this.scheduleSavedJobs();
    this.armTimer();
    log(
      `Cron service started with ${this.store.getJobs().length} job(s)`,
    );
  }

  stop(): void {
    log("Stopping cron service");
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Callback setters
  // ---------------------------------------------------------------------------

  setSendToDiscord(
    fn: (
      channelId: string,
      text: string,
      mentionUser?: string,
    ) => Promise<void>,
  ): void {
    this.sendToDiscord = fn;
    log("Discord send callback registered");
  }

  setExecuteAgentTurn(
    fn: (
      message: string,
      model?: string,
      context?: CronAgentTurnContext,
    ) => Promise<string>,
  ): void {
    this.executeAgentTurn = fn;
    log("Agent turn callback registered");
  }

  /**
   * Set the check that a job's channel can be reached. It runs before anything
   * is posted, while trying again is still safe.
   */
  setCheckChannel(fn: (channelId: string) => Promise<void>): void {
    this.checkChannel = fn;
  }

  /**
   * Set the admin's DM channel ID as a fallback delivery target.
   * When a job has no `delivery` configured, output will be sent here.
   */
  setAdminDmChannelId(channelId: string): void {
    this.adminDmChannelId = channelId;
    log(`Admin DM fallback set: ${channelId}`);
  }

  // ---------------------------------------------------------------------------
  // CRUD
  // ---------------------------------------------------------------------------

  /**
   * Why the saved jobs are not known, for people, or undefined when they are.
   * Looks at jobs.json again, so a repaired file counts at once.
   */
  getFileProblem(): string | undefined {
    this.readChangedFile();
    if (this.running) this.armTimer();
    const reason = this.store.getUnreadableReason();
    return reason === undefined
      ? undefined
      : `No scheduled job runs, because \`cron/jobs.json\` in the data folder cannot be read: ${reason}. ` +
        "Repair the file, or delete it to start without jobs.";
  }

  /** Before a change: takes over what is in jobs.json, and throws when that cannot be read. */
  private assertFileRead(): void {
    const problem = this.getFileProblem();
    if (problem) throw new Error(problem);
  }

  add(input: CronJobCreate): CronJob {
    this.assertFileRead();
    const job = this.store.addJob(input);
    const next = this.computeNextRun(job);
    this.setNextRun(job, next);
    log(`Job added: "${job.name}" (${job.id}), next run: ${next ? new Date(next).toISOString() : "none"}`);
    if (this.running) this.armTimer();
    return job;
  }

  update(id: string, patch: CronJobPatch): CronJob | undefined {
    this.assertFileRead();
    const before = this.store.getJob(id);
    const wasEnabled = before?.enabled;
    // A one-shot job that failed is off. A new time means that it should run.
    const isRearmed =
      patch.schedule !== undefined &&
      before?.schedule.type === "at" &&
      before.schedule.timestamp <= Date.now();
    const job = this.store.updateJob(id, isRearmed ? { enabled: true, ...patch } : patch);
    if (!job) return undefined;

    // The tries of a waiting run kept the time of the old schedule.
    if (patch.schedule !== undefined) this.store.updateJobState(id, { retry: undefined });

    // Recompute next run if schedule or enabled changed
    if (patch.schedule !== undefined || job.enabled !== wasEnabled) {
      this.setNextRun(job, job.enabled ? this.computeNextRun(job) : undefined);
    }

    if (this.running) this.armTimer();
    return job;
  }

  remove(id: string): boolean {
    this.assertFileRead();
    const removed = this.store.removeJob(id);
    if (removed && this.running) this.armTimer();
    return removed;
  }

  list(): CronJob[] {
    return this.store.getJobs();
  }

  get(id: string): CronJob | undefined {
    return this.store.getJob(id);
  }

  async forceRun(id: string): Promise<void> {
    const job = this.store.getJob(id);
    if (!job) {
      log(`forceRun: job ${id} not found`);
      return;
    }
    if (this.busy.has(id)) throw new Error("it is already running");

    log(`Force-running job "${job.name}" (${job.id})`);
    this.busy.add(id);
    try {
      await this.executeJob(job, true);
    } finally {
      this.busy.delete(id);
      // The timer passed over this job.
      if (this.running) this.armTimer();
    }
  }

  getRunHistory(jobId: string, limit?: number): CronRunEntry[] {
    return this.store.getRunHistory(jobId, limit);
  }

  // ---------------------------------------------------------------------------
  // Schedule computation
  // ---------------------------------------------------------------------------

  private computeNextRun(job: CronJob): number | undefined {
    const schedule = job.schedule;

    switch (schedule.type) {
      case "at": {
        // One-shot: fire if still in the future
        return schedule.timestamp > Date.now() ? schedule.timestamp : undefined;
      }

      case "every": {
        const { lastRunAtMs, retry } = job.state;
        return retry?.regularMs ?? (lastRunAtMs ?? Date.now()) + schedule.intervalMs;
      }

      case "cron": {
        try {
          const cron = new Cron(schedule.expression, {
            timezone: schedule.tz,
          });
          const next = cron.nextRun();
          return next ? next.getTime() : undefined;
        } catch (err) {
          log(`Error parsing cron expression for job ${job.id}:`, err);
          return undefined;
        }
      }

      default:
        return undefined;
    }
  }

  /** Compute next run times for all enabled jobs, after they were read for the first time. */
  private scheduleSavedJobs(): void {
    for (const job of this.store.getJobs()) {
      if (!job.enabled) continue;
      const next = this.computeNextRun(job);
      if (!this.hasRunWaiting(job, next)) this.setNextRun(job, next);
    }
  }

  /** Hot-reload: pick up any jobs added/changed externally on disk. */
  private readChangedFile(): void {
    const isFirstRead = this.store.getUnreadableReason() !== undefined;
    const hasNewJobs = this.store.reload();
    if (!hasNewJobs) return;
    if (isFirstRead) {
      this.scheduleSavedJobs();
      return;
    }

    // Compute next run times for newly discovered jobs (those without a nextRunAtMs)
    for (const job of this.store.getJobs()) {
      if (!job.enabled || this.busy.has(job.id)) continue;
      if (job.state.nextRunAtMs === undefined) {
        this.setNextRun(job, this.computeNextRun(job));
      }
    }
  }

  /**
   * True when the run time saved before a restart still counts: a run waiting
   * for its next try, or a one-shot job that fell due while the bot was down.
   */
  private hasRunWaiting(job: CronJob, next: number | undefined): boolean {
    const { nextRunAtMs, retry } = job.state;
    if (nextRunAtMs === undefined) return false;
    if (job.schedule.type === "at") return next === undefined;
    return retry !== undefined && Date.now() < retry.untilMs;
  }

  /**
   * Save when a job runs next. A one-shot job that has no run left and did not
   * succeed is switched off, so that it does not look as if it still waits.
   */
  private setNextRun(job: CronJob, nextRunAtMs: number | undefined, retry?: CronRetry): void {
    this.store.updateJobState(job.id, { nextRunAtMs, retry });

    const { lastRunStatus } = job.state;
    const isOver = job.enabled && job.schedule.type === "at" && nextRunAtMs === undefined;
    if (!isOver || lastRunStatus === "ok") return;

    log(`One-shot job "${job.name}" (${job.id}) did not succeed and has no run left, switching it off`);
    if (!lastRunStatus) {
      this.store.updateJobState(job.id, {
        lastRunStatus: "skipped",
        lastError: "its time passed without a completed run; if one was cut off, its message may have arrived",
      });
    }
    this.store.updateJob(job.id, { enabled: false });
  }

  // ---------------------------------------------------------------------------
  // Timer management
  // ---------------------------------------------------------------------------

  private armTimer(): void {
    // Clear any existing timer
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    if (!this.running) return;

    // Find the earliest nextRunAtMs among enabled jobs
    let earliest: number | undefined;
    for (const job of this.store.getJobs()) {
      if (!job.enabled || this.busy.has(job.id)) continue;
      const next = job.state.nextRunAtMs;
      if (next !== undefined && (earliest === undefined || next < earliest)) {
        earliest = next;
      }
    }

    // Without a job that waits it still checks jobs.json for one.
    const delay = Math.max(0, (earliest ?? Infinity) - Date.now());
    const cappedDelay = Math.min(delay, MAX_TIMER_DELAY_MS);

    this.timer = setTimeout(() => this.tick(), cappedDelay);
    if (earliest !== undefined) {
      log(`Timer armed: next check in ${Math.round(cappedDelay / 1000)}s`);
    }
  }

  private async tick(): Promise<void> {
    // Adding or changing a job re-arms the timer, also in the middle of a run.
    // The tick doing that run arms the timer again when it is done.
    if (!this.running || this.ticking) return;

    this.ticking = true;
    try {
      await this.runDueJobs();
    } finally {
      this.ticking = false;
    }

    // Re-arm the timer for the next cycle
    this.armTimer();
  }

  private isDue(job: CronJob | undefined, now: number): boolean {
    if (!job?.enabled || this.busy.has(job.id)) return false;
    const next = job.state.nextRunAtMs;
    return next !== undefined && next <= now;
  }

  private async runDueJobs(): Promise<void> {
    this.readChangedFile();

    const now = Date.now();
    const dueIds = this.store.getJobs().filter((j) => this.isDue(j, now)).map((j) => j.id);

    // Execute due jobs sequentially. Each is looked up again, because it may have
    // been removed, disabled or run by hand while an earlier one was running.
    for (const id of dueIds) {
      const job = this.store.getJob(id);
      if (job && this.isDue(job, now)) await this.executeJob(job);
    }
  }

  // ---------------------------------------------------------------------------
  // Delivery target resolution
  // ---------------------------------------------------------------------------

  /**
   * Resolve the delivery channel for a job.
   * Falls back to admin DM if no delivery is configured.
   */
  resolveDelivery(job: CronJob): { channelId: string; mentionUser?: string } | null {
    if (job.delivery) {
      return job.delivery;
    }
    // Fallback: deliver to admin DM
    if (this.adminDmChannelId) {
      return { channelId: this.adminDmChannelId };
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Job execution
  // ---------------------------------------------------------------------------

  /** The error that keeps a job's channel out of reach, if any. */
  private async findDeliveryProblem(job: CronJob): Promise<unknown> {
    const delivery = this.resolveDelivery(job);
    if (!delivery) return undefined;

    // jobs.json is read without a check, so this can be anything.
    const channelId: unknown = delivery.channelId;
    if (typeof channelId !== "string" || !channelId.trim()) {
      return new Error("delivery.channelId must be a channel id in quotes");
    }

    try {
      await this.checkChannel?.(channelId.trim());
      return undefined;
    } catch (err) {
      return err;
    }
  }

  private async executeJob(job: CronJob, isManual = false): Promise<void> {
    const startedAt = Date.now();
    const problem = await this.findDeliveryProblem(job);
    this.readChangedFile();

    // The check can take a while without a connection. The job may have been
    // removed, disabled or run by hand in the meantime, or the bot is stopping.
    // The run is still saved then, so the next start picks it up.
    if (!isManual && !(this.running && this.isDue(this.store.getJob(job.id), startedAt))) return;

    this.busy.add(job.id);
    try {
      await this.postJob(job, startedAt, problem, isManual);
    } finally {
      this.busy.delete(job.id);
    }
  }

  private async postJob(
    job: CronJob,
    startedAt: number,
    problem: unknown,
    isManual: boolean,
  ): Promise<void> {
    let status: "ok" | "error" = "ok";
    let result: string | undefined;
    let error: string | undefined;
    let isTemporary = false;
    let mayHaveArrived = false;

    // Tries that ended because the machine slept do not count for this one.
    const saved = job.state.retry;
    const previous = saved && startedAt < saved.untilMs ? saved : undefined;

    // Take the run that is due or waits for its next try, also when run by hand.
    // Saved before anything is posted: if the bot stops in the middle, the
    // message may be out already, so the next start must not run it again. The
    // result of an earlier run says nothing about this one.
    const { nextRunAtMs } = job.state;
    const isTaken = nextRunAtMs !== undefined && (saved !== undefined || nextRunAtMs <= Date.now());
    if (isTaken) {
      this.store.updateJobState(job.id, {
        nextRunAtMs: undefined,
        lastRunStatus: undefined,
        lastError: undefined,
      });
    }

    // Use per-job timeout if specified, otherwise fall back to global default
    const timeoutMs = job.timeoutMs ?? CRON_JOB_TIMEOUT_MS;

    try {
      if (problem) throw problem;

      if (job.payload.kind === "systemEvent") {
        // For system events, log the text. Delivery to Discord happens below
        // if a delivery channel is configured.
        log(`[systemEvent] ${job.name}: ${job.payload.text}`);
        result = job.payload.text;
      } else if (job.payload.kind === "agentTurn") {
        if (!this.executeAgentTurn) {
          throw new Error("Agent turn callback not registered");
        }
        log(`[agentTurn] ${job.name}: executing agent turn (timeout: ${timeoutMs / 1000}s)`);
        result = await withTimeout(
          this.executeAgentTurn(
            job.payload.message,
            job.payload.model,
            {
              // The delivery channel is where the job's session lives, so a
              // job without one cannot run at all. Resolving it here keeps that
              // lookup with the caller, which is the only place that has a
              // Discord client.
              channelId: this.resolveDelivery(job)?.channelId,
              userId: this.resolveDelivery(job)?.mentionUser,
              jobId: job.id,
              jobName: job.name,
            },
          ),
          timeoutMs,
          `job "${job.name}"`,
        );
      }

      // Deliver result to Discord — but ONLY for systemEvent jobs.
      // agentTurn jobs handle their own delivery via tools (create_thread,
      // send_message, etc.), so posting the result here would duplicate
      // content outside the thread the agent created.
      if (job.payload.kind !== "agentTurn") {
        const delivery = this.resolveDelivery(job);
        if (delivery && result !== undefined) {
          if (this.sendToDiscord) {
            await this.sendToDiscord(
              delivery.channelId,
              result,
              delivery.mentionUser,
            );
          } else {
            log(`Warning: delivery target available for job ${job.id} but no Discord send callback`);
          }
        } else if (result !== undefined && !delivery) {
          log(`Warning: job ${job.id} produced output but no delivery target and no admin DM fallback`);
        }
      }

      // Update state on success. That saves the file, which may have been
      // changed by hand in the meantime.
      this.readChangedFile();
      this.store.updateJobState(job.id, {
        lastRunAtMs: Date.now(),
        lastRunStatus: "ok",
        lastError: undefined,
        consecutiveErrors: 0,
      });
    } catch (err) {
      status = "error";
      error = describeError(err);
      isTemporary = isTemporaryError(err);
      mayHaveArrived = err instanceof MaybeDeliveredError;
      log(`Error executing job "${job.name}" (${job.id}):`, error);
      this.readChangedFile();

      // A connection problem says nothing about the job.
      const isConnectionProblem = isTemporary || mayHaveArrived;
      const consecutiveErrors = (job.state?.consecutiveErrors ?? 0) + (isConnectionProblem ? 0 : 1);

      this.store.updateJobState(job.id, {
        lastRunAtMs: Date.now(),
        lastRunStatus: "error",
        lastError: error,
        consecutiveErrors,
      });

      // Auto-disable after too many consecutive failures
      if (!isConnectionProblem && consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        log(
          `Job "${job.name}" (${job.id}) disabled after ${consecutiveErrors} consecutive errors`,
        );
        this.store.updateJob(job.id, { enabled: false });
        this.store.updateJobState(job.id, { retry: undefined });
      }
    }

    // Record the run entry
    const completedAt = Date.now();
    this.store.appendRunEntry({
      jobId: job.id,
      startedAt,
      completedAt,
      status,
      result,
      error,
    });

    // For one-shot jobs: remove after successful execution
    if (status === "ok" && job.deleteAfterRun) {
      log(`One-shot job "${job.name}" (${job.id}) completed, removing`);
      this.store.removeJob(job.id);
      return;
    }

    // Recompute next run time (re-fetch job in case state was updated)
    const updatedJob = this.store.getJob(job.id);
    if (!updatedJob?.enabled) return;

    // A manual run that failed does not change what was already waiting, unless
    // the job got a new time during that run. A run that it took along and that
    // may have arrived is over.
    if (isManual && status === "error" && !(isTaken && mayHaveArrived)) {
      if (isTaken && updatedJob.state.nextRunAtMs === undefined) {
        this.store.updateJobState(job.id, { nextRunAtMs });
      }
      return;
    }

    // When the next regular run fell due during this one, tries count for that one now.
    const isOvertaken = saved?.regularMs !== undefined && saved.regularMs <= completedAt;
    if (isOvertaken) this.store.updateJobState(job.id, { retry: undefined });

    const next = this.computeNextRun(updatedJob);
    const again = isTemporary && !isManual ? planRetry(isOvertaken ? undefined : previous, next) : undefined;
    if (again) {
      log(`No connection for "${job.name}" (${job.id}), next try at ${new Date(again.atMs).toISOString()}`);
    }
    this.setNextRun(updatedJob, again?.atMs ?? next, again?.retry);
  }
}
