import type { ApiKeyScope } from "@carmel-agent/shared";
import { timezoneSchema } from "@carmel-agent/shared";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { AuthVariables } from "../auth.ts";
import { sessions } from "../db/schema.ts";
import { HttpError } from "../errors.ts";
import * as issues from "../issues/service.ts";
import * as knowledge from "../knowledge/service.ts";
import { createRouter, mount } from "../openapi/routes.ts";
import * as S from "../openapi/schemas.ts";
import { admitAgentRun } from "../runtime/agent-runtime.ts";
import * as runs from "../runtime/run-stream.ts";
import { readVisibleAgent, readVisibleAgents } from "../services/agent-access.ts";
import { sessionHome } from "../services/agent-homes.ts";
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

function visibleMessage(m: AgentMessage) {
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
      busy: !!data.activeRun,
      waiting: !!data.userRequests?.some((r) => r.status === "pending"),
      partial: live ? visibleMessage(live)[0]?.text : undefined,
      error: data.runProgress?.errorMessage,
    },
  };
}

export function createIntegrationRoutes() {
  const route = createRouter();
  const on = mount(route, "Integrations", {
    security: [{ carmelKey: [] }],
    errors: [400, 401, 403, 404, 409, 503],
  });
  const str = z.string();
  on(
    "GET /agents integrationAgents",
    { ok: z.object({ scopes: z.array(str), agents: z.array(z.object({ id: str, name: str })) }) },
    (c) => {
      const { scopes, agentIds } = requireScope(c, "agents:read");
      return {
        scopes,
        agents: readVisibleAgents(c.get("user").id)
          .filter((a) => agentIds.includes(a.id))
          .map(({ id, name }) => ({ id, name })),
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
        text: str.trim().min(1).max(30000),
        timezone: timezoneSchema.optional(),
      }),
      ok: z.object({ sessionId: str, runId: str }),
    },
    async (c) => {
      const { sessionId, text, timezone } = c.req.valid("json");
      const promptInput = { text };
      if (sessionId) {
        const { userId, agent, session } = conversation(c, "agents:run", sessionId);
        const run = await startSessionRun(userId, agent, session, { promptInput, timezone });
        return { sessionId, runId: run.runId };
      }
      const { userId, agent } = target(c, "agents:run");
      const prepared = await prepareSessionRun({
        userId,
        agent,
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
        messages: z.array(z.object({ role: z.enum(["user", "assistant"]), text: str })),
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
  on(
    "GET /agents/{agentId}/sessions/{id}/events integrationEvents",
    {
      responses: {
        200: {
          description: "Session snapshot, partial text, committed messages and final snapshot",
          content: { "text/event-stream": { schema: { type: "string" } } },
        },
      },
    },
    async (c) => {
      const { userId, session } = conversation(c, "sessions:read", c.req.param("id"));
      const { active, view } = await snapshot(userId, session.id);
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
                  const live = runs.sessionRunSnapshot(userId, session.id).runProgress?.live
                    ?.generation?.message;
                  if (live) void send({ partial: visibleMessage(live)[0]?.text ?? "" });
                } else if (event.type === "message_end") {
                  const message = visibleMessage(event.message)[0];
                  if (message) void send({ message });
                } else if (event.type === "turn_end" && event.errorMessage)
                  error = event.errorMessage;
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
          const final = await snapshot(userId, session.id);
          await send({ view: { ...final.view, error: error ?? final.view.error } });
        }
      });
    },
  );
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
