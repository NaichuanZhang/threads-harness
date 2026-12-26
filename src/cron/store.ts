import fs from "node:fs";
import path from "node:path";
import { nanoid } from "nanoid";
import { createLogger } from "../logging/logger.js";
import { DATA_DIR } from "../shared/paths.js";
import type {
  CronJob,
  CronJobCreate,
  CronJobPatch,
  CronRunEntry,
  CronStoreData,
} from "./types.js";

const JOBS_PATH = path.join(DATA_DIR, "cron", "jobs.json");
const JOBS_TMP_PATH = JOBS_PATH + ".tmp";
const RUNS_DIR = path.join(DATA_DIR, "cron", "runs");

const logger = createLogger("cron");

function log(...args: unknown[]): void {
  console.log("[cron-store]", ...args);
}

/** Ensure a loaded job has all required runtime fields. */
function normalizeJob(raw: Partial<CronJob> & { id: string }): CronJob {
  return {
    ...raw,
    enabled: raw.enabled ?? true,
    state: raw.state ?? {},
    createdAt: raw.createdAt ?? Date.now(),
    updatedAt: raw.updatedAt ?? Date.now(),
  } as CronJob;
}

/** Read the jobs file. Throws when it is not a list of jobs, so that it is never taken for an empty one. */
function readJobsFile(): CronJob[] {
  const data: unknown = JSON.parse(fs.readFileSync(JOBS_PATH, "utf-8"));
  const jobs = isObject(data) ? data.jobs : undefined;
  if (!Array.isArray(jobs)) throw new Error('it has no list called "jobs"');
  if (!jobs.every(isObject)) throw new Error('an entry in "jobs" is not an object');
  if (!jobs.every((job) => isObject(job.schedule))) throw new Error('a job in it has no "schedule"');
  return jobs.map((job) => normalizeJob(job as Partial<CronJob> & { id: string }));
}

export class CronStore {
  private jobs: CronJob[] = [];
  /** mtime of jobs.json when we last read or wrote it (ms). */
  private lastMtimeMs = 0;
  /** mtime of the version whose error was reported, so that it is reported once. */
  private reportedMtimeMs: number | undefined;
  /** Why the saved jobs are not known, while jobs.json could not be read since the start. */
  private unreadableReason: string | undefined;
  /** Last state of the jobs removed since the start, in case an older text of jobs.json brings one back. */
  private removedStates = new Map<string, CronJob["state"]>();

  /** Load jobs from disk. Without a file there are none. */
  load(): CronJob[] {
    this.jobs = [];
    this.unreadableReason = undefined;
    this.lastMtimeMs = 0;
    const mtime = this.getFileMtime();
    try {
      this.jobs = readJobsFile();
      this.lastMtimeMs = mtime;
      log(`Loaded ${this.jobs.length} job(s) from disk`);
    } catch (err: unknown) {
      if (isNodeError(err) && err.code === "ENOENT") {
        log("No jobs file found, starting with empty store");
      } else {
        this.unreadableReason = describeReadError(err);
        this.reportOnce(mtime, "jobs.json cannot be read, so no job runs until it is repaired", err);
      }
    }
    return this.jobs;
  }

  /** Why the saved jobs are not known, or undefined when they are. */
  getUnreadableReason(): string | undefined {
    return this.unreadableReason;
  }

  /**
   * Hot-reload: re-read jobs.json only if the file was modified externally
   * since our last read/write. Returns true if new jobs were discovered.
   *
   * This is cheap — just a stat() call most of the time.
   */
  reload(): boolean {
    const currentMtime = this.getFileMtime();
    if (currentMtime === 0) this.unreadableReason = undefined; // deleted
    if (!this.isUnread(currentMtime)) return false;

    let diskJobs: CronJob[];
    try {
      diskJobs = readJobsFile();
    } catch (err) {
      if (this.unreadableReason !== undefined) this.unreadableReason = describeReadError(err);
      this.reportOnce(currentMtime, "jobs.json was changed and cannot be read, so the change is not used", err);
      return false;
    }

    log("jobs.json changed on disk, hot-reloaded");
    this.lastMtimeMs = currentMtime;
    this.unreadableReason = undefined;

    // Build a map of existing in-memory jobs by ID so we can preserve runtime state
    const existingById = new Map(this.jobs.map((j) => [j.id, j]));
    let newJobCount = 0;

    const merged: CronJob[] = diskJobs.map((diskJob) => {
      const existing = existingById.get(diskJob.id);
      if (existing) {
        // Job already known — keep our runtime state, but accept
        // updated config fields (name, schedule, payload, delivery, etc.)
        return {
          ...diskJob,
          state: existing.state, // preserve runtime state
        };
      }
      // New job from disk, or one that is back. What the file says about its
      // runs is out of date then, and would run it a second time.
      newJobCount++;
      const removedState = this.removedStates.get(diskJob.id);
      return removedState ? { ...diskJob, state: { ...removedState } } : diskJob;
    });

    this.jobs = merged;

    if (newJobCount > 0) {
      log(`Hot-reload: discovered ${newJobCount} new job(s)`);
    }
    return newJobCount > 0;
  }

  /**
   * Save current jobs to disk (atomic: write temp file, then rename). A version
   * that somebody else wrote and we did not read is kept next to it.
   */
  save(): void {
    const data: CronStoreData = { version: 1, jobs: this.jobs };
    const dir = path.dirname(JOBS_PATH);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(JOBS_TMP_PATH, JSON.stringify(data, null, 2), "utf-8");
    if (this.isUnread(this.getFileMtime())) this.keepAside();
    fs.renameSync(JOBS_TMP_PATH, JOBS_PATH);
    // Update our mtime so we don't re-read our own write
    this.lastMtimeMs = this.getFileMtime();
  }

  /** Get all jobs (in-memory). */
  getJobs(): CronJob[] {
    return this.jobs;
  }

  /** Get single job by ID. */
  getJob(id: string): CronJob | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  /** Add a new job from CronJobCreate. */
  addJob(input: CronJobCreate): CronJob {
    const now = Date.now();
    const job: CronJob = {
      ...input,
      id: input.id ?? nanoid(),
      state: {},
      createdAt: now,
      updatedAt: now,
    };
    this.jobs.push(job);
    this.save();
    log(`Added job "${job.name}" (${job.id})`);
    return job;
  }

  /** Update existing job with patch. */
  updateJob(id: string, patch: CronJobPatch): CronJob | undefined {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) return undefined;

    Object.assign(job, patch);
    job.updatedAt = Date.now();
    this.save();
    log(`Updated job "${job.name}" (${job.id})`);
    return job;
  }

  /** Update job state (nextRunAtMs, lastRunAtMs, etc.). */
  updateJobState(id: string, state: Partial<CronJob["state"]>): void {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) return;

    if (!job.state) job.state = {};
    Object.assign(job.state, state);
    this.save();
  }

  /** Remove a job by ID. */
  removeJob(id: string): boolean {
    const removed = this.getJob(id);
    if (!removed) return false;

    this.removedStates.set(id, { ...removed.state, nextRunAtMs: undefined, retry: undefined });
    this.jobs = this.jobs.filter((j) => j.id !== id);
    this.save();
    log(`Removed job ${id}`);
    return true;
  }

  /** Append a run entry to the job's JSONL run history. */
  appendRunEntry(entry: CronRunEntry): void {
    fs.mkdirSync(RUNS_DIR, { recursive: true });
    const filePath = path.join(RUNS_DIR, `${entry.jobId}.jsonl`);
    fs.appendFileSync(filePath, JSON.stringify(entry) + "\n", "utf-8");
  }

  /** Get run history for a job (read JSONL, most recent first). */
  getRunHistory(jobId: string, limit?: number): CronRunEntry[] {
    const filePath = path.join(RUNS_DIR, `${jobId}.jsonl`);
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, "utf-8");
    } catch (err: unknown) {
      if (isNodeError(err) && err.code === "ENOENT") {
        return [];
      }
      throw err;
    }

    const entries: CronRunEntry[] = raw
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as CronRunEntry)
      .reverse();

    if (limit !== undefined && limit >= 0) {
      return entries.slice(0, limit);
    }
    return entries;
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /** True when jobs.json is there and is not the version we last read or wrote. */
  private isUnread(mtimeMs: number): boolean {
    return mtimeMs !== 0 && mtimeMs !== this.lastMtimeMs;
  }

  /** Move jobs.json out of the way of a save. */
  private keepAside(): void {
    const name = `jobs.unread-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    fs.renameSync(JOBS_PATH, path.join(path.dirname(JOBS_PATH), name));
    logger.error(`jobs.json was changed by hand and then replaced by a save. The changed version is not used, it is kept as ${name}`);
  }

  private reportOnce(mtimeMs: number, message: string, err: unknown): void {
    if (mtimeMs === this.reportedMtimeMs) return;
    this.reportedMtimeMs = mtimeMs;
    logger.error(message, err);
  }

  /** Get mtime of the jobs file in ms, or 0 if the file doesn't exist. */
  private getFileMtime(): number {
    try {
      return fs.statSync(JOBS_PATH).mtimeMs;
    } catch {
      return 0;
    }
  }
}

/** For people. Leaves out the path that is in the text of a file system error. */
function describeReadError(err: unknown): string {
  if (isNodeError(err) && err.code) return err.code;
  return err instanceof Error ? err.message : String(err);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}
