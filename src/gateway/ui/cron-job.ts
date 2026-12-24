// Turns the New Job form into the job the API expects. Kept apart from React so it can be tested.

export interface JobForm {
  name: string;
  scheduleType: string;
  schedule: string;
  message: string;
  channelId: string;
}

const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Throws an Error to show in the form when a field cannot be used. */
export function buildCronJob(form: JobForm) {
  const name = form.name.trim();
  const message = form.message.trim();
  const channelId = form.channelId.trim();
  if (!name) throw new Error("Enter a name.");
  if (!message) throw new Error("Enter a message for the agent.");
  if (!/^\d{15,22}$/.test(channelId)) throw new Error("Enter the id of the channel to post in.");
  return {
    name,
    enabled: true,
    schedule: buildSchedule(form.scheduleType, form.schedule.trim()),
    payload: { kind: "agentTurn" as const, message },
    delivery: { channelId },
  };
}

function buildSchedule(type: string, value: string) {
  if (type === "every") {
    const [, amount, unit] = /^(\d+)\s*([smhd])$/i.exec(value) ?? [];
    if (!Number(amount)) throw new Error("Enter an interval such as 30m, 2h or 1d.");
    return { type: "every" as const, intervalMs: Number(amount) * UNIT_MS[unit.toLowerCase()] };
  }
  if (type === "at") {
    const timestamp = new Date(value).getTime();
    if (!(timestamp > Date.now())) throw new Error("Pick a time in the future.");
    return { type: "at" as const, timestamp };
  }
  if (!value) throw new Error("Enter a cron expression such as 0 9 * * *.");
  return { type: "cron" as const, expression: value };
}
