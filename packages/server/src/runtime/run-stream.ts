import type { AgentRunEvent, AgentRunEventEnvelope, AgentRunResult } from "@carmel-agent/shared";
import { applyRunProgress, type RunProgress } from "@carmel-agent/shared";
import { INTERRUPTED_DETAIL, type RunAbortReason } from "../effectors/run-outcome.ts";
import { publishUserStateChange } from "../state-changes.ts";

const maxReplayEvents = 1_000;
export type RunEvent = AgentRunEvent;
export type RunSubscriber = {
  enqueue: (envelope: AgentRunEventEnvelope) => boolean;
  close: () => void;
};
export type ActiveAgentRun = {
  runId: string;
  userId: string;
  sessionId: string;
  abort: (reason?: RunAbortReason) => void;
  events: AgentRunEventEnvelope[];
  subscribers: Set<RunSubscriber>;
  nextSequence: number;
  finished: boolean;
  result?: AgentRunResult;
  started: boolean;
  progress: RunProgress;
  finishListeners?: Array<(result: AgentRunResult) => void>;
};

const activeAgentRuns = new Map<string, ActiveAgentRun>();
const activeSessionRuns = new Map<string, string>();
const sessionRunVersions = new Map<string, number>();

const advanceSessionRun = (sessionId: string) =>
  sessionRunVersions.set(sessionId, (sessionRunVersions.get(sessionId) ?? 0) + 1);
const runResultOf = (run: ActiveAgentRun): AgentRunResult =>
  run.result ?? { outcome: "interrupted", detail: INTERRUPTED_DETAIL };

export function createActiveAgentRun(input: {
  runId: string;
  userId: string;
  sessionId: string;
  abort: (reason?: RunAbortReason) => void;
}) {
  const run: ActiveAgentRun = {
    ...input,
    events: [],
    subscribers: new Set(),
    nextSequence: 1,
    finished: false,
    started: false,
    progress: {},
  };
  activeAgentRuns.set(run.runId, run);
  activeSessionRuns.set(run.sessionId, run.runId);
  advanceSessionRun(run.sessionId);
  publishUserStateChange(run.userId, "sessions", "homes", "tasks", "issues");
  return run;
}

export function abortAgentRun(userId: string, runId: string) {
  const run = activeAgentRuns.get(runId);
  if (!run || run.userId !== userId) return false;
  run.abort();
  return true;
}

export function getActiveAgentRunForSession(userId: string, sessionId: string) {
  const summary = getActiveAgentRunForSessionId(sessionId);
  return summary && activeAgentRuns.get(summary.runId)?.userId === userId ? summary : undefined;
}

export function getActiveAgentRunForSessionId(sessionId: string) {
  const runId = activeSessionRuns.get(sessionId);
  const run = runId ? activeAgentRuns.get(runId) : undefined;
  return run && run.sessionId === sessionId
    ? { runId: run.runId, sessionId: run.sessionId, eventCursor: run.nextSequence - 1 }
    : undefined;
}

export const getActiveSessionIdsForUser = (userId: string) =>
  [...activeAgentRuns.values()].filter((r) => r.userId === userId).map((r) => r.sessionId);

export function agentRunSubscription(userId: string, runId: string, afterSequence: number) {
  const run = activeAgentRuns.get(runId);
  if (!run || run.userId !== userId) return { status: 404 as const };
  if (afterSequence > run.nextSequence - 1) return { status: 400 as const };
  if (afterSequence < (run.events[0]?.sequence ?? run.nextSequence) - 1)
    return { status: 409 as const };
  return {
    status: 200 as const,
    subscribe: (sub: RunSubscriber) => subscribeRunEvents(run, afterSequence, sub),
  };
}

export const sessionRunVersion = (sessionId: string) => sessionRunVersions.get(sessionId) ?? 0;

export function sessionRunSnapshot(userId: string, sessionId: string) {
  const runId = activeSessionRuns.get(sessionId);
  const run = runId ? activeAgentRuns.get(runId) : undefined;
  if (!run || run.userId !== userId) return { activeRun: null };
  return {
    activeRun: { runId: run.runId, sessionId, eventCursor: run.nextSequence - 1 },
    runProgress: run.progress,
  };
}

export async function shutdownActiveRuns(timeoutMs = 10_000) {
  if (!activeAgentRuns.size) return;
  for (const run of Array.from(activeAgentRuns.values())) {
    try {
      run.abort("shutdown");
    } catch {}
  }
  const deadline = Date.now() + timeoutMs;
  while (activeAgentRuns.size > 0 && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 100));
}

export function finishAgentRun(run: ActiveAgentRun, result?: AgentRunResult) {
  run.result = result;
  run.finished = true;
  activeAgentRuns.delete(run.runId);
  activeSessionRuns.delete(run.sessionId);
  advanceSessionRun(run.sessionId);
  publishUserStateChange(run.userId, "sessions", "homes", "tasks", "issues");
  for (const sub of run.subscribers) sub.close();
  run.subscribers.clear();
  const listeners = run.finishListeners ?? [];
  run.finishListeners = undefined;
  for (const listener of listeners) {
    try {
      listener(runResultOf(run));
    } catch (error) {
      console.warn("A run finish listener failed:", error);
    }
  }
}

export function onRunFinished(run: ActiveAgentRun, listener: (result: AgentRunResult) => void) {
  if (run.finished) return listener(runResultOf(run));
  (run.finishListeners ??= []).push(listener);
}

export const whenRunFinished = (run: ActiveAgentRun, _pollMs?: number): Promise<AgentRunResult> =>
  new Promise((resolve) => onRunFinished(run, resolve));

export function observeRunEvents(run: ActiveAgentRun, afterSequence = 0) {
  let unsubscribe: (() => void) | undefined;
  return new ReadableStream<AgentRunEventEnvelope>({
    start(controller) {
      unsubscribe = subscribeRunEvents(run, afterSequence, {
        enqueue: (env) => (controller.enqueue(env), true),
        close: () => controller.close(),
      });
    },
    cancel: () => unsubscribe?.(),
  });
}

function subscribeRunEvents(run: ActiveAgentRun, afterSequence: number, subscriber: RunSubscriber) {
  for (const event of run.events)
    if (event.sequence > afterSequence && !subscriber.enqueue(event)) return () => {};
  if (run.finished) subscriber.close();
  else run.subscribers.add(subscriber);
  return () => run.subscribers.delete(subscriber);
}

export function emitRunEvent(run: ActiveAgentRun, event: RunEvent) {
  advanceSessionRun(run.sessionId);
  run.progress = applyRunProgress(run.progress, event);
  if (event.type === "live_update") publishUserStateChange(run.userId, "subtasks");
  const envelope: AgentRunEventEnvelope = { sequence: run.nextSequence++, event };
  run.events.push(envelope);
  if (run.events.length > maxReplayEvents)
    run.events.splice(0, run.events.length - maxReplayEvents);
  for (const sub of run.subscribers) if (!sub.enqueue(envelope)) run.subscribers.delete(sub);
  return run.subscribers.size > 0;
}
