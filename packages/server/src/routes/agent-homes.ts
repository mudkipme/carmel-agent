import { z } from "zod";
import { and, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { agentRunRequestSchema } from "@carmel-agent/shared";
import * as S from "../openapi/schemas.ts";
import { createRouter, mount } from "../openapi/routes.ts";
import { db } from "../db/index.ts";
import { imOutbox } from "../db/im-schema.ts";
import { agentHomes, homeEvents, issues, sessions, userRequests } from "../db/schema.ts";
import { now } from "../db/seed.ts";
import { HttpError } from "../errors.ts";
import { getActiveSessionIdsForUser } from "../runtime/run-stream.ts";
import { readVisibleAgent } from "../services/agent-access.ts";
import * as homes from "../services/agent-homes.ts";
import { byId, updateRows } from "../services/db-helpers.ts";
import * as homeEventsSvc from "../services/home-events.ts";
import { readSessionSnapshot } from "../services/session-snapshot.ts";

export function createHomeRoutes() {
  const route = createRouter();
  const on = mount(route, "Agents", { errors: [400, 404, 409], okDesc: "Successful operation" });

  on(
    "GET /homes listHomeSummaries",
    { summary: "List private Home unread and work state", ok: z.array(S.HomeSummarySchema) },
    (c) => {
      const userId = c.get("user").id;
      const homeRows = db
        .select({ home: agentHomes, updatedAt: sessions.updatedAt })
        .from(agentHomes)
        .innerJoin(sessions, eq(sessions.id, agentHomes.sessionId))
        .where(eq(agentHomes.userId, userId))
        .all();
      const homeByAgent = new Map(homeRows.map((row) => [row.home.agentId, row]));
      const homeSessionIds = new Set(homeRows.map((row) => row.home.sessionId));

      const activeIds = getActiveSessionIdsForUser(userId);
      const activeIdSet = new Set(activeIds);
      const runningByAgent = new Map<string, string[]>();
      if (activeIds.length) {
        const activeSessions = db
          .select({
            id: sessions.id,
            agentId: sessions.agentId,
            issueId: sessions.issueId,
            archivedAt: sessions.archivedAt,
          })
          .from(sessions)
          .where(and(eq(sessions.userId, userId), inArray(sessions.id, activeIds)))
          .all();
        for (const s of activeSessions) {
          if (homeSessionIds.has(s.id) || s.issueId || s.archivedAt) continue;
          const list = runningByAgent.get(s.agentId) ?? [];
          list.push(s.id);
          runningByAgent.set(s.agentId, list);
        }
      }

      const ts = now();
      const pendingRequestRows = db
        .select({
          sessionId: sessions.id,
          agentId: sessions.agentId,
          issueId: sessions.issueId,
        })
        .from(userRequests)
        .innerJoin(sessions, eq(sessions.id, userRequests.sessionId))
        .where(
          and(
            eq(sessions.userId, userId),
            isNull(sessions.archivedAt),
            or(
              and(eq(userRequests.status, "pending"), gt(userRequests.expiresAt, ts)),
              eq(userRequests.delivery, "pending"),
            ),
          ),
        )
        .all();
      const attentionByAgent = new Map<string, Set<string>>();
      const homeAttentionAgents = new Set<string>();
      for (const row of pendingRequestRows) {
        if (homeSessionIds.has(row.sessionId)) {
          homeAttentionAgents.add(row.agentId);
          continue;
        }
        if (row.issueId) continue;
        let set = attentionByAgent.get(row.agentId);
        if (!set) {
          set = new Set();
          attentionByAgent.set(row.agentId, set);
        }
        set.add(row.sessionId);
      }

      const issueRows = db
        .select({ agentId: issues.agentId, status: issues.status })
        .from(issues)
        .where(
          and(
            eq(issues.userId, userId),
            or(
              inArray(issues.status, [
                "proposed",
                "in_progress",
                "in_review",
                "needs_input",
                "blocked",
              ]),
              and(
                inArray(issues.status, ["backlog", "todo"]),
                inArray(issues.lastRunOutcome, ["failed", "interrupted", "cancelled"]),
              ),
            ),
          ),
        )
        .all();
      const issueRunningAgents = new Set<string>();
      const issueAttentionCount = new Map<string, number>();
      for (const row of issueRows) {
        if (row.status === "in_progress") issueRunningAgents.add(row.agentId);
        else issueAttentionCount.set(row.agentId, (issueAttentionCount.get(row.agentId) ?? 0) + 1);
      }

      const agentIds = new Set<string>([
        ...homeByAgent.keys(),
        ...runningByAgent.keys(),
        ...attentionByAgent.keys(),
        ...issueRunningAgents,
        ...issueAttentionCount.keys(),
      ]);

      return [...agentIds]
        .filter((agentId) => readVisibleAgent(userId, agentId))
        .map((agentId) => {
          const homeRow = homeByAgent.get(agentId);
          const sessionId = homeRow?.home.sessionId ?? "";
          const runningSessionIds = runningByAgent.get(agentId) ?? [];
          const attentionSessionIds = [...(attentionByAgent.get(agentId) ?? [])];
          const tasksAttentionCount = issueAttentionCount.get(agentId) ?? 0;
          return {
            agentId,
            sessionId,
            unread: homeRow
              ? Math.max(homeRow.home.updatedAt, homeRow.updatedAt) > homeRow.home.lastReadAt
              : false,
            working:
              (sessionId ? activeIdSet.has(sessionId) : false) || issueRunningAgents.has(agentId),
            needsAttention: tasksAttentionCount > 0 || homeAttentionAgents.has(agentId),
            ...(runningSessionIds.length ? { runningSessionIds } : {}),
            ...(attentionSessionIds.length ? { attentionSessionIds } : {}),
            ...(tasksAttentionCount ? { tasksAttentionCount } : {}),
          };
        });
    },
  );

  on(
    "PATCH /agents/{agentId}/home/read readAgentHome",
    {
      summary: "Mark observed Home history read",
      body: z.object({ readAt: z.number().int().min(0) }).strict(),
      ok: true,
    },
    (c) => {
      const home = homes.readHome(c.get("user").id, c.req.param("agentId"));
      if (home)
        updateRows(
          agentHomes,
          {
            lastReadAt: Math.max(home.lastReadAt, Math.min(Date.now(), c.req.valid("json").readAt)),
          },
          eq(agentHomes.sessionId, home.sessionId),
        );
    },
  );

  on(
    "POST /agents/{agentId}/home/resume resumeAgentHome",
    { summary: "Resume automated Home updates", ok: true },
    async (c) => {
      const home = homes.readHome(c.get("user").id, c.req.param("agentId"));
      if (!home) return;
      updateRows(agentHomes, { paused: false }, eq(agentHomes.sessionId, home.sessionId));
      await homeEventsSvc.dispatchHome(home.sessionId);
    },
  );

  on(
    "GET /agents/{agentId}/home getAgentHome",
    { summary: "Read Home and pending input/delivery state", ok: S.HomeStatusSchema },
    (c) => {
      const home = homes.readHome(c.get("user").id, c.req.param("agentId"));
      if (!home) return { home: null, events: [], deliveries: [] };
      const latest = db
        .select({ id: homeEvents.id, status: homeEvents.status })
        .from(homeEvents)
        .where(
          and(
            eq(homeEvents.sessionId, home.sessionId),
            inArray(homeEvents.kind, ["input", "issue", "collaboration"]),
            inArray(homeEvents.status, ["done", "failed", "interrupted", "cancelled"]),
          ),
        )
        .orderBy(
          desc(sql`coalesce(${homeEvents.finishedAt}, ${homeEvents.createdAt})`),
          desc(sql`rowid`),
        )
        .limit(1)
        .get();
      const latestFailed = latest?.status === "failed" || latest?.status === "interrupted";
      const webPrefix = `${home.sessionId}:web:`;
      const events = db
        .select()
        .from(homeEvents)
        .where(
          and(
            eq(homeEvents.sessionId, home.sessionId),
            inArray(homeEvents.status, ["preparing", "queued", "running", "failed", "interrupted"]),
          ),
        )
        .orderBy(desc(homeEvents.createdAt), desc(sql`rowid`))
        .limit(30)
        .all()
        .map(({ id, sourceKey, status, error, errorDismissedAt, createdAt, kind, prompt }) => ({
          id,
          requestId: sourceKey.startsWith(webPrefix)
            ? sourceKey.slice(webPrefix.length)
            : undefined,
          status,
          createdAt,
          kind,
          error: latestFailed && id === latest?.id && !errorDismissedAt ? error : undefined,
          ...(kind === "input" && (status === "queued" || status === "preparing")
            ? {
                preview: prompt.text.replace(/\s+/gu, " ").trim().slice(0, 160),
                ...(prompt.images?.length ? { imageCount: prompt.images.length } : {}),
                ...(prompt.references?.length ? { referenceCount: prompt.references.length } : {}),
              }
            : {}),
        }));
      const session = byId(sessions, home.sessionId);
      const deliveries = db
        .select({
          id: imOutbox.id,
          status: imOutbox.status,
          error: imOutbox.error,
          eventId: imOutbox.homeEventId,
        })
        .from(imOutbox)
        .innerJoin(homeEvents, eq(homeEvents.id, imOutbox.homeEventId))
        .where(eq(homeEvents.sessionId, home.sessionId))
        .orderBy(desc(imOutbox.createdAt))
        .limit(10)
        .all();
      return {
        home: { ...home, activityAt: Math.max(home.updatedAt, session?.updatedAt ?? 0) },
        events,
        deliveries,
      };
    },
  );

  on(
    "POST /agents/{agentId}/home/events/{eventId}/dismiss dismissAgentHomeError",
    { summary: "Dismiss a Home failure notice", ok: true },
    (c) => {
      const home = homes.readHome(c.get("user").id, c.req.param("agentId"));
      if (home)
        updateRows(
          homeEvents,
          { errorDismissedAt: now() },
          and(eq(homeEvents.id, c.req.param("eventId")), eq(homeEvents.sessionId, home.sessionId)),
        );
    },
  );

  on(
    "POST /agents/{agentId}/home ensureAgentHome",
    {
      summary: "Create or adopt Home without running the model",
      ok: z.object({ home: z.object({ sessionId: z.string() }), session: S.SessionSchema }),
    },
    async (c) => {
      const home = homes.ensureHome(c.get("user").id, c.req.param("agentId"));
      const session = await readSessionSnapshot(c.get("user").id, home.sessionId);
      if (!session) throw new HttpError("Session not found.", 404);
      return { home, session };
    },
  );

  on(
    "POST /agents/{agentId}/home/reset resetAgentHome",
    { summary: "Begin fresh model context while retaining history", ok: true },
    (c) => homes.resetHome(c.get("user").id, c.req.param("agentId")),
  );

  on(
    "POST /agents/{agentId}/home/clear clearAgentHome",
    {
      summary: "Clear Home conversation history while keeping memory and background work",
      ok: true,
    },
    (c) => homes.clearHome(c.get("user").id, c.req.param("agentId")),
  );

  on(
    "POST /agents/{agentId}/home/move-to-session moveHomeToSession",
    {
      summary:
        "Fork the current Home conversation into a standalone session and reset Home context",
      status: 201,
      ok: [S.SessionSchema, "Created session"],
    },
    (c) => homes.moveHomeToSession(c.get("user").id, c.req.param("agentId")),
  );

  on(
    "POST /agents/{agentId}/home/messages sendHomeMessage",
    {
      summary: "Queue origin-aware Home input",
      body: agentRunRequestSchema.extend({ requestId: z.string().min(1).max(200) }),
      status: 202,
      ok: z.object({ eventId: z.string(), runId: z.string().optional() }),
    },
    async (c) => {
      const input = c.req.valid("json");
      if (!input.promptInput) throw new HttpError("A message is required.", 400);
      const event = homeEventsSvc.admitHomeInput(c.get("user").id, c.req.param("agentId"), {
        sourceKey: `web:${input.requestId}`,
        origin: "web",
        prompt: input.promptInput,
        modelRefId: input.modelRefId,
        thinkingLevel: input.thinkingLevel,
        timezone: input.timezone,
      });
      const run = await homeEventsSvc.dispatchHome(event.sessionId);
      return { eventId: event.id, runId: run?.runId };
    },
  );

  on(
    "POST /agents/{agentId}/home/stop stopAgentHome",
    { summary: "Stop Home and clear pending user inputs across channels", ok: true },
    (c) => homeEventsSvc.stopHome(c.get("user").id, c.req.param("agentId")),
  );

  return route;
}
