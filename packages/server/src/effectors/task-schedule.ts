import { z } from "zod";
import { CronExpressionParser } from "cron-parser";
import { errorMessage } from "../errors.ts";

export type TaskScheduleKind = "cron" | "interval" | "once";
export type TaskSchedule = {
  readonly kind: TaskScheduleKind;
  readonly value: string;
  readonly timezone?: string | null;
};
export type NextRun =
  | { readonly ok: true; readonly at: number | null }
  | { readonly ok: false; readonly reason: string };

export const MIN_INTERVAL_MS = 30_000;
export const DEFAULT_MISSED_GRACE_MS = 5 * 60_000;

export function computeNextRun(schedule: TaskSchedule, from: number): NextRun {
  if (schedule.kind === "cron") {
    try {
      const at = CronExpressionParser.parse(schedule.value, {
        tz: schedule.timezone || undefined,
        currentDate: new Date(from),
      })
        .next()
        .getTime();
      return { ok: true, at };
    } catch (error) {
      return { ok: false, reason: errorMessage(error, "Not a valid cron expression.") };
    }
  }
  if (schedule.kind === "interval") {
    const ms = Number(schedule.value);
    if (!Number.isFinite(ms) || ms < MIN_INTERVAL_MS)
      return { ok: false, reason: `Interval must be at least ${MIN_INTERVAL_MS}ms.` };
    return { ok: true, at: from + Math.floor(ms) };
  }
  const at = Date.parse(schedule.value);
  return Number.isNaN(at)
    ? { ok: false, reason: "Not a valid date." }
    : { ok: true, at: at > from ? at : null };
}

export type TaskFiringInput = {
  readonly status: "active" | "paused" | "completed";
  readonly schedule: TaskSchedule;
  readonly nextRunAt: number | null;
  readonly now: number;
  readonly graceMs?: number;
};

export type TaskFiringPlan =
  | { readonly action: "idle" }
  | { readonly action: "fire"; readonly scheduledFor: number; readonly lateMs: number }
  | {
      readonly action: "skip_missed";
      readonly scheduledFor: number;
      readonly nextRunAt: number | null;
    }
  | { readonly action: "complete" }
  | { readonly action: "disable"; readonly reason: string };

export function planTaskFiring(input: TaskFiringInput): TaskFiringPlan {
  if (input.status !== "active") return { action: "idle" };
  if (input.nextRunAt === null) return { action: "complete" };
  if (input.now < input.nextRunAt) return { action: "idle" };
  const lateMs = input.now - input.nextRunAt;
  if (input.schedule.kind !== "once" && lateMs > (input.graceMs ?? DEFAULT_MISSED_GRACE_MS)) {
    const next = computeNextRun(input.schedule, input.now);
    return next.ok
      ? { action: "skip_missed", scheduledFor: input.nextRunAt, nextRunAt: next.at }
      : { action: "disable", reason: next.reason };
  }
  return { action: "fire", scheduledFor: input.nextRunAt, lateMs };
}

export function validateSchedule(
  schedule: TaskSchedule,
  now: number,
): { ok: true; at: number } | { ok: false; reason: string } {
  if (
    schedule.kind === "once" &&
    !z.iso.datetime({ offset: true }).safeParse(schedule.value).success
  )
    return {
      ok: false,
      reason: "Include a time zone in the ISO date and time (Z or a UTC offset).",
    };
  const next = computeNextRun(schedule, now);
  if (!next.ok) return next;
  if (next.at === null) return { ok: false, reason: "That time is in the past." };
  return { ok: true, at: next.at };
}
