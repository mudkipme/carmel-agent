import { z } from "zod";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AgentRunRequest, PromptInput } from "@carmel-agent/shared";
import * as S from "../openapi/schemas.ts";
import {
  activeRunConflict,
  createRouter,
  json,
  mount,
  RouteResponseError,
} from "../openapi/routes.ts";
import { agentHomes, agents, collaborations, sessions } from "../db/schema.ts";
import { errorMessage, HttpError } from "../errors.ts";
import { endScheduleWait } from "../runtime/task-scheduler.ts";
import * as runtime from "../runtime/agent-runtime.ts";
import * as stream from "../runtime/run-stream.ts";
import { readVisibleAgent } from "../services/agent-access.ts";
import { waitingScheduleRun } from "../services/agent-tasks.ts";
import { sessionHome } from "../services/agent-homes.ts";
import { byId, columnValues, updateRows } from "../services/db-helpers.ts";
import * as homeEvents from "../services/home-events.ts";
import { NO_PROVIDER_AUTH_MESSAGE, resolveRunModel } from "../services/model-context.ts";
import { withPiSession } from "../services/pi-session-storage.ts";
import { resolvePromptReferences, type ResolvedReferences } from "../services/prompt-references.ts";
import { readSessionConnection } from "../services/session-snapshot.ts";
import { blockingUserRequest } from "../services/user-requests.ts";

export function createAgentRunRoutes() {
  const route = createRouter();
  const onS = mount(route, "Sessions");
  const onR = mount(route, "Runs");

  onS(
    "GET /agents/{id}/active-sessions listActiveSessions",
    {
      ok: [z.object({ sessionIds: z.array(z.string()) }), "Active listed session IDs"],
      errors: [404],
    },
    (c) => {
      const userId = c.get("user").id;
      const agent = requireVisibleAgent(userId, c.req.param("id"));
      const activeIds = stream.getActiveSessionIdsForUser(userId);
      if (!activeIds.length) return { sessionIds: [] };
      return {
        sessionIds: columnValues(
          sessions,
          sessions.id,
          and(
            inArray(sessions.id, activeIds),
            eq(sessions.userId, userId),
            eq(sessions.agentId, agent.id),
            isNull(sessions.archivedAt),
            isNull(sessions.taskId),
            isNull(sessions.issueId),
          ),
        ),
      };
    },
  );

  onR("POST /agent-runs/{runId}/abort abortAgentRun", { ok: true, errors: [404] }, (c) => {
    if (!runtime.abortAgentRun(c.get("user").id, c.req.param("runId")))
      throw new HttpError("Agent run not found.", 404);
  });

  onS(
    "GET /sessions/{id}/connection getSessionConnection",
    { ok: [S.SessionConnectionSchema, "Transcript"], errors: [404] },
    async (c) => {
      const connection = await readSessionConnection(c.get("user").id, c.req.param("id"));
      if (!connection) throw new HttpError("Session not found.", 404);
      return connection;
    },
  );

  onS(
    "POST /sessions/{id}/abort abortSession",
    {
      description: "Stop an active run or settle saved Durable work after a restart.",
      ok: true,
      errors: [404, 409],
    },
    async (c) => {
      const userId = c.get("user").id;
      const sessionId = c.req.param("id");
      const session = requireOwnedSession(userId, sessionId);
      if (session.issueId) throw new HttpError("Stop the attempt from the issue.", 409);
      const home = sessionHome(sessionId);
      if (home) return void (await homeEvents.stopHome(userId, home.agentId));
      updateRows(collaborations, { waiting: false }, eq(collaborations.sourceSessionId, sessionId));
      if (session.taskId) endScheduleWait(sessionId, { outcome: "cancelled" });
      await withPiSession(sessionId, async (pi) => {
        const active = runtime.getActiveAgentRunForSession(userId, sessionId);
        if (active) return void runtime.abortAgentRun(userId, active.runId);
        const stopping = stream.createActiveAgentRun({
          runId: crypto.randomUUID(),
          userId,
          sessionId,
          abort: () => {},
        });
        try {
          await pi.conversation.abort(BACKGROUND_CONTEXT, { background: true });
        } finally {
          stream.finishAgentRun(stopping);
        }
      });
    },
  );

  onR(
    "POST /agents/{id}/run startAgentRun",
    {
      body: S.AgentRunRequestSchema,
      ok: [
        z.object({ runId: z.string() }),
        "Run admitted. Subscribe to its events through /api/updates.",
      ],
      errors: [400, 404],
      responses: {
        202: json(
          z.object({ eventId: z.string(), runId: z.string().optional() }),
          "Home input queued.",
        ),
        409: activeRunConflict,
      },
    },
    async (c) => {
      const userId = c.get("user").id;
      const agent = requireVisibleAgent(userId, c.req.param("id"));
      const body = c.req.valid("json");
      const session = requireOwnedSession(userId, body.sessionId, agent.id);
      if (session.issueId) throw new HttpError("Start a new attempt from the issue.", 409);
      if (sessionHome(session.id) && body.promptInput) {
        const event = homeEvents.admitHomeInput(userId, agent.id, {
          sourceKey: `web:${crypto.randomUUID()}`,
          origin: "web",
          prompt: body.promptInput,
          modelRefId: body.modelRefId,
          thinkingLevel: body.thinkingLevel,
          timezone: body.timezone,
        });
        const run = await homeEvents.dispatchHome(event.sessionId);
        return c.json({ eventId: event.id, runId: run?.runId }, 202);
      }
      const run = await startSessionRun(userId, agent, session, body);
      c.header("x-agent-run-id", run.runId);
      return { runId: run.runId };
    },
  );

  onR(
    "POST /sessions/{id}/queue queueSessionInput",
    {
      body: S.SessionQueueInputRequestSchema,
      ok: [
        z.object({ id: z.string(), mode: z.enum(["steer", "followUp"]) }),
        "Successful operation",
      ],
      errors: [400, 404, 409],
    },
    async (c) => {
      const userId = c.get("user").id;
      const session = requireOwnedSession(userId, c.req.param("id"));
      if (session.issueId) throw new HttpError("Send updates from the issue.", 409);
      const agent = requireVisibleAgent(userId, session.agentId);
      if (blockingUserRequest(session.id))
        throw new HttpError("Respond to the pending request before sending another message.", 409);
      if (!runtime.getActiveAgentRunForSession(userId, session.id))
        throw new HttpError("Session does not have an active run.", 409);
      const body = c.req.valid("json");
      const { promptInput, resolvedReferences } = await preparePrompt(
        userId,
        agent,
        session.id,
        body.promptInput,
        true,
      );
      const queued = await runtime.queueAgentRunInput(session.id, {
        promptInput: promptInput!,
        resolvedReferences,
        mode: body.mode,
      });
      if (!queued) throw new HttpError("Session does not have an active run.", 409);
      return { id: queued.id, mode: queued.mode };
    },
  );

  onR(
    "DELETE /sessions/{id}/queue/{itemId} cancelQueuedSessionInput",
    { ok: true, errors: [404, 409] },
    (c) =>
      mutateQueueItem(
        c.get("user").id,
        c.req.param("id"),
        c.req.param("itemId"),
        "Queued message is no longer pending.",
        homeEvents.cancelQueuedHomeInput,
        runtime.cancelQueuedAgentInput,
      ),
  );

  onR(
    "POST /sessions/{id}/queue/{itemId}/promote promoteQueuedSessionInput",
    { ok: true, errors: [404, 409] },
    (c) => {
      const userId = c.get("user").id;
      const session = requireOwnedSession(userId, c.req.param("id"));
      const agent = requireVisibleAgent(userId, session.agentId);
      return mutateQueueItem(
        userId,
        session.id,
        c.req.param("itemId"),
        "Queued message cannot be steered now.",
        (sid, itemId) =>
          homeEvents.promoteQueuedHomeInput(sid, itemId, async (rawPrompt) => {
            const promptInput = runtime.normalizePromptInput(rawPrompt);
            if (!promptInput) return undefined;
            const resolvedReferences = promptInput.references?.length
              ? await resolvePromptReferences(userId, agent, sid, promptInput.references)
              : undefined;
            return runtime.queueAgentRunInput(sid, {
              promptInput,
              resolvedReferences,
              mode: "steer",
            });
          }),
        runtime.promoteQueuedAgentInput,
      );
    },
  );

  onR(
    "POST /sessions/{id}/queue/{itemId}/move moveQueuedSessionInput",
    { body: S.SessionQueueMoveRequestSchema, ok: true, errors: [404, 409] },
    (c) => {
      const { direction } = c.req.valid("json");
      return mutateQueueItem(
        c.get("user").id,
        c.req.param("id"),
        c.req.param("itemId"),
        "Queued message could not be reordered.",
        (sid, itemId) => homeEvents.moveQueuedHomeInput(sid, itemId, direction),
        (sid, itemId) => runtime.reorderQueuedAgentInput(sid, itemId, direction),
      );
    },
  );

  return route;
}

async function mutateQueueItem(
  userId: string,
  sessionId: string,
  itemId: string,
  conflictMsg: string,
  homeOp: (sessionId: string, itemId: string) => boolean | Promise<boolean>,
  agentOp: (sessionId: string, itemId: string) => Promise<boolean>,
) {
  const session = requireOwnedSession(userId, sessionId);
  const done =
    (sessionHome(session.id) && (await homeOp(session.id, itemId))) ||
    (await agentOp(session.id, itemId));
  if (!done) throw new HttpError(conflictMsg, 409);
}

function requireVisibleAgent(userId: string, agentId: string) {
  const agent = readVisibleAgent(userId, agentId);
  if (!agent) throw new HttpError("Agent not found.", 404);
  return agent;
}

function requireOwnedSession(userId: string, sessionId: string | undefined, agentId?: string) {
  const session = sessionId ? byId(sessions, sessionId) : undefined;
  if (!session || session.userId !== userId || (agentId && session.agentId !== agentId))
    throw new HttpError("Session not found.", 404);
  return session;
}

function assertCanStartRun(userId: string, sessionId: string, hasPrompt: boolean) {
  const active = runtime.getActiveAgentRunForSession(userId, sessionId);
  if (active)
    throw new RouteResponseError(
      409,
      { error: "Session already has an active agent run.", ...active },
      { "x-agent-run-id": active.runId },
    );
  const waiting = blockingUserRequest(sessionId);
  if (waiting && (waiting.status === "pending" || hasPrompt))
    throw new HttpError("Respond to the pending request before sending another message.", 409);
}

async function preparePrompt(
  userId: string,
  agent: typeof agents.$inferSelect,
  sessionId: string,
  rawPrompt: PromptInput | undefined,
  required = false,
): Promise<{ promptInput?: PromptInput; resolvedReferences?: ResolvedReferences }> {
  try {
    const promptInput = runtime.normalizePromptInput(rawPrompt);
    if (required && !promptInput) throw new HttpError("A message is required.", 400);
    const resolvedReferences = promptInput?.references?.length
      ? await resolvePromptReferences(userId, agent, sessionId, promptInput.references)
      : undefined;
    return { promptInput, resolvedReferences };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(errorMessage(err), 400);
  }
}

export async function startSessionRun(
  userId: string,
  agent: typeof agents.$inferSelect,
  session: typeof sessions.$inferSelect,
  body: AgentRunRequest,
) {
  if (session.taskId && waitingScheduleRun(session.id))
    throw new HttpError(
      "Stop the wait or let the agent reply before continuing this schedule.",
      409,
    );
  assertCanStartRun(userId, session.id, !!body.promptInput);

  const model = await resolveRunModel(
    userId,
    body.modelRefId ?? session.modelRefId,
    body.thinkingLevel ?? session.thinkingLevel,
  );
  if (!model.ok)
    throw new HttpError(
      model.reason === "not_found" ? "Model not found." : NO_PROVIDER_AUTH_MESSAGE,
      model.reason === "not_found" ? 404 : 400,
    );
  const { promptInput, resolvedReferences } = await preparePrompt(
    userId,
    agent,
    session.id,
    body.promptInput,
  );

  const currentSession = requireOwnedSession(userId, session.id, agent.id);
  assertCanStartRun(userId, currentSession.id, !!body.promptInput);
  if (currentSession.revision !== session.revision)
    throw new HttpError("Session changed while preparing the agent run. Retry the request.", 409);

  const run = runtime.admitAgentRun({
    agent,
    session: currentSession,
    ...model.value,
    persistThinkingLevel: body.thinkingLevel !== undefined,
    promptInput,
    resolvedReferences,
    timezone: body.timezone,
  });
  if (sessionHome(currentSession.id))
    updateRows(agentHomes, { paused: false }, eq(agentHomes.sessionId, currentSession.id));
  return run;
}
