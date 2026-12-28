---
name: scheduled-tasks
description: Create, change, check or delete tasks that repeat or run at a set time, and post to Discord, such as "every morning at 9 post the news here", "remind me on Friday" or "stop the weekly report". Also use it when a scheduled task did not run. Do not use CronCreate, ScheduleWakeup or a background sleep for this: they end with the session.
---

# Scheduled tasks

The bot has a scheduler that survives restarts. A session ends after a while
without messages, and everything it started itself ends with it, so what should
happen later belongs in the scheduler.

- **Once, within 24 hours:** the tool `mcp__discordclaw__schedule_followup`.
- **Repeating, or later than that:** a job, as described here. People can do the same with `/cron`.

## Talk to the scheduler

It answers on `control.sock` in the bot's data folder. That is the folder with
`memory/` in it that your instructions name.

```bash
SOCK=<data folder>/control.sock
curl -s --unix-socket "$SOCK" http://bot/cron | jq '.jobs[] | {id, name, enabled, schedule, state}'
```

Create a job:

```bash
cat > job.json <<'JSON'
{
  "name": "Morning news",
  "schedule": { "type": "cron", "expression": "0 9 * * *", "tz": "Europe/Berlin" },
  "payload": { "kind": "agentTurn", "message": "Find the three most important AI news of the last 24 hours. Post each with one sentence and its link. When there is nothing new, say so in one line." },
  "delivery": { "channelId": "100000000000000001", "mentionUser": "111111111111111111" }
}
JSON
curl -s --unix-socket "$SOCK" -X POST http://bot/cron -H "Content-Type: application/json" -d @job.json
```

Change one with `PUT http://bot/cron/<id>` and only the fields that change, such
as `{"enabled": false}`. But `schedule`, `payload` and `delivery` are each
replaced as a whole, and what you leave out is gone: the job's model, its time
zone, whom it runs as. So take the object from the job and change it there:

```bash
curl -s --unix-socket "$SOCK" http://bot/cron | jq '.jobs[] | select(.id == "<id>") | {payload} | .payload.message = "The new task"' > change.json
curl -s --unix-socket "$SOCK" -X PUT http://bot/cron/<id> -H "Content-Type: application/json" -d @change.json
```

Delete one with `DELETE http://bot/cron/<id>`.

## The fields

| Field | Values |
|---|---|
| `schedule` | `{"type":"cron","expression":"0 9 * * 1-5","tz":"Europe/Berlin"}`, `{"type":"every","intervalMs":3600000}` or `{"type":"at","timestamp":<milliseconds since 1970>}` |
| `payload` | `{"kind":"agentTurn","message":"…"}` starts an agent with that task. `{"kind":"systemEvent","text":"…"}` posts the text as it is, which costs nothing and is enough for a reminder |
| `payload.model` | Optional, for an `agentTurn`: a model id. Without it the job runs on the model set for its channel, or the bot's |
| `delivery.channelId` | A channel: each `agentTurn` opens a new thread there. A thread: it goes on in that thread |
| `delivery.mentionUser` | Always set it, to the user id of whoever asked for the job. An `agentTurn` runs as them, and without it as the operator, who may have more rights. A `systemEvent` mentions them. The id is `current_user_id` in the result of `mcp__discordclaw__get_channel_history` |
| `deleteAfterRun` | `true` removes an `at` job when it has run |

## Do it well

- **Time zone:** always set `tz`. Without it the server's own counts. Ask when you do not know theirs.
- **The task text stands alone.** In a new thread the agent knows nothing of this conversation. Say what to do, where to look, how long the result may be, and what to do when there is nothing to report.
- **Check the answer:** it has the job's `id` and `state.nextRunAtMs`. Tell the person when it runs first, as `<t:SECONDS:F>`, and how to stop it.
- **Look at the list first,** so that you change the old job and do not add a second one.
- **Only what was asked for.** Every `agentTurn` costs money each time. Say so when somebody wants one every few minutes, and offer a longer interval or a script that starts an agent only when there is something to do.

## When a job did not run

Look at its `state`: `lastRunStatus`, `lastError`, `consecutiveErrors`. After
three failures in a row a job is switched off. Repair the cause, then set
`{"enabled": true}`. `/cron run` starts it now.
