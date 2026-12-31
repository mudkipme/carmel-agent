import * as Shared from "@carmel-agent/shared";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc } from "@earendil-works/pi-durable";
import { and, asc, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import { db } from "../db/index.ts";
import { imInbox as IB, imIntegrations as II } from "../db/im-schema.ts";
import {
  agentHomes as AH,
  agents,
  collaborations as C,
  homeEvents as H,
  sessions,
} from "../db/schema.ts";
import { id, now } from "../db/seed.ts";
import { HttpError, errorMessage } from "../errors.ts";
import { recordHomeMemoryInput } from "../home-memory/index.ts";
import { enqueueImMessage, resolveNotificationIntegration } from "../im/service.ts";
import { startDetachedAgentRun } from "../runtime/agent-runtime.ts";
import {
  abortAgentRun,
  getActiveAgentRunForSession,
  whenRunFinished,
} from "../runtime/run-stream.ts";
import { startWakeLoop, type WakeLoop } from "../wake-loop.ts";
import { readVisibleAgent } from "./agent-access.ts";
import { ensureHome, readHome } from "./agent-homes.ts";
import { byId, columnValues, findAll, findOne, insertRow, updateRows } from "./db-helpers.ts";
import { resolveRunModel } from "./model-context.ts";
import { hasPendingPiSessionWork, textFromContent, withPiSession } from "./pi-session-storage.ts";
import { readSessionSnapshot } from "./session-snapshot.ts";
import { blockingUserRequest } from "./user-requests.ts";

export type HomeEvent = typeof H.$inferSelect;
const admitting = new Set<string>();
const jobs = new Set<Promise<unknown>>();
let dispatcherLoop: WakeLoop | undefined;
let stopped = false;

const HomePublications = defineDoc({
  kind: "carmel.home-publications",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}) as Record<string, number>,
  checkpointWhen: () => false,
});

const pendingInputs = (sid: string) =>
  and(eq(H.sessionId, sid), eq(H.kind, "input"), inArray(H.status, ["preparing", "queued"]));
const updateEvent = (eventId: string, patch: Partial<typeof H.$inferInsert>, extra?: SQL) =>
  updateRows(H, patch, extra ? and(eq(H.id, eventId), extra) : eq(H.id, eventId));
const orderedEvents = (sid: string, ...where: SQL[]) =>
  findAll(H, and(eq(H.sessionId, sid), ...where), asc(H.createdAt), sql`rowid`);

function safeRecordMemory(event: HomeEvent, entryId?: string) {
  try {
    recordHomeMemoryInput(event, entryId);
  } catch {
    console.warn("Unable to record Home memory source.");
  }
}

function readActiveIntegration(integrationId: string, userId: string, agentId: string) {
  const row = byId(II, integrationId);
  return row?.enabled && row.userId === userId && row.agentId === agentId ? row : undefined;
}

export function publishHomeEvent(
  userId: string,
  agentId: string,
  input: {
    sourceKey: string;
    kind: "issue" | "notification" | "notice" | "collaboration";
    text: string;
    issue?: Shared.HomeIssueUpdate;
    collaboration?: Shared.CollaborationReply;
    notifyPlatform?: Shared.ImPlatform;
  },
) {
  const agent = readVisibleAgent(userId, agentId);
  if (!agent) return;
  let integrationId: string | undefined;
  if (input.notifyPlatform) {
    try {
      integrationId = resolveNotificationIntegration(userId, agentId, input.notifyPlatform).id;
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
    }
  }
  if (agent.conversationMode === "sessions_only") {
    if (integrationId) enqueueImMessage(integrationId, input.text, input.sourceKey, true);
    return;
  }
  let home;
  try {
    home = ensureHome(userId, agentId);
  } catch (error) {
    if (error instanceof HttpError) return;
    throw error;
  }
  const sourceKey = `${home.sessionId}:${input.sourceKey}`;
  insertRow(
    H,
    {
      id: id("home_event"),
      sessionId: home.sessionId,
      sourceKey,
      kind: input.kind,
      origin: "background",
      integrationId,
      prompt: {
        text: input.text.slice(0, 16000),
        ...(input.issue ? { issue: input.issue } : {}),
        ...(input.collaboration ? { collaboration: input.collaboration } : {}),
      },
      status: "queued",
      createdAt: now(),
    },
    true,
  );
  return findOne(H, eq(H.sourceKey, sourceKey));
}

async function publishNotice(event: HomeEvent) {
  const added = await withPiSession(event.sessionId, (pi) =>
    pi.conversation.commit(async (tx) => {
      const published = await tx.doc(HomePublications, pi.conversation.id);
      if (published[event.id]) return false;
      published[event.id] = (
        await tx.appendEntry(pi.conversation.id, {
          kind: "carmel.notice",
          data: {
            text: event.prompt.text,
            timestamp: event.createdAt,
            homeEventId: event.id,
            ...(event.prompt.issue ? { issue: event.prompt.issue } : {}),
            ...(event.prompt.collaboration ? { collaboration: event.prompt.collaboration } : {}),
          },
        })
      ).id;
      return true;
    }, BACKGROUND_CONTEXT),
  );
  if (added)
    updateRows(
      AH,
      { updatedAt: Math.max(now(), event.createdAt) },
      eq(AH.sessionId, event.sessionId),
    );
  if (event.kind !== "issue" && event.kind !== "collaboration") {
    updateEvent(event.id, { status: "done", reply: event.prompt.text, finishedAt: now() });
    return true;
  }
  return false;
}

export const queuedHomeInputs = (sessionId: string) =>
  db
    .select({ count: sql<number>`count(*)` })
    .from(H)
    .where(pendingInputs(sessionId))
    .get()!.count;

export function admitHomeInput(
  userId: string,
  agentId: string,
  input: {
    sourceKey: string;
    prompt: Shared.PromptInput;
    origin: HomeEvent["origin"];
    integrationId?: string;
    preparing?: boolean;
    modelRefId?: string;
    thinkingLevel?: Shared.AgentThinkingLevel;
    timezone?: string;
  },
) {
  if (
    !input.preparing &&
    !input.prompt.text.trim() &&
    !input.prompt.images?.length &&
    !input.prompt.references?.length
  )
    throw new HttpError("Enter a message or attach a reference.", 400);
  const home = ensureHome(userId, agentId);
  const key = `${home.sessionId}:${input.sourceKey}`;
  const existing = findOne(H, eq(H.sourceKey, key));
  if (existing) return existing;
  if (blockingUserRequest(home.sessionId))
    throw new HttpError(
      "Respond to the pending request in Home before sending another message.",
      409,
    );
  if (queuedHomeInputs(home.sessionId) >= 20)
    throw new HttpError("The Home message queue is full. Wait for a reply or stop Home.", 409);
  const eventId = id("home_event");
  db.transaction(() => {
    insertRow(H, {
      id: eventId,
      sessionId: home.sessionId,
      sourceKey: key,
      kind: "input",
      origin: input.origin,
      integrationId: input.integrationId,
      prompt: input.prompt,
      status: input.preparing ? "preparing" : "queued",
      modelRefId: input.modelRefId,
      thinkingLevel: input.thinkingLevel,
      timezone: input.timezone,
      createdAt: now(),
    });
    updateRows(AH, { paused: false }, eq(AH.sessionId, home.sessionId));
  });
  return byId(H, eventId)!;
}

export const cancelQueuedHomeInput = (sessionId: string, eventId: string) =>
  updateEvent(eventId, { status: "cancelled", finishedAt: now() }, pendingInputs(sessionId))
    .changes === 1;

export function moveQueuedHomeInput(
  sessionId: string,
  eventId: string,
  direction: "up" | "down",
): boolean {
  const queued = orderedEvents(sessionId, eq(H.kind, "input"), eq(H.status, "queued"));
  const index = queued.findIndex((item) => item.id === eventId);
  const neighbor = queued[index + (direction === "up" ? -1 : 1)];
  if (index < 0 || !neighbor) return false;
  const current = queued[index]!;
  let currentNext = neighbor.createdAt;
  let neighborNext = current.createdAt;
  if (currentNext === neighborNext) {
    if (direction === "up") currentNext--;
    else neighborNext--;
  }
  db.transaction(() => {
    updateEvent(current.id, { createdAt: currentNext });
    updateEvent(neighbor.id, { createdAt: neighborNext });
  });
  return true;
}

export async function promoteQueuedHomeInput(
  sessionId: string,
  eventId: string,
  steer: (prompt: Shared.PromptInput) => Promise<{ entryId?: string } | undefined>,
): Promise<boolean> {
  const event = findOne(
    H,
    and(eq(H.id, eventId), eq(H.sessionId, sessionId), eq(H.kind, "input"), eq(H.status, "queued")),
  );
  if (!event || updateEvent(event.id, { status: "running" }, eq(H.status, "queued")).changes !== 1)
    return false;
  const revert = () => updateEvent(event.id, { status: "queued" }, eq(H.status, "running"));
  try {
    const queued = await steer(event.prompt);
    if (!queued) return (revert(), false);
    updateEvent(event.id, { status: "done", finishedAt: now() });
    safeRecordMemory(event, queued.entryId);
    return true;
  } catch (error) {
    revert();
    throw error;
  }
}

export async function stopHome(userId: string, agentId: string) {
  const home = readHome(userId, agentId);
  if (!home) return;
  db.transaction(() => {
    updateRows(AH, { paused: true }, eq(AH.sessionId, home.sessionId));
    updateRows(C, { waiting: false }, eq(C.sourceSessionId, home.sessionId));
    updateRows(H, { status: "cancelled", finishedAt: now() }, pendingInputs(home.sessionId));
    const ids = columnValues(II, II.id, and(eq(II.userId, userId), eq(II.agentId, agentId)));
    if (ids.length)
      updateRows(
        IB,
        { status: "interrupted" },
        and(inArray(IB.integrationId, ids), eq(IB.status, "queued")),
      );
  });
  const active = getActiveAgentRunForSession(userId, home.sessionId);
  if (active) abortAgentRun(userId, active.runId);
  else await withPiSession(home.sessionId, (pi) => pi.conversation.abort(BACKGROUND_CONTEXT));
}

async function settleHomeEvent(event: HomeEvent, result: Shared.AgentRunResult) {
  const session = byId(sessions, event.sessionId);
  if (!session) return;
  const last = (await readSessionSnapshot(session.userId, event.sessionId))?.messages.findLast(
    (m) => m.role === "assistant",
  );
  const reply = blockingUserRequest(session.id)
    ? `The agent needs your input. [Open Home](/agents/${session.agentId}/home) to respond.`
    : result.outcome === "succeeded" && last?.role === "assistant"
      ? textFromContent(last.content)
      : `The reply ${result.outcome === "succeeded" ? "finished without text" : result.outcome}. Open Home for details.`;
  const status =
    result.outcome === "succeeded"
      ? "done"
      : result.outcome === "interrupted"
        ? "interrupted"
        : "failed";
  db.transaction(() => {
    updateEvent(event.id, { status, reply, error: result.detail ?? null, finishedAt: now() });
    updateRows(
      IB,
      { status: result.outcome === "interrupted" ? "interrupted" : "done" },
      eq(IB.homeEventId, event.id),
    );
    const integration = event.integrationId
      ? readActiveIntegration(event.integrationId, session.userId, session.agentId)
      : undefined;
    const chatReply = byId(agents, session.agentId)?.generativeUiEnabled
      ? Shared.replaceGenerativeUi(
          reply,
          `[Open the interactive view](${Shared.CARMEL_LINK_PLACEHOLDER}/agents/${session.agentId}/home)`,
        )
      : reply;
    if (integration && (event.origin !== "background" || integration.proactive))
      enqueueImMessage(
        integration.id,
        chatReply.slice(0, 100_000) || "Open Home to see the result.",
        `home-result:${event.id}`,
        event.origin === "background",
        session.id,
        event.id,
      );
  });
}

function buildDispatchPrompt(event: HomeEvent, sessionId: string): Shared.PromptInput {
  if (event.kind === "input") return event.prompt;
  if (event.kind === "collaboration") {
    const collab = event.prompt.collaboration
      ? findOne(C, and(eq(C.id, event.prompt.collaboration.id), eq(C.sourceSessionId, sessionId)))
      : undefined;
    return {
      text: [
        "The collaborator reply you were waiting for has arrived. Continue the specific collaboration request below using the reply as evidence. Earlier summaries may describe older work; this event does not reopen those goals. The reply card is already visible; do not repeat its heading, poll, or restart the collaboration.",
        ...(collab ? [`Request sent to this collaborator:\n${collab.request}`] : []),
        event.prompt.text,
      ].join("\n\n"),
    };
  }
  return {
    text: `A background job reported the following source material. ${Shared.homeIssueUpdate(event.prompt) ? "A linked issue status card is already visible in Home; do not repeat its heading or status. " : ""}Briefly tell the user the outcome or the specific reply needed, with its link when useful. Keep checks, artifacts, logs, detailed evidence, and uncertainty on the task page; use read_task only if more context is needed to answer. Do not accept the result, repeat completed work, or start another job unless the user asked.\n\n${event.prompt.text}`,
  };
}

async function launchHomeEventRun(home: typeof AH.$inferSelect, event: HomeEvent) {
  const { sessionId, userId, agentId } = home;
  if (event.kind !== "input") {
    if (byId(agents, agentId)?.conversationMode === "sessions_only") {
      if (
        event.integrationId &&
        readActiveIntegration(event.integrationId, userId, agentId)?.proactive
      )
        enqueueImMessage(
          event.integrationId,
          event.prompt.text,
          event.sourceKey,
          true,
          sessionId,
          event.id,
        );
      updateEvent(event.id, { status: "done", finishedAt: now() });
      return;
    }
    if (await publishNotice(event)) return;
    if (home.paused) {
      for (const notice of orderedEvents(sessionId, eq(H.status, "queued"), ne(H.kind, "input")))
        await publishNotice(notice);
      return;
    }
  }
  if (blockingUserRequest(sessionId) || (await hasPendingPiSessionWork(sessionId))) return;
  const agent = readVisibleAgent(userId, agentId);
  if (!agent) throw new HttpError("This agent is no longer available.", 404);
  if (event.integrationId && !readActiveIntegration(event.integrationId, userId, agentId))
    throw new HttpError("The messaging integration is no longer available.", 409);
  const session = byId(sessions, sessionId)!;
  const model = await resolveRunModel(
    userId,
    event.modelRefId ?? session.modelRefId,
    event.thinkingLevel ?? session.thinkingLevel,
  );
  if (!model.ok)
    throw new HttpError(
      "The agent's model is unavailable. Configure a usable model in Carmel.",
      400,
    );
  if (
    stopped ||
    byId(H, event.id)?.status !== "queued" ||
    getActiveAgentRunForSession(userId, sessionId)
  )
    return;
  const run = startDetachedAgentRun({
    agent,
    session,
    ...model.value,
    persistThinkingLevel: event.kind === "input" && event.thinkingLevel != null,
    promptInput: buildDispatchPrompt(event, sessionId),
    timezone: event.timezone ?? undefined,
    promptDelivery: {
      requestId: `home:${event.id}`,
      onSubmitted: (entryId) => safeRecordMemory(event, entryId),
      source: {
        homeEventId: event.id,
        origin: event.origin,
        ...(event.integrationId ? { integrationId: event.integrationId } : {}),
      },
    },
  });
  updateEvent(event.id, { status: "running", runId: run.runId });
  updateRows(IB, { status: "running", sessionId, runId: run.runId }, eq(IB.homeEventId, event.id));
  const pending = whenRunFinished(run)
    .then((result) => settleHomeEvent(event, result))
    .catch((e) =>
      updateEvent(event.id, {
        status: "failed",
        error: errorMessage(e, "Unable to save the reply."),
        finishedAt: now(),
      }),
    )
    .finally(() => jobs.delete(pending));
  jobs.add(pending);
  return run;
}

export async function dispatchHome(sessionId: string) {
  if (stopped || admitting.has(sessionId)) return;
  const home = findOne(AH, eq(AH.sessionId, sessionId));
  if (
    !home ||
    getActiveAgentRunForSession(home.userId, sessionId) ||
    findOne(H, and(eq(H.sessionId, sessionId), eq(H.status, "running")))
  )
    return;
  const event = orderedEvents(sessionId, inArray(H.status, ["preparing", "queued"]))[0];
  if (!event || event.status === "preparing") return;
  admitting.add(sessionId);
  try {
    return await launchHomeEventRun(home, event);
  } catch (error) {
    await settleHomeEvent(event, {
      outcome: "failed",
      detail: errorMessage(error, "Unable to start the reply."),
    });
  } finally {
    admitting.delete(sessionId);
  }
}

export async function recoverHomeEvents() {
  for (const event of findAll(H, eq(H.status, "preparing")))
    if (!event.integrationId)
      updateEvent(event.id, { status: "failed", error: "Input preparation was interrupted." });
  for (const event of findAll(H, eq(H.status, "running"))) {
    const settled = await withPiSession(
      event.sessionId,
      async (pi) =>
        (
          await pi.native.commit(
            (tx) => tx.submissionByRequest(pi.conversation.id, `home:${event.id}`),
            BACKGROUND_CONTEXT,
          )
        )?.status === "done",
    );
    await settleHomeEvent(
      event,
      settled
        ? { outcome: "succeeded" }
        : {
            outcome: "interrupted",
            detail:
              "The server restarted during this reply. Resume or stop it in Home before sending it again.",
          },
    );
  }
}

export function startHomeDispatcher() {
  if (dispatcherLoop) return;
  stopped = false;
  dispatcherLoop = startWakeLoop({
    topics: ["homes", "sessions"],
    sweepMs: 60_000,
    run() {
      for (const { sessionId } of db
        .selectDistinct({ sessionId: H.sessionId })
        .from(H)
        .where(inArray(H.status, ["preparing", "queued"]))
        .all())
        void dispatchHome(sessionId).catch((e) =>
          console.warn("Home dispatch failed:", errorMessage(e)),
        );
    },
    onError: (e) => console.warn("Home dispatcher tick failed:", errorMessage(e)),
  });
}

export function stopHomeDispatcher() {
  stopped = true;
  dispatcherLoop?.stop();
  dispatcherLoop = undefined;
}
export const drainHomeEvents = async () => void (await Promise.allSettled(jobs));
