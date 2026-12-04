import { z } from "zod";
import { eq } from "drizzle-orm";
import { timezoneSchema, type AgentThinkingLevel, imPlatformSchema } from "@carmel-agent/shared";
import { db } from "../db/index.ts";
import { users } from "../db/schema.ts";
import type { ToolRegistration } from "../effectors/pi-durable/index.ts";
import {
  createAgentTask,
  deleteAgentTask,
  readAgentTask,
  readAgentTasks,
  updateAgentTask,
} from "../services/agent-tasks.ts";

const scheduleFields = {
  notifyPlatform: imPlatformSchema.optional(),
  name: z.string().trim().min(1),
  prompt: z.string().trim().min(1),
  scheduleKind: z.enum(["once", "cron", "interval"]),
  scheduleValue: z.string().min(1),
  timezone: timezoneSchema.optional(),
};

const scheduleTaskSchema = z
  .object({
    ...scheduleFields,
    notifyPlatform: scheduleFields.notifyPlatform.describe(
      "Save a private IM notification destination for the future run. Include notification conditions in the prompt.",
    ),
    name: scheduleFields.name.describe("Short title."),
    prompt: scheduleFields.prompt.describe(
      "Self-contained instructions run when due, without this conversation. It must deliver the reminder, not schedule it again.",
    ),
    scheduleValue: scheduleFields.scheduleValue.describe(
      "once: ISO 8601 date-time with Z or an explicit UTC offset; cron: cron expression; interval: milliseconds, at least 30000.",
    ),
    timezone: scheduleFields.timezone.describe(
      "IANA time zone for calendar schedules. Defaults to the user's browser time zone.",
    ),
  })
  .strict();

type SchedulingContext = {
  userId: string;
  agentId: string;
  modelRefId: string;
  thinkingLevel: AgentThinkingLevel;
  timezone?: string;
};

const scheduledTaskIdSchema = z.object({ taskId: z.string().min(1) }).strict();
const scheduledTaskPatchSchema = z
  .object(scheduleFields)
  .partial()
  .extend({
    notifyPlatform: imPlatformSchema.nullable().optional(),
    status: z.enum(["active", "paused"]).optional(),
  });
const updateScheduledTaskSchema = scheduledTaskIdSchema.extend({
  patch: scheduledTaskPatchSchema.refine((patch) => Object.keys(patch).length > 0, {
    message: "Provide at least one field to update.",
  }),
});

export function createSchedulingTools(context: SchedulingContext): ToolRegistration[] {
  const user = { id: context.userId, role: "user" as const };
  const tool = <T extends z.ZodType>(
    name: string,
    description: string,
    schema: T,
    execute: (input: z.output<T>) => unknown,
    read = false,
  ): ToolRegistration => ({
    name,
    description,
    parameters: z.toJSONSchema(schema),
    executionMode: "sequential",
    replay: read ? "safe" : "unsafe",
    async execute(args, _api, executionContext) {
      executionContext.abortSignal?.throwIfAborted();
      const result = await execute(schema.parse(args));
      return { output: [{ type: "text", text: JSON.stringify(result) }] };
    },
  });
  return [
    createScheduleTaskTool(context),
    tool(
      "list_scheduled_tasks",
      "List this user's schedules and reminders for this agent, with IDs, instructions, timing, and active/paused status. Use it to find the taskId before changing or deleting one; ask when the target is ambiguous.",
      z.object({}).strict(),
      () => readAgentTasks(user, context.agentId),
      true,
    ),
    tool(
      "update_scheduled_task",
      "Edit a schedule or reminder: timing, instructions, or notification destination, with fields as in schedule_task. Set patch.status to paused to stop future runs, or active to resume. Only provided fields change. Pausing keeps history and does not interrupt a run in progress. Confirm only after success.",
      updateScheduledTaskSchema,
      ({ taskId, patch }) => {
        const current = readAgentTask(user, context.agentId, taskId);
        if (
          patch.scheduleKind !== undefined ||
          patch.scheduleValue !== undefined ||
          patch.timezone !== undefined
        ) {
          const schedule = { ...current, ...patch };
          patch.timezone = schedule.timezone ?? context.timezone;
          if (schedule.scheduleKind === "once") {
            z.iso.datetime({ offset: true }).parse(schedule.scheduleValue);
          }
          if (schedule.scheduleKind === "cron" && !patch.timezone) {
            throw new Error(
              "Ask the user for their time zone before changing a calendar schedule.",
            );
          }
        }
        return updateAgentTask(user, context.agentId, taskId, patch);
      },
    ),
    tool(
      "delete_scheduled_task",
      "Permanently delete a schedule or reminder and its run history, only when the user asks to delete it; to only stop future runs, pause it instead. Fails while a run is in progress. Confirm only after success.",
      scheduledTaskIdSchema,
      async ({ taskId }) => {
        await deleteAgentTask(user, context.agentId, taskId);
        return { taskId, deleted: true };
      },
    ),
  ];
}

/** Identity and model settings come from the run, never from model arguments. */
export function createScheduleTaskTool(context: SchedulingContext): ToolRegistration {
  return {
    name: "schedule_task",
    description:
      "Create a reminder or scheduled task for anything due at a time, after a delay, or repeatedly; never substitute promises, memory saves, or waiting. Use once for a single reminder, cron for calendar recurrence, interval for elapsed-time recurrence. Ask about missing or ambiguous content or timing first. Runs use this agent and the current model; results appear in Tasks history. Confirm only after success, using the returned time, time zone, and destination.",
    parameters: z.toJSONSchema(scheduleTaskSchema),
    executionMode: "sequential",
    // A crash after the database write must not replay the creation.
    replay: "unsafe",
    async execute(args, _api, executionContext) {
      executionContext.abortSignal?.throwIfAborted();
      const input = scheduleTaskSchema.parse(args);
      const timezone = input.timezone ?? context.timezone;
      if (timezone) timezoneSchema.parse(timezone);
      if (input.scheduleKind === "once") {
        z.iso.datetime({ offset: true }).parse(input.scheduleValue);
      }
      if (input.scheduleKind === "cron" && !timezone) {
        throw new Error("Ask the user for their time zone before creating a calendar schedule.");
      }
      const user = db.select().from(users).where(eq(users.id, context.userId)).get();
      if (!user) throw new Error("User not found.");
      const task = createAgentTask(user, context.agentId, {
        ...input,
        timezone,
        modelRefId: context.modelRefId,
        thinkingLevel: context.thinkingLevel,
      });
      const result = {
        task,
        nextRunAt: new Date(task.nextRunAt!).toISOString(),
        delivery: task.notifyPlatform
          ? `The result will appear in Tasks run history. The future run is instructed to notify you via ${task.notifyPlatform} when the prompt's conditions apply.`
          : "The result will appear in this agent's Tasks run history. No push or email notification is sent automatically.",
      };
      return { output: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  };
}

export function buildSchedulingInstructions(timezone?: string, platforms: string[] = []): string {
  return [
    "## Schedules and reminders",
    timezone
      ? `User's browser time zone: ${timezoneSchema.parse(timezone)}; use for local times unless overridden.`
      : "User time zone unknown: ask before interpreting local clock times; do not assume the server's zone.",
    "For relative dates, check the current time with bash if available; otherwise ask the user.",
    platforms.length
      ? `IM destinations: ${platforms.join(", ")}. For requested reminders/alerts, set notifyPlatform to the chosen platform, or ask when several are available. Future runs use send_user_message; delivery may fail independently of execution.`
      : "No proactive IM integration: results are saved in Schedules history; do not promise push/email notifications.",
  ].join("\n");
}
