import type {
  AgentTask,
  AgentTaskOutcome,
  AgentTaskRun,
  ImPlatform,
  UserRole,
} from "@carmel-agent/shared";
import { and, desc, eq, inArray, lte } from "drizzle-orm";
import { db } from "../db/index.ts";
import { agentTaskRuns as R, agentTasks as T, sessions } from "../db/schema.ts";
import { id, now } from "../db/seed.ts";
import { INTERRUPTED_DETAIL } from "../effectors/run-outcome.ts";
import { validateSchedule, type TaskSchedule } from "../effectors/task-schedule.ts";
import { HttpError } from "../errors.ts";
import { listImDeliveries, resolveNotificationIntegration } from "../im/service.ts";
import { readActiveRunLeaseForSession } from "./active-run-lease.ts";
import { readTaskAgent, readUsableModelRef, readVisibleAgent } from "./agent-access.ts";
import {
  byId,
  columnValues,
  deleteRows,
  findAll,
  findOne,
  insertRow,
  updateRows,
} from "./db-helpers.ts";
import { deletePiSession } from "./pi-session-storage.ts";

type TaskRecord = typeof T.$inferSelect;
type Actor = { id: string; role: UserRole };

export type AgentTaskDraft = {
  notifyPlatform?: ImPlatform | null;
  name: string;
  prompt: string;
  modelRefId?: string;
  thinkingLevel?: AgentTask["thinkingLevel"];
  scheduleKind: AgentTask["scheduleKind"];
  scheduleValue: string;
  timezone?: string;
  status?: "active" | "paused";
};

function assertAgentVisible(user: Actor, agentId: string) {
  if (!readTaskAgent(user, agentId)) throw new HttpError("Agent not found.", 404);
}

function assertTaskRefs(userId: string, agentId: string, refs: Partial<AgentTaskDraft>) {
  if (refs.modelRefId && !readUsableModelRef(userId, refs.modelRefId))
    throw new HttpError("Model not found.", 404);
  if (!refs.notifyPlatform) return;
  try {
    resolveNotificationIntegration(userId, agentId, refs.notifyPlatform);
  } catch (error) {
    if (error instanceof HttpError) throw new HttpError(error.message, 400);
    throw error;
  }
}

function nextArmedRun(schedule: TaskSchedule, at: number) {
  const next = validateSchedule(schedule, at);
  if (!next.ok) throw new HttpError(next.reason, 400);
  return next.at;
}

const taskColumns = (s: Omit<AgentTaskDraft, "status"> | TaskRecord) => ({
  name: s.name,
  prompt: s.prompt,
  modelRefId: s.modelRefId ?? null,
  thinkingLevel: s.thinkingLevel ?? null,
  scheduleKind: s.scheduleKind,
  scheduleValue: s.scheduleValue,
  timezone: s.timezone ?? null,
  notifyPlatform: s.notifyPlatform ?? null,
});

const stripNulls = <Row extends Record<string, unknown>>(row: Row) =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === null ? undefined : v])) as {
    [K in keyof Row]: null extends Row[K] ? Exclude<Row[K], null> | undefined : Row[K];
  };

export const scheduleOf = (t: {
  scheduleKind: AgentTask["scheduleKind"];
  scheduleValue: string;
  timezone?: string | null;
}): TaskSchedule => ({
  kind: t.scheduleKind,
  value: t.scheduleValue,
  timezone: t.timezone ?? null,
});

export function readAgentTasks(user: Actor, agentId: string): AgentTask[] {
  assertAgentVisible(user, agentId);
  return findAll(T, eq(T.agentId, agentId))
    .filter((r) => user.role === "admin" || r.userId === user.id)
    .map((r) => stripNulls(r) as AgentTask);
}

export function readAgentTask(user: Actor, agentId: string, taskId: string): TaskRecord {
  assertAgentVisible(user, agentId);
  const row = byId(T, taskId);
  if (!row || row.agentId !== agentId || (user.role !== "admin" && row.userId !== user.id))
    throw new HttpError("Task not found.", 404);
  return row;
}

export function createAgentTask(user: Actor, agentId: string, draft: AgentTaskDraft): AgentTask {
  assertAgentVisible(user, agentId);
  assertTaskRefs(user.id, agentId, draft);
  const ts = now();
  const row: TaskRecord = {
    id: id("agent_task"),
    agentId,
    userId: user.id,
    ...taskColumns(draft),
    status: draft.status ?? "active",
    nextRunAt: nextArmedRun(scheduleOf(draft), ts),
    lastRunAt: null,
    lastOutcome: null,
    lastError: null,
    createdAt: ts,
    updatedAt: ts,
  };
  insertRow(T, row);
  return stripNulls(row);
}

export function updateAgentTask(
  user: Actor,
  agentId: string,
  taskId: string,
  patch: Partial<AgentTaskDraft>,
): AgentTask {
  const current = readAgentTask(user, agentId, taskId);
  assertTaskRefs(current.userId, agentId, patch);
  const ts = now();
  const merged = {
    ...current,
    ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
  } as TaskRecord;
  const scheduleChanged =
    merged.scheduleKind !== current.scheduleKind ||
    merged.scheduleValue !== current.scheduleValue ||
    (merged.timezone ?? null) !== (current.timezone ?? null);
  const resumed = patch.status === "active" && current.status !== "active";
  const row: TaskRecord = {
    ...current,
    ...taskColumns(merged),
    status:
      patch.status ??
      (scheduleChanged && current.status === "completed" ? "paused" : current.status),
    nextRunAt:
      scheduleChanged || resumed ? nextArmedRun(scheduleOf(merged), ts) : current.nextRunAt,
    updatedAt: ts,
  };
  updateRows(T, row, eq(T.id, taskId));
  return stripNulls(row);
}

function deleteTaskRows(taskIds: string[]) {
  if (!taskIds.length) return;
  deleteRows(R, inArray(R.taskId, taskIds));
  deleteRows(T, inArray(T.id, taskIds));
}

export async function deleteAgentTask(user: Actor, agentId: string, taskId: string) {
  const task = readAgentTask(user, agentId, taskId);
  const runSessions = findAll(sessions, eq(sessions.taskId, task.id));
  if (waitingSchedule(taskId) || runSessions.some((s) => readActiveRunLeaseForSession(s.id)))
    throw new HttpError("This task has a run in progress. Try again once it finishes.", 409);
  deleteTaskRows([task.id]);
  for (const session of runSessions) {
    await deletePiSession(session);
    deleteRows(sessions, eq(sessions.id, session.id));
  }
}

export const deleteAgentTasksForAgent = (agentId: string) =>
  deleteTaskRows(columnValues(T, T.id, eq(T.agentId, agentId)));

export function readTaskRuns(
  user: Actor,
  agentId: string,
  taskId: string,
  limit = 50,
): AgentTaskRun[] {
  const task = readAgentTask(user, agentId, taskId);
  return db
    .select()
    .from(R)
    .where(eq(R.taskId, taskId))
    .orderBy(desc(R.startedAt))
    .limit(limit)
    .all()
    .map(({ manual: _manual, notifyPlatform: _platform, ...row }) => ({
      ...stripNulls(row),
      deliveries:
        row.sessionId && readVisibleAgent(task.userId, task.agentId)
          ? listImDeliveries(task.userId, task.agentId, row.sessionId)
          : [],
    }));
}

export const readDueTasks = (at: number): TaskRecord[] =>
  findAll(T, and(eq(T.status, "active"), lte(T.nextRunAt, at)), T.nextRunAt);

export const waitingSchedule = (taskId: string) =>
  findOne(R, and(eq(R.taskId, taskId), eq(R.outcome, "waiting")));

export const waitingScheduleRun = (sessionId: string) =>
  findOne(R, and(eq(R.sessionId, sessionId), eq(R.outcome, "waiting")));

function insertTaskRun(values: Omit<typeof R.$inferInsert, "id">) {
  const runId = id("agent_task_run");
  insertRow(R, { id: runId, ...values });
  return runId;
}

export const recordTaskRun = (input: {
  taskId: string;
  scheduledFor: number;
  startedAt: number;
  outcome: AgentTaskOutcome;
  detail?: string;
}) => insertTaskRun({ ...input, finishedAt: now(), detail: input.detail ?? null, sessionId: null });

export const startTaskRun = (input: {
  taskId: string;
  scheduledFor: number;
  startedAt: number;
  sessionId: string;
  manual: boolean;
  notifyPlatform: ImPlatform | null;
}) => insertTaskRun({ ...input, finishedAt: null, outcome: "running", detail: null });

export const finishTaskRun = (
  runId: string,
  result: { outcome: AgentTaskOutcome; detail?: string },
) =>
  updateRows(
    R,
    { finishedAt: now(), outcome: result.outcome, detail: result.detail ?? null },
    eq(R.id, runId),
  );

export const markInterruptedTaskRuns = () =>
  updateRows(
    R,
    { finishedAt: now(), outcome: "interrupted", detail: INTERRUPTED_DETAIL },
    eq(R.outcome, "running"),
  );

export function updateTaskAfterRun(
  taskId: string,
  patch: {
    nextRunAt?: number | null;
    status?: TaskRecord["status"];
    outcome: AgentTaskOutcome;
    error?: string | null;
  },
) {
  const ts = now();
  updateRows(
    T,
    {
      nextRunAt: patch.nextRunAt,
      ...(patch.status ? { status: patch.status } : {}),
      lastRunAt: ts,
      lastOutcome: patch.outcome,
      lastError: patch.error ?? null,
      updatedAt: ts,
    },
    eq(T.id, taskId),
  );
}
