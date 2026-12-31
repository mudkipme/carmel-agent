import type { AgentTaskOutcome } from "@carmel-agent/shared";
import { eq } from "drizzle-orm";
import { db } from "../db/index.ts";
import { agentTasks, users } from "../db/schema.ts";
import { now } from "../db/seed.ts";
import { errorMessage } from "../errors.ts";
import { computeNextRun, planTaskFiring } from "../effectors/task-schedule.ts";
import {
  markInterruptedTaskRuns,
  finishTaskRun,
  readDueTasks,
  recordTaskRun,
  scheduleOf,
  startTaskRun,
  updateTaskAfterRun,
} from "../services/agent-tasks.ts";
import { readTaskAgent } from "../services/agent-access.ts";
import { prepareSessionRun } from "../services/session-launch.ts";
import { startDetachedAgentRun, whenRunFinished, type AgentRunInput } from "./agent-runtime.ts";

type TaskRecord = typeof import("../db/schema.ts").agentTasks.$inferSelect;
type TaskResult = { outcome: AgentTaskOutcome; detail?: string };

let timer: ReturnType<typeof setInterval> | undefined;
let ticking = false;
const running = new Set<string>();

export function startTaskScheduler() {
  if (timer) return;
  markInterruptedTaskRuns();
  timer = setInterval(() => void tick(now(), { waitForRuns: false }), 30_000);
  timer.unref();
}

export function stopTaskScheduler() {
  if (!timer) return;
  clearInterval(timer);
  timer = undefined;
}

export async function tick(at = now(), options: { waitForRuns?: boolean } = {}) {
  if (ticking) return;
  ticking = true;
  const waitForRuns = options.waitForRuns ?? true;
  try {
    const configured = Number(process.env.CARMEL_AGENT_MAX_CONCURRENT_TASKS);
    const capacity =
      (Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 2) - running.size;
    if (capacity <= 0) return;

    const fired: Promise<void>[] = [];
    for (const task of readDueTasks(at)) {
      if (fired.length >= capacity) break;
      if (running.has(task.id)) continue;
      const plan = planTaskFiring({
        status: task.status === "active" ? "active" : "paused",
        schedule: scheduleOf(task),
        nextRunAt: task.nextRunAt,
        now: at,
      });
      if (plan.action === "complete") {
        updateTaskAfterRun(task.id, {
          nextRunAt: null,
          status: "completed",
          outcome: task.lastOutcome ?? "succeeded",
        });
      } else if (plan.action === "disable") {
        recordTaskRun({
          taskId: task.id,
          scheduledFor: task.nextRunAt ?? at,
          startedAt: at,
          outcome: "failed",
          detail: plan.reason,
        });
        updateTaskAfterRun(task.id, {
          nextRunAt: null,
          status: "disabled",
          outcome: "failed",
          error: plan.reason,
        });
      } else if (plan.action === "skip_missed") {
        recordTaskRun({
          taskId: task.id,
          scheduledFor: plan.scheduledFor,
          startedAt: at,
          outcome: "missed",
          detail: "The server was not running when this was due.",
        });
        updateTaskAfterRun(task.id, { nextRunAt: plan.nextRunAt, outcome: "missed" });
      } else if (plan.action === "fire") {
        running.add(task.id);
        const firing = fireTask(task, plan.scheduledFor).finally(() => running.delete(task.id));
        fired.push(firing);
        if (!waitForRuns)
          void firing.catch((e) => console.warn("Scheduled task failed:", errorMessage(e)));
      }
    }
    if (waitForRuns) await Promise.allSettled(fired);
  } catch (error) {
    console.warn("Task scheduler tick failed:", errorMessage(error));
  } finally {
    ticking = false;
  }
}

export async function runTaskNow(
  task: TaskRecord,
): Promise<TaskResult | { outcome: "running"; sessionId: string }> {
  if (running.has(task.id)) return { outcome: "skipped", detail: "This task is already running." };
  running.add(task.id);
  const firing = await startTask(task, now()).catch((error: unknown) => {
    running.delete(task.id);
    throw error;
  });
  const finished = firing.finished
    .then((result) => {
      updateTaskAfterRun(task.id, { outcome: result.outcome, error: result.detail });
      return result;
    })
    .finally(() => running.delete(task.id));
  if (!firing.sessionId) return finished;
  void finished.catch((e) => console.warn("Manual schedule run failed:", errorMessage(e)));
  return { outcome: "running", sessionId: firing.sessionId };
}

async function fireTask(task: TaskRecord, scheduledFor: number) {
  const { outcome, detail } = await (await startTask(task, scheduledFor)).finished;
  const current = db.select().from(agentTasks).where(eq(agentTasks.id, task.id)).get();
  if (!current) return;
  if (current.status !== "active" || current.nextRunAt !== scheduledFor) {
    updateTaskAfterRun(task.id, { outcome, error: detail });
    return;
  }
  const next = computeNextRun(scheduleOf(current), Math.max(scheduledFor, now()));
  updateTaskAfterRun(task.id, {
    nextRunAt: next.ok ? next.at : null,
    status: next.ok && next.at === null ? "completed" : undefined,
    outcome,
    error: detail,
  });
}

async function startTask(
  task: TaskRecord,
  scheduledFor: number,
): Promise<{ sessionId?: string; finished: Promise<TaskResult> }> {
  const startedAt = now();
  const prepared = await prepareTaskRun(task).catch((e: unknown) => ({ error: errorMessage(e) }));
  if ("error" in prepared) {
    const result: TaskResult = { outcome: "failed", detail: prepared.error };
    recordTaskRun({ taskId: task.id, scheduledFor, startedAt, ...result });
    return { finished: Promise.resolve(result) };
  }
  const sessionId = prepared.input.session.id;
  const runId = startTaskRun({ taskId: task.id, scheduledFor, startedAt, sessionId });
  const finished = (async (): Promise<TaskResult> => {
    try {
      return await whenRunFinished(startDetachedAgentRun(prepared.input));
    } catch (error) {
      return { outcome: "failed", detail: errorMessage(error) };
    }
  })().then((result) => {
    finishTaskRun(runId, result);
    return result;
  });
  return { sessionId, finished };
}

async function prepareTaskRun(
  task: TaskRecord,
): Promise<{ input: AgentRunInput } | { error: string }> {
  const owner = db.select().from(users).where(eq(users.id, task.userId)).get();
  const agent = owner ? readTaskAgent(owner, task.agentId) : undefined;
  if (!agent)
    return { error: "The agent this task belongs to is no longer available to its owner." };
  const prepared = await prepareSessionRun({
    agent,
    userId: task.userId,
    modelRefId: task.modelRefId ?? undefined,
    thinkingLevel: task.thinkingLevel ?? undefined,
    session: { title: task.name, taskId: task.id },
  });
  if (!prepared.ok)
    return { error: "The model this task uses is no longer available to its owner." };
  return {
    input: {
      ...prepared.value,
      notifyPlatform: task.notifyPlatform ?? undefined,
      promptInput: { text: task.prompt },
    },
  };
}
