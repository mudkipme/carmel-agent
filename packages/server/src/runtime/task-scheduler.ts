import type { AgentTaskOutcome } from "@carmel-agent/shared";
import { and, eq } from "drizzle-orm";
import { db } from "../db/index.ts";
import { agentTasks, agentTaskRuns, collaborations, users } from "../db/schema.ts";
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
  waitingSchedule,
  waitingScheduleRun,
} from "../services/agent-tasks.ts";
import { byId, findOne, updateRows } from "../services/db-helpers.ts";
import { readTaskAgent } from "../services/agent-access.ts";
import { prepareSessionRun } from "../services/session-launch.ts";
import { startDetachedAgentRun, whenRunFinished, type AgentRunInput } from "./agent-runtime.ts";

type TaskRecord = typeof import("../db/schema.ts").agentTasks.$inferSelect;
type TaskResult = { outcome: AgentTaskOutcome; detail?: string };

let timer: ReturnType<typeof setInterval> | undefined;
let ticking = false;
const running = new Set<string>();

function availableSlots() {
  const configured = Number(process.env.CARMEL_AGENT_MAX_CONCURRENT_TASKS);
  return (
    (Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 2) - running.size
  );
}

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
    const capacity = availableSlots();
    if (capacity <= 0) return;

    const fired: Promise<void>[] = [];
    for (const task of readDueTasks(at)) {
      if (fired.length >= capacity) break;
      if (running.has(task.id) || waitingSchedule(task.id)) continue;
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
        const firing = startTask(task, plan.scheduledFor, false).then((start) =>
          "finished" in start ? start.finished : undefined,
        );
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
  if (running.has(task.id) || waitingSchedule(task.id))
    return { outcome: "skipped", detail: "This task is already running." };
  const start = await startTask(task, now(), true);
  if (!("finished" in start)) return start;
  void start.finished.catch((e) => console.warn("Manual schedule run failed:", errorMessage(e)));
  return { outcome: "running", sessionId: start.sessionId };
}

type Firing = Pick<typeof agentTaskRuns.$inferSelect, "taskId" | "manual" | "scheduledFor">;

function recordOutcome({ taskId, manual, scheduledFor }: Firing, { outcome, detail }: TaskResult) {
  const current = byId(agentTasks, taskId);
  if (!current) return;
  if (manual || current.status !== "active" || current.nextRunAt !== scheduledFor) {
    updateTaskAfterRun(taskId, { outcome, error: detail });
    return;
  }
  const next = computeNextRun(scheduleOf(current), Math.max(scheduledFor, now()));
  updateTaskAfterRun(taskId, {
    nextRunAt: next.ok ? next.at : null,
    status: next.ok && next.at === null ? "completed" : undefined,
    outcome,
    error: detail,
  });
}

function finishFiring(firing: Firing & { id: string }, result: TaskResult) {
  db.transaction(() => {
    finishTaskRun(firing.id, result);
    recordOutcome(firing, result);
  });
}

export function endScheduleWait(sessionId: string, result: TaskResult) {
  const run = waitingScheduleRun(sessionId);
  if (run) finishFiring(run, result);
}

export function resumeScheduleRun(input: AgentRunInput) {
  const run = waitingScheduleRun(input.session.id);
  if (!run) return "inactive";
  if (!run.manual && availableSlots() <= 0) return "busy";
  updateRows(agentTaskRuns, { outcome: "running" }, eq(agentTaskRuns.id, run.id));
  running.add(run.taskId);
  void runTurn(run, { ...input, notifyPlatform: run.notifyPlatform ?? undefined }).catch((e) =>
    console.warn("Schedule continuation failed:", errorMessage(e)),
  );
  return "resumed";
}

async function runTurn(firing: Firing & { id: string }, input: AgentRunInput) {
  try {
    let result: TaskResult;
    try {
      result = await whenRunFinished(startDetachedAgentRun(input));
    } catch (error) {
      result = { outcome: "failed", detail: errorMessage(error) };
    }
    const pending = and(
      eq(collaborations.sourceSessionId, input.session.id),
      eq(collaborations.waiting, true),
    );
    if (result.outcome === "succeeded" && findOne(collaborations, pending)) {
      updateRows(agentTaskRuns, { outcome: "waiting" }, eq(agentTaskRuns.id, firing.id));
      return;
    }
    if (result.outcome !== "succeeded") updateRows(collaborations, { waiting: false }, pending);
    finishFiring(firing, result);
  } finally {
    running.delete(firing.taskId);
  }
}

async function startTask(
  task: TaskRecord,
  scheduledFor: number,
  manual: boolean,
): Promise<{ sessionId: string; finished: Promise<void> } | TaskResult> {
  running.add(task.id);
  const startedAt = now();
  const firing = { taskId: task.id, scheduledFor, manual };
  const prepared = await prepareTaskRun(task).catch((e: unknown) => ({ error: errorMessage(e) }));
  if ("error" in prepared) {
    running.delete(task.id);
    const result: TaskResult = { outcome: "failed", detail: prepared.error };
    recordTaskRun({ taskId: task.id, scheduledFor, startedAt, ...result });
    recordOutcome(firing, result);
    return result;
  }
  const sessionId = prepared.input.session.id;
  const id = startTaskRun({ ...firing, startedAt, sessionId, notifyPlatform: task.notifyPlatform });
  return { sessionId, finished: runTurn({ ...firing, id }, prepared.input) };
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
