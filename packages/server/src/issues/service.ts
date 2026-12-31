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
import {
  assertCollaborationCapacity,
  assertReceiverAccess,
  authorizeCollaboration,
  cancelSourceCollaborations,
} from "../collaborations/access.ts";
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
import { isActiveHelper, readHelpers } from "../runtime/helpers.ts";
import {
  abortAgentRun,
  getActiveAgentRunForSessionId,
  onRunFinished,
} from "../runtime/run-stream.ts";
import { readVisibleAgent } from "../services/agent-access.ts";
import {
  byId,
  columnValues,
  deleteRows,
  findAll,
  findOne,
  insertRow,
  updateRows,
} from "../services/db-helpers.ts";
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
  updateRows(issues, patch, eq(issues.id, issueId));
const patchAttempt = (attemptId: string, patch: Partial<typeof issueAttempts.$inferInsert>) =>
  updateRows(issueAttempts, patch, eq(issueAttempts.id, attemptId));
const patchNote = (noteId: string, patch: Partial<typeof issueNotes.$inferInsert>) =>
  updateRows(issueNotes, patch, eq(issueNotes.id, noteId));
const queuedNotes = (issueId: string) =>
  findAll(issueNotes, and(eq(issueNotes.issueId, issueId), eq(issueNotes.delivery, "queued")));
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
  return findAll(
    issues,
    and(eq(issues.agentId, agentId), eq(issues.userId, userId)),
    desc(issues.updatedAt),
  ).map(serializeIssue);
}

export function readIssue(userId: string, agentId: string, issueId: string): IssueRecord {
  assertAgentVisible(userId, agentId);
  const row = byId(issues, issueId);
  if (!row || row.agentId !== agentId || row.userId !== userId)
    throw new HttpError("Issue not found.", 404);
  return row;
}

export function readIssueView(userId: string, agentId: string, issueId: string): IssueDetail {
  const issue = readIssue(userId, agentId, issueId);
  const canReadFiles = assertAgentVisible(userId, agentId).permissions.read;
  const delegatedTasks = findAll(
    collaborations,
    and(
      eq(collaborations.sourceIssueId, issueId),
      eq(collaborations.kind, "task"),
      eq(collaborations.userId, userId),
    ),
    asc(collaborations.createdAt),
  ).flatMap((link) => {
    const agent = readVisibleAgent(userId, link.targetAgentId);
    const task = link.targetIssueId ? byId(issues, link.targetIssueId) : undefined;
    if (!agent || !task || task.userId !== userId || task.agentId !== agent.id) return [];
    const latest = db
      .select({ summary: issueAttempts.summary, evidence: issueAttempts.evidence })
      .from(issueAttempts)
      .where(eq(issueAttempts.issueId, task.id))
      .orderBy(desc(issueAttempts.createdAt))
      .limit(1)
      .get();
    return [
      {
        id: task.id,
        agentId: agent.id,
        agentName: agent.name,
        title: task.title,
        status: task.status,
        running: task.status === "in_progress",
        lastRunOutcome: task.lastRunOutcome ?? undefined,
        summary: latest?.summary ?? task.lastRunDetail ?? undefined,
        evidence: latest?.evidence ?? undefined,
      },
    ];
  });
  return {
    ...serializeIssue(issue),
    ...(delegatedTasks.length ? { delegatedTasks } : {}),
    attempts: findAll(
      issueAttempts,
      eq(issueAttempts.issueId, issueId),
      desc(issueAttempts.createdAt),
    ).map((a) =>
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
    notes: findAll(issueNotes, eq(issueNotes.issueId, issueId), asc(issueNotes.createdAt)),
  };
}

export function createIssue(
  userId: string,
  agentId: string,
  draft: IssueCreateCommand,
): IssueDetail {
  assertAgentVisible(userId, agentId);
  const issueId = id("issue");
  const { queue, status, ...fields } = draft;
  const timestamp = now();
  insertRow(issues, {
    ...fields,
    id: issueId,
    agentId,
    userId,
    sessionId: "",
    status: status ?? "backlog",
    createdAt: timestamp,
    updatedAt: timestamp,
  });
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
      for (const agentId of new Set(
        columnValues(issues, issues.agentId, eq(issues.status, "queued")),
      ))
        wakeQueue(agentId);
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

const issueWait = (issueId: string) =>
  findOne(
    collaborations,
    and(eq(collaborations.sourceIssueId, issueId), eq(collaborations.waiting, true)),
  );

function enqueueIssue(userId: string, agentId: string, issueId: string, command: IssueRunCommand) {
  const current = readIssue(userId, agentId, issueId);
  requireIdle(current);
  if (closed(current)) throw new HttpError("Reopen the task before queueing work.", 409);
  if (current.status === "proposed")
    throw new HttpError("Adopt the proposal before queueing work.", 409);
  if (current.status === "queued") throw new HttpError("This issue is already queued.", 409);
  if (current.status === "waiting" && issueWait(issueId))
    throw new HttpError("Stop the wait or let the agent reply before queueing this task.", 409);
  if (["in_review", "needs_input"].includes(current.status) && !command.instructions?.trim())
    throw new HttpError("Provide feedback or an answer before starting another run.", 400);
  const last = findAll(issues, eq(issues.agentId, agentId), desc(issues.queuePosition))[0];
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

export function adoptIssue(userId: string, agentId: string, issueId: string) {
  const issue = readIssue(userId, agentId, issueId);
  const row = issue.collaborationId ? byId(collaborations, issue.collaborationId) : undefined;
  if (issue.status !== "proposed" || !row || row.status !== "proposed")
    throw new HttpError("This task is not awaiting adoption.", 409);
  if (
    row.userId !== userId ||
    [row.sourceAgentId, agentId].some((id) => readVisibleAgent(userId, id)?.ownerUserId !== userId)
  )
    throw new HttpError("Only the owner of both agents can adopt this proposal.", 403);
  authorizeCollaboration(userId, row.sourceAgentId, agentId, "createTask");
  assertCollaborationCapacity(row.sourceSessionId);
  db.transaction(() => {
    updateRows(
      collaborations,
      { status: "queued", proposalAdopted: true },
      eq(collaborations.id, row.id),
    );
    patchIssue(issueId, { status: "backlog" });
    addEvent(issueId, "The owner adopted the proposal.");
    enqueueIssue(userId, agentId, issueId, {});
  });
  wakeQueue(agentId);
  return readIssueView(userId, agentId, issueId);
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
  const current = findAll(
    issues,
    and(eq(issues.agentId, agentId), eq(issues.status, "queued")),
    asc(issues.queuePosition),
    asc(issues.createdAt),
    asc(issues.id),
  )[0];
  if (!current) return;
  launching.add(agentId);
  const { userId, id: issueId } = current,
    command = current.queuedCommand ?? {},
    attemptId = id("attempt"),
    brief = issuePrompt(current);
  db.transaction(() => {
    insertRow(issueAttempts, {
      id: attemptId,
      issueId,
      instructions: command.instructions ?? "",
      brief,
      outcome: "running",
      createdAt: now(),
    });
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
      updateRows(
        collaborations,
        { status: "working", answer: null },
        eq(collaborations.id, current.collaborationId),
      );
    const agent = assertAgentVisible(userId, agentId);
    const previous =
      !command.fresh && current.sessionId ? byId(sessions, current.sessionId) : undefined;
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
    const session =
      previous ??
      insertSession({
        userId,
        agentId,
        modelRefId: model.value.modelRef.id,
        thinkingLevel: model.value.thinkingLevel,
        issueId,
        title: current.title,
      });
    patchAttempt(attemptId, { sessionId: session.id });
    patchIssue(issueId, { sessionId: session.id });
    if (current.collaborationId)
      updateRows(
        sessions,
        { collaborationId: current.collaborationId },
        eq(sessions.id, session.id),
      );
    const run = startDetachedAgentRun({
      agent: currentAgent,
      session,
      ...model.value,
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
    const attempt = byId(issueAttempts, attemptId);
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
    if (current.collaborationId)
      updateRows(
        collaborations,
        {
          status: "failed",
          answer: "The delegated task was removed from the queue.",
          deliveredKey: null,
        },
        and(eq(collaborations.id, current.collaborationId), eq(collaborations.status, "queued")),
      );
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
  patchNote(noteId, { delivery: "queued" });
  try {
    const queued = await steerAgentRun(current.sessionId, body);
    if (!queued)
      throw new HttpError(
        "The run is starting or has ended. Your update was saved; queue it to continue.",
        409,
      );
    patchNote(noteId, {
      entryId: queued.entryId,
      delivery: queued.pending ? "queued" : "delivered",
    });
  } catch (error) {
    patchNote(noteId, { delivery: "not_delivered" });
    throw error;
  }
  return readIssueView(userId, agentId, issueId);
}

export function issueRunAddons(
  issueId: string,
  attemptId: string,
  brief?: string,
): SessionRunAddons {
  const instructions = [
    "Durable task attempt: follow the brief and acceptance criteria in this agent's workspace. Inspect existing work first. Reuse this conversation unless the user requests a fresh start.",
    "If a collaboration call yields, wait for the reply before reporting. Finish with report_task: done, needs_input, or blocked, with concrete verification evidence. Never poll or sleep. Only the user accepts completed work.",
    brief && `\n## Task brief\n\n${brief}`,
  ]
    .filter(Boolean)
    .join("\n");
  return {
    instructions,
    onQueueUpdate(entryIds) {
      for (const note of queuedNotes(issueId))
        if (note.entryId && !entryIds.includes(note.entryId))
          patchNote(note.id, { delivery: "delivered" });
    },
    async onRunSettling(session, abort) {
      const items = abort
        ? abort.withdrawn.filter((item) => item.conversationId === session.conversation.id)
        : ((await session.native.snapshot(InboxDoc, session.conversation.id, BACKGROUND_CONTEXT))
            ?.items ?? []);
      const pending = new Set(items.map((item) => `submission:${item.id}`));
      for (const note of queuedNotes(issueId)) {
        if (!note.entryId) continue;
        const undelivered = pending.has(note.entryId);
        patchNote(note.id, { delivery: undelivered ? "not_delivered" : "delivered" });
        if (!abort && undelivered && note.entryId.startsWith("submission:"))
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
          const attempt = byId(issueAttempts, attemptId);
          const issue = byId(issues, issueId);
          if (
            !attempt ||
            attempt.issueId !== issueId ||
            attempt.outcome !== "running" ||
            issue?.status !== "in_progress"
          )
            throw new Error("This attempt is no longer active.");
          if (args.state === "done" && attempt.sessionId) {
            const helpers = await withPiSession(attempt.sessionId, readHelpers);
            const pending = helpers.filter((h) => isActiveHelper(h) || h.uncollected);
            if (pending.length) {
              const reason = pending.some(isActiveHelper)
                ? "Subtasks are still running."
                : "Subtask results have not been collected.";
              throw new Error(
                `${reason} Use wait_subtask for each of these IDs before reporting done: ${pending.map((h) => h.id).join(", ")}.`,
              );
            }
          }
          if (args.state === "waiting" && !issueWait(issueId))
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
  const attempt = byId(issueAttempts, attemptId);
  if (!attempt || attempt.outcome !== "running") return;
  const issue = byId(issues, attempt.issueId);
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
    if (status === "waiting" && !issueWait(issue.id)) releaseIssueWait(issue.id);
    addEvent(
      issue.id,
      `Attempt ${result.outcome}: ${result.detail ?? attempt.summary ?? "No result report was provided."}`,
      "result",
    );
    updateRows(
      issueNotes,
      { delivery: "not_delivered" },
      and(eq(issueNotes.issueId, issue.id), eq(issueNotes.delivery, "queued")),
    );
  });
  if (!closed(issue) && status !== "waiting") {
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
      const link = current.collaborationId
        ? byId(collaborations, current.collaborationId)
        : undefined;
      if (link?.status === "cancelled")
        throw new HttpError("The requesting agent cancelled this collaboration.", 409);
      if (link?.proposalAdopted === false) {
        updateRows(
          collaborations,
          { status: "proposed", answer: null, deliveredKey: null },
          eq(collaborations.id, link.id),
        );
        return { patch: { status: "proposed", closedAt: null }, event: "Reopened for adoption." };
      }
      return { patch: { status: "backlog", closedAt: null }, event: "Reopened. No run started." };
    },
    true,
  );

export function releaseIssueWait(issueId: string) {
  updateRows(
    issues,
    { status: "backlog", verdict: null, verdictSummary: null, updatedAt: now() },
    and(eq(issues.id, issueId), eq(issues.status, "waiting")),
  );
}

export function interruptIssue(userId: string, agentId: string, issueId: string): IssueDetail {
  const issue = readIssue(userId, agentId, issueId);
  if (issue.sessionId) {
    cancelSourceCollaborations(issue.sessionId, cancelIssue);
    updateRows(
      collaborations,
      { waiting: false },
      eq(collaborations.sourceSessionId, issue.sessionId),
    );
  }
  if (issue.status === "waiting") releaseIssueWait(issueId);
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
  const current = readIssue(userId, agentId, issueId);
  requireIdle(current);
  if (current.status === "waiting")
    throw new HttpError("Stop the waiting task before deleting it.", 409);
  const rows = findAll(sessions, eq(sessions.issueId, issueId));
  db.transaction(() => {
    deleteRows(issues, eq(issues.id, issueId));
    deleteRows(sessions, eq(sessions.issueId, issueId));
  });
  for (const session of rows) await deletePiSession(session);
}

export const deleteIssuesForAgent = (agentId: string) => {
  deleteRows(issues, eq(issues.agentId, agentId));
};

export function recoverIssueAttempts() {
  for (const attempt of findAll(issueAttempts, eq(issueAttempts.outcome, "running")))
    finishIssueAttempt(attempt.id, {
      outcome: "interrupted",
      detail:
        "The server restarted before this attempt finished. Queue this task to continue the conversation.",
    });
}

const activeAttempt = (issueId: string) =>
  findOne(
    issueAttempts,
    and(eq(issueAttempts.issueId, issueId), eq(issueAttempts.outcome, "running")),
  );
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
  insertRow(issueNotes, { id: noteId, issueId, kind, body, createdAt: now() });
  return noteId;
}

function issuePrompt(issue: IssueRecord) {
  const notes = findAll(issueNotes, eq(issueNotes.issueId, issue.id), desc(issueNotes.createdAt))
    .slice(0, 100)
    .reverse();
  const attempts = findAll(
    issueAttempts,
    eq(issueAttempts.issueId, issue.id),
    desc(issueAttempts.createdAt),
  )
    .slice(0, 10)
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
