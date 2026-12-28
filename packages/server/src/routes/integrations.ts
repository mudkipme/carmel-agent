import type { ApiKeyScope } from "@carmel-agent/shared";
import { agentConversationModeSchema, timezoneSchema } from "@carmel-agent/shared";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { AuthVariables } from "../auth.ts";
import { homeEvents, sessions } from "../db/schema.ts";
import { HttpError } from "../errors.ts";
import * as issues from "../issues/service.ts";
import * as knowledge from "../knowledge/service.ts";
import { createRouter, mount } from "../openapi/routes.ts";
import * as S from "../openapi/schemas.ts";
import { admitAgentRun } from "../runtime/agent-runtime.ts";
import * as runs from "../runtime/run-stream.ts";
import {
  readVisibleAgent,
  readVisibleAgents,
  readVisibleModelRefs,
  resolveConfiguredModel,
  readUsableModelRef,
} from "../services/agent-access.ts";
import { admitHomeInput, dispatchHome, queuedHomeInputs } from "../services/home-events.ts";
import { readHome, sessionHome } from "../services/agent-homes.ts";
import { readSessionMetadataForUser } from "../services/bootstrap.ts";
import { byId } from "../services/db-helpers.ts";
import { NO_PROVIDER_AUTH_MESSAGE } from "../services/model-context.ts";
import { prepareSessionRun } from "../services/session-launch.ts";
import { readSessionConnection } from "../services/session-snapshot.ts";
import { startSessionRun } from "./agent-runs.ts";

type Ctx = Context<{ Variables: AuthVariables }>;
function requireScope(c: Ctx, scope: ApiKeyScope) {
  const access = c.get("keyAccess");
  if (!access?.scopes.includes(scope)) throw new HttpError("Required scope: " + scope, 403);
  return access;
}

function target(c: Ctx, scope: ApiKeyScope) {
  const userId = c.get("user").id;
  const agentId = c.req.param("agentId")!;
  const access = requireScope(c, scope);
  const agent = access.agentIds.includes(agentId) && readVisibleAgent(userId, agentId);
  if (!agent) throw new HttpError("Agent not found.", 404);
  return { userId, agent };
}

function conversation(c: Ctx, scope: ApiKeyScope, sessionId: string) {
  const { userId, agent } = target(c, scope);
  const session = byId(sessions, sessionId);
  if (
    !session ||
    session.agentId !== agent.id ||
    session.userId !== userId ||
    session.taskId ||
    session.issueId ||
    session.archivedAt ||
    sessionHome(session.id)
  )
    throw new HttpError("Session not found.", 404);
  return { userId, agent, session };
}

function homeTarget(c: Ctx, scope: "sessions:read" | "agents:run") {
  const { userId, agent } = target(c, scope);
  if (agent.conversationMode === "sessions_only")
    throw new HttpError("Home is disabled for this agent.", 404);
  return { userId, agent, home: readHome(userId, agent.id) };
}

function visibleMessage(
  m: AgentMessage,
): { role: "user" | "assistant" | "notice"; text: string }[] {
  if (m.role === "homeNotice") return [{ role: "notice", text: m.text }];
  if (m.role !== "user" && m.role !== "assistant") return [];
  const text =
    typeof m.content === "string"
      ? m.content
      : m.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  return text ? [{ role: m.role, text }] : [];
}

async function snapshot(userId: string, sessionId: string) {
  const data = await readSessionConnection(userId, sessionId);
  if (!data) throw new HttpError("Session not found.", 404);
  const live = data.runProgress?.live?.generation?.message;
  return {
    active: data.activeRun,
    view: {
      messages: data.session.messages.flatMap(visibleMessage),
      modelRefId: data.session.modelRefId,
      thinkingLevel: data.session.thinkingLevel,
      queued: sessionHome(sessionId) ? queuedHomeInputs(sessionId) : undefined,
      busy: !!data.activeRun,
      waiting: !!data.userRequests?.some((r) => r.status === "pending"),
      partial: live ? visibleMessage(live)[0]?.text : undefined,
      error: data.runProgress?.errorMessage,
    },
  };
}

const eventResponse = {
  responses: {
    200: {
      description: "Session snapshot, partial text, committed messages and final snapshot",
      content: { "text/event-stream": { schema: { type: "string" as const } } },
    },
  },
};
async function streamConversation(c: Ctx, userId: string, sessionId: string) {
  const { active, view } = await snapshot(userId, sessionId);
  c.header("X-Accel-Buffering", "no");
  return streamSSE(c, async (s) => {
    const send = (data: unknown) => s.writeSSE({ data: JSON.stringify(data) });
    await send({ view });
    if (!active) return;
    const sub = runs.agentRunSubscription(userId, active.runId, active.eventCursor);
    let error: string | undefined;
    if (sub.status === 200) {
      await new Promise<void>((resolve) => {
        const unsubscribe = sub.subscribe({
          enqueue({ event }) {
            if (event.type === "live_update") {
              const live = runs.sessionRunSnapshot(userId, sessionId).runProgress?.live?.generation
                ?.message;
              if (live) void send({ partial: visibleMessage(live)[0]?.text ?? "" });
            } else if (event.type === "message_end") {
              const message = visibleMessage(event.message)[0];
              if (message) void send({ message });
            } else if (event.type === "turn_end" && event.errorMessage) error = event.errorMessage;
            else if (event.type === "run_finished" && event.result.outcome === "failed")
              error = event.result.detail ?? "Run failed.";
            return !s.aborted;
          },
          close: resolve,
        });
        s.onAbort(() => {
          unsubscribe();
          resolve();
        });
      });
    }
    if (!s.aborted) {
      const final = await snapshot(userId, sessionId);
      await send({ view: { ...final.view, error: error ?? final.view.error } });
    }
  });
}

export function createIntegrationRoutes() {
  const route = createRouter();
  const on = mount(route, "Integrations", {
    security: [{ carmelKey: [] }],
    errors: [400, 401, 403, 404, 409, 503],
  });
  const str = z.string();
  const messageFields = {
    text: str.trim().min(1).max(30000),
    timezone: timezoneSchema.optional(),
    modelRefId: str.min(1).optional(),
    thinkingLevel: S.ThinkingLevelSchema.optional(),
  };
  on(
    "GET /agents integrationAgents",
    {
      ok: z.object({
        scopes: z.array(str),
        agents: z.array(
          z.object({ id: str, name: str, conversationMode: z.enum(["home", "sessions_only"]) }),
        ),
      }),
    },
    (c) => {
      const { scopes, agentIds } = requireScope(c, "agents:read");
      return {
        scopes,
        agents: readVisibleAgents(c.get("user").id)
          .filter((a) => agentIds.includes(a.id))
          .map(({ id, name, conversationMode }) => ({
            id,
            name,
            conversationMode: agentConversationModeSchema.parse(conversationMode),
          })),
      };
    },
  );
  on(
    "GET /agents/{agentId}/chat-options integrationChatOptions",
    {
      ok: z.object({
        defaultModelRefId: str,
        models: z.array(
          z.object({
            id: str,
            label: str,
            thinkingLevels: z.array(S.ThinkingLevelSchema),
            defaultThinkingLevel: S.ThinkingLevelSchema,
          }),
        ),
      }),
    },
    (c) => {
      const { userId, agent } = target(c, "agents:read");
      return {
        defaultModelRefId: agent.defaultModelRefId,
        models: readVisibleModelRefs(userId).map((ref) => {
          const model = resolveConfiguredModel(ref);
          return {
            id: ref.id,
            label: ref.label,
            thinkingLevels: getSupportedThinkingLevels(model),
            defaultThinkingLevel: clampThinkingLevel(model, agent.defaultThinkingLevel),
          };
        }),
      };
    },
  );
  on(
    "GET /agents/{agentId}/sessions integrationSessions",
    { ok: z.array(z.object({ id: str, title: str, updatedAt: z.number(), busy: z.boolean() })) },
    (c) => {
      const { userId, agent } = target(c, "sessions:read");
      return readSessionMetadataForUser(userId)
        .filter((s) => s.agentId === agent.id && !s.home)
        .map(({ id, title, updatedAt }) => ({
          id,
          title,
          updatedAt,
          busy: !!runs.getActiveAgentRunForSession(userId, id),
        }));
    },
  );
  on(
    "POST /agents/{agentId}/runs integrationRun",
    {
      body: z.strictObject({
        sessionId: str.min(1).optional(),
        ...messageFields,
      }),
      ok: z.object({ sessionId: str, runId: str }),
    },
    async (c) => {
      const { sessionId, text, timezone, modelRefId, thinkingLevel } = c.req.valid("json");
      const promptInput = { text };
      if (sessionId) {
        const { userId, agent, session } = conversation(c, "agents:run", sessionId);
        const run = await startSessionRun(userId, agent, session, {
          promptInput,
          timezone,
          modelRefId,
          thinkingLevel,
        });
        return { sessionId, runId: run.runId };
      }
      const { userId, agent } = target(c, "agents:run");
      const prepared = await prepareSessionRun({
        userId,
        agent,
        modelRefId,
        thinkingLevel,
        session: { title: text.split("\n")[0]!.slice(0, 80) },
      });
      if (!prepared.ok)
        throw new HttpError(
          prepared.reason === "not_found" ? "Model not found." : NO_PROVIDER_AUTH_MESSAGE,
          400,
        );
      const run = admitAgentRun({ ...prepared.value, promptInput, timezone });
      return { sessionId: prepared.value.session.id, runId: run.runId };
    },
  );
  on("POST /agents/{agentId}/sessions/{id}/abort integrationAbort", { ok: true }, (c) => {
    const { userId, session } = conversation(c, "agents:run", c.req.param("id"));
    const run = runs.getActiveAgentRunForSession(userId, session.id);
    if (run) runs.abortAgentRun(userId, run.runId);
  });
  on(
    "GET /agents/{agentId}/sessions/{id} integrationSession",
    {
      ok: z.object({
        messages: z.array(z.object({ role: z.enum(["user", "assistant", "notice"]), text: str })),
        modelRefId: str,
        thinkingLevel: S.ThinkingLevelSchema,
        busy: z.boolean(),
        waiting: z.boolean(),
        partial: str.optional(),
        error: str.optional(),
      }),
    },
    async (c) => {
      const { userId, session } = conversation(c, "sessions:read", c.req.param("id"));
      return (await snapshot(userId, session.id)).view;
    },
  );
  on("GET /agents/{agentId}/sessions/{id}/events integrationEvents", eventResponse, (c) => {
    const { userId, session } = conversation(c, "sessions:read", c.req.param("id"));
    return streamConversation(c, userId, session.id);
  });
  on("GET /agents/{agentId}/home/events integrationHomeEvents", eventResponse, (c) => {
    const { userId, home } = homeTarget(c, "sessions:read");
    if (home) return streamConversation(c, userId, home.sessionId);
    return streamSSE(c, async (s) => {
      await s.writeSSE({
        data: JSON.stringify({ view: { messages: [], busy: false, waiting: false } }),
      });
    });
  });
  on(
    "POST /agents/{agentId}/home/messages integrationHomeMessage",
    {
      body: z.strictObject({ ...messageFields, requestId: str.min(1).max(200) }),
      status: 202,
      ok: z.object({ eventId: str }),
    },
    async (c) => {
      const { userId, agent } = homeTarget(c, "agents:run");
      const { text, requestId, modelRefId, thinkingLevel, timezone } = c.req.valid("json");
      if (modelRefId && !readUsableModelRef(userId, modelRefId))
        throw new HttpError("Model not found.", 404);
      const event = admitHomeInput(userId, agent.id, {
        sourceKey: "integration:" + requestId,
        origin: "web",
        prompt: { text },
        modelRefId,
        thinkingLevel,
        timezone,
      });
      await dispatchHome(event.sessionId);
      const result = byId(homeEvents, event.id);
      if (result?.status === "failed")
        throw new HttpError(result.error || "Home could not start the reply.", 400);
      return { eventId: event.id };
    },
  );
  on("POST /agents/{agentId}/home/abort integrationAbortHome", { ok: true }, (c) => {
    const { userId, home } = homeTarget(c, "agents:run");
    const run = home && runs.getActiveAgentRunForSession(userId, home.sessionId);
    if (run) runs.abortAgentRun(userId, run.runId);
  });
  on(
    "POST /agents/{agentId}/knowledge/search integrationSearch",
    { body: S.KnowledgeSearchRequestSchema, ok: S.KnowledgeSearchResultSchema },
    (c) => {
      const { userId, agent } = target(c, "knowledge:read");
      return knowledge.searchKnowledge(userId, agent.id, c.req.valid("json"), c.req.raw.signal);
    },
  );
  on(
    "POST /agents/{agentId}/knowledge/read integrationRead",
    { body: S.KnowledgeReadRequestSchema, ok: S.KnowledgeDocumentSchema },
    (c) => {
      const { userId, agent } = target(c, "knowledge:read");
      return knowledge.readKnowledge(userId, agent.id, c.req.valid("json"));
    },
  );
  on("GET /agents/{agentId}/tasks integrationTasks", { ok: z.array(S.IssueSchema) }, (c) => {
    const { userId, agent } = target(c, "tasks:read");
    return issues.readIssues(userId, agent.id);
  });
  on(
    "POST /agents/{agentId}/tasks integrationCreateTask",
    { body: S.IssueCreateRequestSchema, ok: S.IssueDetailSchema, status: 201 },
    (c) => {
      const { userId, agent } = target(c, "tasks:write");
      const body = c.req.valid("json");
      if (body.queue) requireScope(c, "agents:run");
      return issues.createIssue(userId, agent.id, body);
    },
  );
  on(
    "POST /agents/{agentId}/tasks/{id}/updates integrationUpdateTask",
    { body: S.IssueNoteRequestSchema, ok: S.IssueDetailSchema },
    (c) => {
      const { userId, agent } = target(c, "tasks:write");
      requireScope(c, "agents:run");
      return issues.sendIssueUpdate(userId, agent.id, c.req.param("id"), c.req.valid("json").body);
    },
  );
  return route;
}
