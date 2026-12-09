import { z } from "zod";
import { and, asc, desc, eq, gte } from "drizzle-orm";
import { InboxDoc, type SubmissionId } from "@earendil-works/pi-durable";
import type {
  AgentRunResult,
  Issue,
  IssueCreateCommand,
  IssueDetail,
  IssuePatchCommand,
  IssueRunCommand,
  IssueVerdict,
} from "@carmel-agent/shared";
import { assertReceiverAccess, cancelSourceCollaborations } from "../collaborations/access.ts";
import { db } from "../db/index.ts";
import { imIntegrations, imOutbox } from "../db/im-schema.ts";
import { collaborations, issueAttempts, issueNotes, issues, sessions } from "../db/schema.ts";
import { id, now } from "../db/seed.ts";
import { BACKGROUND_CONTEXT } from "../effectors/pi-durable/index.ts";
import { HttpError, errorMessage } from "../errors.ts";
import {
  startDetachedAgentRun,
  steerAgentRun,
  type SessionRunAddons,
} from "../runtime/agent-runtime.ts";
import { readHelpers } from "../runtime/helpers.ts";
import {
  abortAgentRun,
  getActiveAgentRunForSessionId,
  onRunFinished,
} from "../runtime/run-stream.ts";
import { readVisibleAgent } from "../services/agent-access.ts";
import { publishHomeEvent } from "../services/home-events.ts";
import { NO_PROVIDER_AUTH_MESSAGE, resolveRunModel } from "../services/model-context.ts";
import { deletePiSession, withPiSession } from "../services/pi-session-storage.ts";
import { insertSession } from "../services/session-launch.ts";
import { startWakeLoop, type WakeLoop } from "../wake-loop.ts";
import { captureIssueWorkspace, compareIssueWorkspace } from "./results.ts";

type IssueRecord = typeof issues.$inferSelect;
const reportTaskSchema = z
  .object({
    state: z.enum(["done", "needs_input", "blocked", "waiting"]),
    summary: z.string().trim().min(1),
    evidence: z
      .string()
      .describe("Checks performed, results, artifacts, and any remaining uncertainty."),
  })
  .strict();

const VERDICT_OUTCOME: Record<IssueVerdict, { status: IssueRecord["status"]; label: string }> = {
  done: { status: "in_review", label: "Ready for review" },
  waiting: { status: "waiting", label: "Waiting for agent" },
  needs_input: { status: "needs_input", label: "Needs input" },
  blocked: { status: "blocked", label: "Blocked" },
};

const patchIssue = (issueId: string, patch: Partial<typeof issues.$inferInsert>) =>
  db.update(issues).set(patch).where(eq(issues.id, issueId)).run();
const patchAttempt = (attemptId: string, patch: Partial<typeof issueAttempts.$inferInsert>) =>
  db.update(issueAttempts).set(patch).where(eq(issueAttempts.id, attemptId)).run();
const queuedNotes = (issueId: string) =>
  db
    .select()
    .from(issueNotes)
    .where(and(eq(issueNotes.issueId, issueId), eq(issueNotes.delivery, "queued")))
    .all();
const closed = (issue: IssueRecord) => issue.status === "done" || issue.status === "cancelled";

function mutateIssue(
  userId: string,
  agentId: string,
  issueId: string,
  mutate: (current: IssueRecord) => {
    patch?: Partial<typeof issues.$inferInsert>;
    event?: string;
    eventKind?: "note" | "action" | "result";
    after?: () => void;
  },
  idle = false,
): IssueDetail {
  const current = readIssue(userId, agentId, issueId);
  if (idle) requireIdle(current);
  const { patch, event, eventKind, after } = mutate(current);
  db.transaction(() => {
    if (patch) patchIssue(issueId, { ...patch, updatedAt: now() });
    if (!after && event) addEvent(issueId, event, eventKind);
  });
  if (after) {
    after();
    if (event) addEvent(issueId, event, eventKind);
  }
  return readIssueView(userId, agentId, issueId);
}

export function readIssues(userId: string, agentId: string): Issue[] {
  assertAgentVisible(userId, agentId);
  return db
    .select()
    .from(issues)
    .where(and(eq(issues.agentId, agentId), eq(issues.userId, userId)))
    .orderBy(desc(issues.updatedAt))
    .all()
    .map(serializeIssue);
}

export function readIssue(userId: string, agentId: string, issueId: string): IssueRecord {
  assertAgentVisible(userId, agentId);
  const row = db.select().from(issues).where(eq(issues.id, issueId)).get();
  if (!row || row.agentId !== agentId || row.userId !== userId)
    throw new HttpError("Issue not found.", 404);
  return row;
}

export function readIssueView(userId: string, agentId: string, issueId: string): IssueDetail {
  const issue = readIssue(userId, agentId, issueId),
    canReadFiles = assertAgentVisible(userId, agentId).permissions.read;
  return {
    ...serializeIssue(issue),
    attempts: db
      .select()
      .from(issueAttempts)
      .where(eq(issueAttempts.issueId, issueId))
      .orderBy(desc(issueAttempts.createdAt))
      .all()
      .map((a) =>
        canReadFiles || !a.snapshot
          ? a
          : {
              ...a,
              snapshot: {
                files: [],
                capturedAt: a.snapshot.capturedAt,
                warning: "File review requires the agent's read permission.",
              },
            },
      ),
    notes: db
      .select()
      .from(issueNotes)
      .where(eq(issueNotes.issueId, issueId))
      .orderBy(asc(issueNotes.createdAt))
      .all(),
  };
}

export function createIssue(
  userId: string,
  agentId: string,
  draft: IssueCreateCommand,
): IssueDetail {
  assertAgentVisible(userId, agentId);
  const issueId = id("issue"),
    { queue, status, ...fields } = draft,
    timestamp = now();
  db.insert(issues)
    .values({
      ...fields,
      id: issueId,
      agentId,
      userId,
      sessionId: "",
      status: status ?? "backlog",
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    .run();
  addEvent(issueId, "Issue created.");
  if (queue) {
    enqueueIssue(userId, agentId, issueId, {});
    wakeQueue(agentId);
  }
  return readIssueView(userId, agentId, issueId);
}

export const addIssueNote = (
  userId: string,
  agentId: string,
  issueId: string,
  body: string,
): IssueDetail =>
  mutateIssue(userId, agentId, issueId, () => ({ patch: {}, event: body, eventKind: "note" }));

const launching = new Set<string>();
let queueEnabled = true;
const settling = new Map<string, Promise<unknown>>();
let queueLoop: WakeLoop | undefined;

export function startIssueQueue() {
  if (queueLoop) return;
  queueEnabled = true;
  queueLoop = startWakeLoop({
    topics: ["issues", "sessions"],
    sweepMs: 60_000,
    run() {
      for (const row of db
        .selectDistinct({ agentId: issues.agentId })
        .from(issues)
        .where(eq(issues.status, "queued"))
        .all())
        wakeQueue(row.agentId);
    },
  });
}

export const drainIssueResults = async () => {
  await Promise.allSettled(settling.values());
};
export function stopIssueQueue() {
  queueEnabled = false;
  queueLoop?.stop();
  queueLoop = undefined;
}
const wakeQueue = (agentId: string) => {
  if (queueEnabled)
    setImmediate(() => {
      if (queueEnabled) void pumpIssueQueue(agentId).catch(() => undefined);
    });
};

function enqueueIssue(userId: string, agentId: string, issueId: string, command: IssueRunCommand) {
  const current = readIssue(userId, agentId, issueId);
  requireIdle(current);
  if (closed(current)) throw new HttpError("Reopen the task before queueing work.", 409);
  if (current.status === "queued") throw new HttpError("This issue is already queued.", 409);
  if (["in_review", "needs_input"].includes(current.status) && !command.instructions?.trim())
    throw new HttpError("Provide feedback or an answer before starting another run.", 400);
  const last = db
    .select()
    .from(issues)
    .where(eq(issues.agentId, agentId))
    .orderBy(desc(issues.queuePosition))
    .get();
  patchIssue(issueId, {
    status: "queued",
    queuePosition: (last?.queuePosition ?? 0) + 1,
    queuedCommand: command,
    updatedAt: now(),
  });
  addEvent(
    issueId,
    command.instructions ? `Queued instructions:\n${command.instructions}` : "Queued work.",
  );
}

export async function runIssue(
  userId: string,
  agentId: string,
  issueId: string,
  command: IssueRunCommand,
): Promise<IssueDetail> {
  enqueueIssue(userId, agentId, issueId, command);
  try {
    await pumpIssueQueue(agentId);
  } catch (error) {
    if (readIssue(userId, agentId, issueId).status !== "queued") throw error;
  }
  return readIssueView(userId, agentId, issueId);
}

export async function pumpIssueQueue(agentId: string) {
  if (!queueEnabled || launching.has(agentId)) return;
  if (
    db
      .select({ id: issueAttempts.id })
      .from(issueAttempts)
      .innerJoin(issues, eq(issues.id, issueAttempts.issueId))
      .where(and(eq(issues.agentId, agentId), eq(issueAttempts.outcome, "running")))
      .get()
  )
    return;
  const current = db
    .select()
    .from(issues)
    .where(and(eq(issues.agentId, agentId), eq(issues.status, "queued")))
    .orderBy(asc(issues.queuePosition), asc(issues.createdAt), asc(issues.id))
    .get();
  if (!current) return;
  launching.add(agentId);
  const { userId, id: issueId } = current,
    command = current.queuedCommand ?? {},
    attemptId = id("attempt"),
    brief = issuePrompt(current);
  db.transaction(() => {
    db.insert(issueAttempts)
      .values({
        id: attemptId,
        issueId,
        instructions: command.instructions ?? "",
        brief,
        outcome: "running",
        createdAt: now(),
      })
      .run();
    patchIssue(issueId, {
      status: "in_progress",
      queuePosition: null,
      queuedCommand: null,
      verdict: null,
      verdictSummary: null,
      lastRunOutcome: null,
      lastRunDetail: null,
      updatedAt: now(),
    });
    addEvent(issueId, command.fresh ? "Started work in a fresh conversation." : "Started work.");
  });
  try {
    assertReceiverAccess("", issueId);
    if (current.collaborationId)
      db.update(collaborations)
        .set({ status: "working", answer: null })
        .where(eq(collaborations.id, current.collaborationId))
        .run();
    const agent = assertAgentVisible(userId, agentId);
    const previous =
      !command.fresh && current.sessionId
        ? db.select().from(sessions).where(eq(sessions.id, current.sessionId)).get()
        : undefined;
    const model = await resolveRunModel(
      userId,
      command.modelRefId ?? previous?.modelRefId ?? agent.defaultModelRefId,
      command.thinkingLevel ?? previous?.thinkingLevel ?? agent.defaultThinkingLevel ?? "off",
    );
    checkClaim();
    const currentAgent = assertAgentVisible(userId, agentId);
    if (!model.ok)
      throw new HttpError(
        model.reason === "not_found" ? "Model not found." : NO_PROVIDER_AUTH_MESSAGE,
        400,
      );
    const baseline = await captureIssueWorkspace(currentAgent);
    checkClaim();
    const { modelRef, providerConfig, modelRuntime, thinkingLevel } = model.value;
    const session =
      previous ??
      insertSession({
        userId,
        agentId,
        modelRefId: modelRef.id,
        thinkingLevel,
        issueId,
        title: current.title,
      });
    patchAttempt(attemptId, { sessionId: session.id });
    patchIssue(issueId, { sessionId: session.id });
    if (current.collaborationId)
      db.update(sessions)
        .set({ collaborationId: current.collaborationId })
        .where(eq(sessions.id, session.id))
        .run();
    const run = startDetachedAgentRun({
      agent: currentAgent,
      session,
      modelRef,
      providerConfig,
      modelRuntime,
      thinkingLevel,
      promptInput: { text: command.instructions || "Work on this task." },
      sessionAddons: issueRunAddons(issueId, attemptId, brief),
    });
    onRunFinished(run, (result) => {
      const settlement = (async () => {
        patchAttempt(attemptId, {
          snapshot: compareIssueWorkspace(baseline, await captureIssueWorkspace(currentAgent)),
        });
      })()
        .catch(() =>
          patchAttempt(attemptId, {
            snapshot: { files: [], capturedAt: now(), warning: "File capture failed." },
          }),
        )
        .finally(() => {
          finishIssueAttempt(attemptId, result);
          settling.delete(attemptId);
        });
      settling.set(attemptId, settlement);
    });
  } catch (error) {
    finishIssueAttempt(attemptId, {
      outcome: queueEnabled ? "failed" : "interrupted",
      detail: errorMessage(error),
    });
    throw error;
  } finally {
    launching.delete(agentId);
    wakeQueue(agentId);
  }
  function checkClaim() {
    if (!queueEnabled) throw new HttpError("The server stopped before this run could start.", 409);
    const attempt = db.select().from(issueAttempts).where(eq(issueAttempts.id, attemptId)).get();
    if (!attempt || attempt.outcome !== "running")
      throw new HttpError("This attempt was stopped before it started.", 409);
    readIssue(userId, agentId, issueId);
  }
}

export const removeIssueFromQueue = (
  userId: string,
  agentId: string,
  issueId: string,
): IssueDetail =>
  mutateIssue(userId, agentId, issueId, (current) => {
    if (current.status !== "queued")
      throw new HttpError("Only queued work can be removed from the queue.", 409);
    if (current.queuedCommand?.instructions)
      addEvent(issueId, current.queuedCommand.instructions, "note");
    return {
      patch: { status: "backlog", queuePosition: null, queuedCommand: null },
      event: "Removed from the queue. Instructions remain in the discussion.",
    };
  });

export function moveQueuedIssue(
  userId: string,
  agentId: string,
  issueId: string,
  direction: "up" | "down",
): IssueDetail {
  const current = readIssue(userId, agentId, issueId);
  if (current.status !== "queued") throw new HttpError("Only queued work can be reordered.", 409);
  const queue = readIssues(userId, agentId)
    .filter((i) => i.status === "queued")
    .sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0));
  const neighbor = queue[queue.findIndex((i) => i.id === issueId) + (direction === "up" ? -1 : 1)];
  if (neighbor)
    db.transaction(() => {
      patchIssue(issueId, { queuePosition: neighbor.queuePosition });
      patchIssue(neighbor.id, { queuePosition: current.queuePosition });
    });
  return readIssueView(userId, agentId, issueId);
}

export async function sendIssueUpdate(
  userId: string,
  agentId: string,
  issueId: string,
  body: string,
): Promise<IssueDetail> {
  const current = readIssue(userId, agentId, issueId);
  if (!activeAttempt(issueId) || !current.sessionId)
    throw new HttpError("The agent is not running. Queue your instructions instead.", 409);
  const noteId = addEvent(issueId, body, "note");
  db.update(issueNotes).set({ delivery: "queued" }).where(eq(issueNotes.id, noteId)).run();
  try {
    const queued = await steerAgentRun(current.sessionId, body);
    if (!queued)
      throw new HttpError(
        "The run is starting or has ended. Your update was saved; queue it to continue.",
        409,
      );
    db.update(issueNotes)
      .set({ entryId: queued.entryId, delivery: queued.pending ? "queued" : "delivered" })
      .where(eq(issueNotes.id, noteId))
      .run();
  } catch (error) {
    db.update(issueNotes).set({ delivery: "not_delivered" }).where(eq(issueNotes.id, noteId)).run();
    throw error;
  }
  return readIssueView(userId, agentId, issueId);
}

export function issueRunAddons(
  issueId: string,
  attemptId: string,
  brief?: string,
): SessionRunAddons {
  return {
    instructions: `Durable task attempt: follow the brief and acceptance criteria in this agent's workspace. Inspect existing work first; reuse this conversation unless the user requests a fresh start. Use start_subtask for bounded read-only analysis or web research (parallel allowed); wait_subtask before reporting done. Finish with report_task: done, needs_input, or blocked, with concrete verification evidence. Normal collaboration calls yield automatically; for background collaborations call wait_for_collaboration alone (no report_task afterward). Never poll or sleep. Only the user accepts completed work.${brief ? `\n\n## Task brief\n\n${brief}` : ""}`,
    onQueueUpdate(entryIds) {
      for (const note of queuedNotes(issueId))
        if (note.entryId && !entryIds.includes(note.entryId))
          db.update(issueNotes)
            .set({ delivery: "delivered" })
            .where(eq(issueNotes.id, note.id))
            .run();
    },
    async onRunSettling(session, aborted) {
      if (aborted) await session.conversation.abort(BACKGROUND_CONTEXT, { background: true });
      const inbox = await session.native.snapshot(
        InboxDoc,
        session.conversation.id,
        BACKGROUND_CONTEXT,
      );
      const pending = new Set((inbox?.items ?? []).map((item) => `submission:${item.id}`));
      for (const note of queuedNotes(issueId)) {
        if (!note.entryId) continue;
        const undelivered = aborted || pending.has(note.entryId);
        db.update(issueNotes)
          .set({ delivery: undelivered ? "not_delivered" : "delivered" })
          .where(eq(issueNotes.id, note.id))
          .run();
        if (undelivered && note.entryId.startsWith("submission:"))
          await session.native.abortSubmission(
            Number(note.entryId.slice(11)) as SubmissionId,
            BACKGROUND_CONTEXT,
            session.conversation.id,
          );
      }
    },
    tools: [
      {
        name: "report_task",
        description: "Report the outcome and evidence for human review.",
        parameters: z.toJSONSchema(reportTaskSchema),
        executionMode: "sequential",
        execute: async (params) => {
          const parsed = reportTaskSchema.safeParse(params);
          if (!parsed.success)
            throw new Error("A valid state, summary, and evidence are required.");
          const args = parsed.data;
          const attempt = db
            .select()
            .from(issueAttempts)
            .where(eq(issueAttempts.id, attemptId))
            .get();
          const issue = db.select().from(issues).where(eq(issues.id, issueId)).get();
          if (
            !attempt ||
            attempt.issueId !== issueId ||
            attempt.outcome !== "running" ||
            issue?.status !== "in_progress"
          )
            throw new Error("This attempt is no longer active.");
          if (
            args.state === "done" &&
            attempt.sessionId &&
            (await withPiSession(attempt.sessionId, async (s) =>
              (await readHelpers(s)).some((st) =>
                ["working", "sleeping", "reporting"].includes(st.status),
              ),
            ))
          )
            throw new Error(
              "Subtasks are still running. Use wait_subtask to collect their results before reporting this task complete.",
            );
          if (
            args.state === "waiting" &&
            !db
              .select()
              .from(collaborations)
              .where(
                and(eq(collaborations.sourceIssueId, issueId), eq(collaborations.waiting, true)),
              )
              .get()
          )
            throw new HttpError("Register wait_for_collaboration before reporting waiting.", 400);
          db.transaction(() => {
            patchAttempt(attemptId, {
              summary: args.summary.slice(0, 4000),
              evidence: args.evidence.trim().slice(0, 12000),
            });
            patchIssue(issueId, {
              verdict: args.state,
              verdictSummary: args.summary.slice(0, 4000),
              updatedAt: now(),
            });
          });
          return {
            output: [
              {
                type: "text",
                text: "Report saved. End your turn with a short message for the user.",
              },
            ],
            details: args,
          };
        },
      },
    ],
  };
}

export function finishIssueAttempt(attemptId: string, result: AgentRunResult) {
  const attempt = db.select().from(issueAttempts).where(eq(issueAttempts.id, attemptId)).get();
  if (!attempt || attempt.outcome !== "running") return;
  const issue = db.select().from(issues).where(eq(issues.id, attempt.issueId)).get();
  if (!issue) return;
  const outcome = issue.verdict ? VERDICT_OUTCOME[issue.verdict] : VERDICT_OUTCOME.needs_input;
  const status = closed(issue)
    ? issue.status
    : result.outcome !== "succeeded"
      ? "backlog"
      : outcome.status;
  db.transaction(() => {
    patchAttempt(attemptId, {
      outcome: result.outcome,
      finishedAt: now(),
      summary:
        result.outcome === "succeeded"
          ? attempt.summary
          : (result.detail ?? "The attempt stopped before completion."),
    });
    patchIssue(issue.id, {
      status,
      lastRunOutcome: result.outcome,
      lastRunDetail:
        result.detail ??
        (result.outcome === "succeeded" && !issue.verdict
          ? "The agent ended without delivering a result report. Ask it to continue or report its result."
          : null),
      updatedAt: now(),
    });
    addEvent(
      issue.id,
      `Attempt ${result.outcome}: ${result.detail ?? attempt.summary ?? "No result report was provided."}`,
      "result",
    );
    db.update(issueNotes)
      .set({ delivery: "not_delivered" })
      .where(and(eq(issueNotes.issueId, issue.id), eq(issueNotes.delivery, "queued")))
      .run();
  });
  if (!closed(issue)) {
    const alreadyNotified =
      issue.notifyPlatform && attempt.sessionId
        ? db
            .select({ id: imOutbox.id })
            .from(imOutbox)
            .innerJoin(imIntegrations, eq(imIntegrations.id, imOutbox.integrationId))
            .where(
              and(
                eq(imOutbox.sessionId, attempt.sessionId),
                eq(imOutbox.proactive, true),
                gte(imOutbox.createdAt, attempt.createdAt),
                eq(imIntegrations.platform, issue.notifyPlatform),
              ),
            )
            .get()
        : undefined;
    const label = result.outcome === "succeeded" ? outcome.label : result.outcome;
    publishHomeEvent(issue.userId, issue.agentId, {
      sourceKey: `issue:${attempt.id}`,
      kind: "issue",
      issue: {
        id: issue.id,
        agentId: issue.agentId,
        title: issue.title,
        status,
        lastRunOutcome: result.outcome,
      },
      notifyPlatform: alreadyNotified ? undefined : (issue.notifyPlatform ?? undefined),
      text: `[${issue.title.replaceAll("[", "").replaceAll("]", "")}](/agents/${issue.agentId}/tasks/${issue.id}?from=home) — ${label}\n\n${(result.detail ?? attempt.summary ?? "The attempt ended without a result report.").slice(0, 4000)}`,
    });
  }
  wakeQueue(issue.agentId);
}

export const updateIssue = (
  userId: string,
  agentId: string,
  issueId: string,
  patch: IssuePatchCommand,
): IssueDetail =>
  mutateIssue(
    userId,
    agentId,
    issueId,
    (current) => {
      if (closed(current)) throw new HttpError("Reopen the task before editing its brief.", 409);
      if (current.status === "queued")
        throw new HttpError("Remove this task from the queue before editing its brief.", 409);
      if (patch.status && !["backlog", "todo"].includes(current.status))
        throw new HttpError("Only unstarted issues can move between Backlog and To do.", 409);
      return {
        patch: {
          ...patch,
          status: current.status === "in_review" ? "todo" : (patch.status ?? current.status),
        },
        event: "Brief updated. Changes apply to the next attempt.",
      };
    },
    true,
  );

export const acceptIssue = (userId: string, agentId: string, issueId: string): IssueDetail =>
  mutateIssue(
    userId,
    agentId,
    issueId,
    (current) => {
      if (current.status !== "in_review")
        throw new HttpError("Only work awaiting review can be accepted.", 409);
      return {
        patch: { status: "done", closedAt: now() },
        event: "Accepted the result and marked Done.",
      };
    },
    true,
  );

export const reopenIssue = (userId: string, agentId: string, issueId: string): IssueDetail =>
  mutateIssue(
    userId,
    agentId,
    issueId,
    (current) => {
      if (!closed(current)) throw new HttpError("This issue is already open.", 409);
      return { patch: { status: "backlog", closedAt: null }, event: "Reopened. No run started." };
    },
    true,
  );

export function interruptIssue(userId: string, agentId: string, issueId: string): IssueDetail {
  const issue = readIssue(userId, agentId, issueId);
  if (issue.sessionId) {
    cancelSourceCollaborations(issue.sessionId, cancelIssue);
    db.update(collaborations)
      .set({ waiting: false })
      .where(eq(collaborations.sourceSessionId, issue.sessionId))
      .run();
  }
  if (issue.status === "waiting") patchIssue(issueId, { status: "backlog" });
  if (issue.status === "queued") return removeIssueFromQueue(userId, agentId, issueId);
  const attempt = activeAttempt(issueId),
    run = attempt?.sessionId ? getActiveAgentRunForSessionId(attempt.sessionId) : undefined;
  if (run) abortAgentRun(userId, run.runId);
  else if (attempt && !settling.has(attempt.id))
    finishIssueAttempt(attempt.id, {
      outcome: "interrupted",
      detail: "Stopped before the run started.",
    });
  addEvent(issue.id, "Stop requested.");
  return readIssueView(userId, agentId, issueId);
}

export const cancelIssue = (userId: string, agentId: string, issueId: string): IssueDetail =>
  mutateIssue(userId, agentId, issueId, () => ({
    patch: { status: "cancelled", queuePosition: null, queuedCommand: null, closedAt: now() },
    after: () => interruptIssue(userId, agentId, issueId),
    event: "Cancelled issue.",
  }));

export async function deleteIssue(userId: string, agentId: string, issueId: string) {
  requireIdle(readIssue(userId, agentId, issueId));
  const rows = db.select().from(sessions).where(eq(sessions.issueId, issueId)).all();
  db.transaction(() => {
    db.delete(issues).where(eq(issues.id, issueId)).run();
    db.delete(sessions).where(eq(sessions.issueId, issueId)).run();
  });
  for (const session of rows) await deletePiSession(session);
}

export const deleteIssuesForAgent = (agentId: string) => {
  db.delete(issues).where(eq(issues.agentId, agentId)).run();
};

export function recoverIssueAttempts() {
  for (const attempt of db
    .select()
    .from(issueAttempts)
    .where(eq(issueAttempts.outcome, "running"))
    .all())
    finishIssueAttempt(attempt.id, {
      outcome: "interrupted",
      detail:
        "The server restarted before this attempt finished. Queue this task to continue the conversation.",
    });
}

const activeAttempt = (issueId: string) =>
  db
    .select()
    .from(issueAttempts)
    .where(and(eq(issueAttempts.issueId, issueId), eq(issueAttempts.outcome, "running")))
    .get();
const requireIdle = (issue: IssueRecord) => {
  if (activeAttempt(issue.id))
    throw new HttpError("The agent is still working. Stop it before changing this task.", 409);
};
const assertAgentVisible = (userId: string, agentId: string) => {
  const a = readVisibleAgent(userId, agentId);
  if (!a) throw new HttpError("Agent not found.", 404);
  return a;
};
function addEvent(issueId: string, body: string, kind: "note" | "action" | "result" = "action") {
  const noteId = id("note");
  db.insert(issueNotes).values({ id: noteId, issueId, kind, body, createdAt: now() }).run();
  return noteId;
}

function issuePrompt(issue: IssueRecord) {
  const notes = db
    .select()
    .from(issueNotes)
    .where(eq(issueNotes.issueId, issue.id))
    .orderBy(desc(issueNotes.createdAt))
    .limit(100)
    .all()
    .reverse();
  const attempts = db
    .select()
    .from(issueAttempts)
    .where(eq(issueAttempts.issueId, issue.id))
    .orderBy(desc(issueAttempts.createdAt))
    .limit(10)
    .all()
    .reverse();
  return `# ${issue.title}\n\n${issue.description}\n\n## Acceptance criteria\n${issue.criteria.map((c) => `- ${c}`).join("\n") || "No additional criteria."}\n\n## Recent activity\n${notes.map((n) => n.body).join("\n\n")}\n\n## Previous attempts\n${attempts.map((a) => `${a.outcome}: ${a.summary ?? "No report"}\n${a.evidence ?? ""}`).join("\n\n")}`;
}

function serializeIssue(row: IssueRecord): Issue {
  const { queuedCommand, queuePosition, ...fields } = row;
  return {
    ...fields,
    queuePosition: queuePosition ?? undefined,
    queuedInstructions: queuedCommand?.instructions,
    sessionId: row.sessionId || undefined,
    running: Boolean(activeAttempt(row.id)),
    lastRunOutcome: row.lastRunOutcome ?? undefined,
    lastRunDetail: row.lastRunDetail ?? undefined,
    verdict: row.verdict ?? undefined,
    verdictSummary: row.verdictSummary ?? undefined,
    closedAt: row.closedAt ?? undefined,
    notifyPlatform: row.notifyPlatform ?? undefined,
  };
}
