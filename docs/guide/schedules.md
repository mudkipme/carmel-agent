# Schedules

Schedules run a prompt for you once or on a recurring basis: a reminder tomorrow morning, a weekday summary of your notes, a nightly build check.

Each scheduled run starts in a fresh session with the schedule's prompt, so write prompts that make sense on their own. Results appear in the schedule's run history. Scheduled runs use a separate scheduler and can overlap with [tasks](/guide/tasks) on the same agent.

## Ask in chat

The easiest way to create a schedule is to ask:

> Remind me tomorrow at 9 AM to submit the report.

> Summarize my notes every weekday at 6 PM.

The agent creates an active schedule owned by you, using the current agent, model, and thinking level. It uses your browser's time zone, asks when a time is missing or ambiguous, and confirms only after the schedule is created.

You can also ask it to list, change, pause, resume, or delete your schedules — from the web, from [messaging apps](/guide/messaging-apps), or in [Codemode](/guide/codemode) scripts.

## Create one yourself

Open **Schedules** in the agent navigation and select **New schedule**. Give it a name and a prompt, then choose when it repeats:

| Option                 | Example                                                                           |
| ---------------------- | --------------------------------------------------------------------------------- |
| **Once, at a time**    | An ISO date and time with a time zone, such as `2026-10-01T09:00:00+08:00`.       |
| **Every N minutes**    | `60` for hourly.                                                                  |
| **On a cron schedule** | Minute, hour, day of month, month, weekday — `0 18 * * 1-5` for weekdays at 6 PM. |

Choose a **Time zone** and, optionally, a **Notification destination**.

## Managing schedules

Each schedule shows its next run and last result. From its actions you can run it now, view its run history, edit, pause or resume, or delete it.

![The Schedules page with a weekday digest, a one-time reminder, and a paused weekly roundup](/screenshots/schedules.webp){.screenshot}

- **Run now** starts an extra run and leaves the next scheduled time unchanged. This also works on a paused schedule.
- **Pausing** prevents future runs and keeps the history. It does not interrupt a run in progress.
- **Resuming** calculates the next run from the current time. For an expired or completed one-time schedule, edit the time first, then select **Resume**.
- **Deleting** removes the schedule and its run history. Wait for any active run to finish first. To keep a conversation, open it and select **Move to sessions** before deleting the schedule.

## Waiting for another agent

When a scheduled run asks another agent for a reply, its history shows **Waiting for agent**. The reply continues the same conversation and run, using the notification destination saved when the run started. The wait survives a server restart and frees capacity for other schedules.

The same schedule cannot start again while waiting. A recurring schedule advances to its next future occurrence after the run finishes. **Run now** still leaves the regular timing unchanged. Stopping the collaboration cancels the waiting run.

## Notifications

A schedule does not notify you by default — results stay in its run history. To get a message, connect a [messaging app](/guide/messaging-apps) and choose it as the schedule's **Notification destination**. Describe in the prompt when you want to be notified:

> Check the build. If it failed, send me the failure summary.

The run then sends you a message when the conditions apply. Delivery depends on the agent actually sending the message, so it is not an unconditional copy of every result.

## How schedules run

- The server must be running. Its scheduler checks for due work every 30 seconds. After downtime, one-time runs still fire. Recurring runs more than five minutes late are marked **Missed**.
- Up to `CARMEL_AGENT_MAX_CONCURRENT_TASKS` scheduled runs (default 2) run at once.
- Access to the agent and model is checked when the schedule is created and again each time it fires.
- Scheduled runs cannot create, change, or delete schedules themselves, so a reminder can never reschedule itself.
