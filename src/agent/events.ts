// Scheduled events of a server (create_event tool). People sign up for them, and Discord reminds them.

import {
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  GuildScheduledEventRecurrenceRuleFrequency,
  type Client,
} from "discord.js";
import { z } from "zod";
import { needing } from "./discord-errors.js";

const MAX_NAME_CHARS = 100;
const MAX_PLACE_CHARS = 100;
const MAX_DESCRIPTION_CHARS = 1000;
const VOICE_PERMISSIONS = ["Create Events", "View Channel", "Connect"];
const HOUR_MS = 3_600_000;

const time = z.string().datetime({ offset: true, message: "must be a time like 2030-01-31T18:00:00+01:00" });

export const eventSchema = z.object({
  name: z.string().trim().min(1).max(MAX_NAME_CHARS),
  start: time.describe("ISO time with its offset, such as 2030-01-31T18:00:00+01:00"),
  end: time.optional().describe("ISO time with its offset (default: an hour after the start)"),
  location: z.string().trim().min(1).max(MAX_PLACE_CHARS).optional().describe("Where it is: a place or a link"),
  voice_channel_id: z.string().optional().describe("Instead of a location: the voice channel it is in"),
  description: z.string().trim().max(MAX_DESCRIPTION_CHARS).optional(),
  repeat: z.enum(["daily", "weekly"]).optional().describe("Repeats at the same time (default: once)"),
});

type Event = z.infer<typeof eventSchema>;

export async function createEvent(client: Pick<Client, "channels">, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const parsed = eventSchema.safeParse(input);
  if (!parsed.success) {
    return { error: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ") };
  }
  const event = parsed.data;
  const problem = eventProblem(event, Date.now());
  if (problem) return { error: problem };

  const channelId = String(input.channel_id ?? "");
  const channel: any = await client.channels.fetch(channelId);
  if (!channel?.guild) return { error: "Events belong to a server, and this is a direct message" };

  const created: any = await needing(event.voice_channel_id ? VOICE_PERMISSIONS : "Create Events", () => channel.guild.scheduledEvents.create(eventOptions(event)));
  return {
    success: true,
    event_id: created.id,
    // Discord shows the event itself where this link is posted.
    url: `https://discord.com/events/${channel.guild.id}/${created.id}`,
    starts_at: new Date(event.start).toISOString(),
  };
}

function eventProblem(event: Event, now: number): string | null {
  if (!event.location === !event.voice_channel_id) return "Give either a location or a voice_channel_id";
  if (Date.parse(event.start) <= now) return `The start is in the past (it is ${new Date(now).toISOString()} now)`;
  if (event.end && Date.parse(event.end) <= Date.parse(event.start)) return "The end has to come after the start";
  return null;
}

function eventOptions(event: Event) {
  const start = new Date(event.start);
  // One that is not in a voice channel needs an end.
  const end = event.end ? new Date(event.end) : event.location ? new Date(start.getTime() + HOUR_MS) : undefined;
  return {
    name: event.name,
    description: event.description || undefined,
    scheduledStartTime: start,
    scheduledEndTime: end,
    privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
    ...(event.location
      ? { entityType: GuildScheduledEventEntityType.External, entityMetadata: { location: event.location } }
      : { entityType: GuildScheduledEventEntityType.Voice, channel: event.voice_channel_id }),
    ...(event.repeat ? { recurrenceRule: recurrence(event.repeat, start) } : {}),
  };
}

function recurrence(repeat: NonNullable<Event["repeat"]>, startAt: Date) {
  const { Daily, Weekly } = GuildScheduledEventRecurrenceRuleFrequency;
  if (repeat === "daily") return { startAt, frequency: Daily, interval: 1 };
  // Discord counts the days from Monday, and in UTC like the start.
  return { startAt, frequency: Weekly, interval: 1, byWeekday: [(startAt.getUTCDay() + 6) % 7] };
}
