export type CronSchedule =
  | { type: "at"; timestamp: number }
  | { type: "every"; intervalMs: number }
  | { type: "cron"; expression: string; tz?: string };

export type CronPayload =
  | { kind: "systemEvent"; text: string }
  | { kind: "agentTurn"; message: string; model?: string };

export type CronDelivery = {
  channelId: string;
  /** Who the job is for: a systemEvent mentions them, an agentTurn runs as them, or as the operator without one. */
  mentionUser?: string;
};

export type CronRunStatus = "ok" | "error" | "skipped";

/** A run that failed on a connection problem and waits for its next try, at `nextRunAtMs`. */
export type CronRetry = {
  /** Tries so far. */
  attempts: number;
  /** No more tries from this time on. */
  untilMs: number;
  /** The next run by the schedule, which the tries do not move. Not set for a one-shot job. */
  regularMs?: number;
};

export type CronJob = {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  deleteAfterRun?: boolean;
  /** Per-job timeout in milliseconds. Overrides the global default (10 min). */
  timeoutMs?: number;
  schedule: CronSchedule;
  payload: CronPayload;
  delivery?: CronDelivery;
  state: {
    nextRunAtMs?: number;
    lastRunAtMs?: number;
    lastRunStatus?: CronRunStatus;
    lastError?: string;
    /** Failures in a row. Connection problems do not count. */
    consecutiveErrors?: number;
    retry?: CronRetry;
  };
  createdAt: number;
  updatedAt: number;
};

export type CronJobCreate = Omit<
  CronJob,
  "id" | "state" | "createdAt" | "updatedAt"
> & {
  id?: string;
};

export type CronJobPatch = Partial<
  Pick<
    CronJob,
    | "name"
    | "description"
    | "enabled"
    | "schedule"
    | "payload"
    | "delivery"
    | "deleteAfterRun"
    | "timeoutMs"
  >
>;

export type CronRunEntry = {
  jobId: string;
  startedAt: number;
  completedAt: number;
  status: CronRunStatus;
  result?: string;
  error?: string;
};

export type CronStoreData = {
  version: 1;
  jobs: CronJob[];
};
