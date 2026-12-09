import { z } from "zod";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import type { Context } from "hono";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import * as Shared from "@carmel-agent/shared";
import * as S from "../openapi/schemas.ts";
import {
  activeRunConflict,
  createRouter,
  image,
  mount,
  queryParam,
  RouteResponseError,
  safeEntryConflict,
} from "../openapi/routes.ts";
import type { AuthVariables } from "../auth.ts";
import { db } from "../db/index.ts";
import { modelRefs, sessions } from "../db/schema.ts";
import { id, now } from "../db/seed.ts";
import { HttpError } from "../errors.ts";
import { checkCutPoint, describeCutPointRejection } from "../effectors/branch-integrity.ts";
import { invalidateHomeMemorySources } from "../home-memory/index.ts";
import { importOpenWebuiSessions } from "../import/open-webui.ts";
import { serializeSession, sessionMetadataSerializer } from "../serializers.ts";
import { readActiveRunLeaseForSession } from "../services/active-run-lease.ts";
import * as access from "../services/agent-access.ts";
import { sessionHome } from "../services/agent-homes.ts";
import { readSessionMetadataForUser } from "../services/bootstrap.ts";
import * as piStorage from "../services/pi-session-storage.ts";
import { insertSession } from "../services/session-launch.ts";
import { searchGlobalSessions } from "../services/session-search.ts";
import { readSessionSnapshot } from "../services/session-snapshot.ts";
import {
  loadOwnedSession,
  loadSession,
  type SessionWithMessages,
} from "../services/session-store.ts";
import { blockingUserRequest } from "../services/user-requests.ts";
import { assertNoActiveRun } from "./active-run-conflict.ts";

type Ctx = Context<{ Variables: AuthVariables }>;

export function createSessionRoutes() {
  const route = createRouter();
  const on = mount(route, "Sessions");
  const onAgent = mount(route, "Agents");

  on(
    "GET /sessions listSessions",
    {
      description: "The caller's listed sessions, as in the bootstrap payload.",
      ok: [z.array(S.SessionMetadataSchema), "Session list"],
    },
    (c) => readSessionMetadataForUser(c.get("user").id),
  );

  on(
    "GET /sessions/search searchSessions",
    {
      description:
        "Search the caller's session titles and user/assistant message text across visible agents, including archived sessions. Thinking, tool calls, and tool results are excluded. Matches literal substrings and returns title matches first, then message matches, ordered by session activity. Identical full message text appears once, linked to the most recently active matching session, before applying the result limit. An empty or whitespace-only query returns an empty array.",
      q: [queryParam("q", { type: "string", maxLength: 500, default: "" })],
      ok: [
        z.array(S.SessionSearchResultSchema).max(50),
        "Matching session titles and message excerpts",
      ],
      errors: [400],
    },
    (c) => {
      const q = c.req.query("q") ?? "";
      if (q.length > 500) throw new HttpError("Search query is too long.", 400);
      return searchGlobalSessions(c.get("user").id, q);
    },
  );

  on(
    "GET /agents/{agentId}/archived-sessions listArchivedSessions",
    { ok: [z.array(S.SessionMetadataSchema), "Archived sessions"], errors: [404] },
    (c) => {
      const userId = c.get("user").id;
      const agent = access.readVisibleAgent(userId, c.req.param("agentId"));
      if (!agent) throw new HttpError("Agent not found.", 404);
      return db
        .select()
        .from(sessions)
        .where(
          and(
            eq(sessions.userId, userId),
            eq(sessions.agentId, agent.id),
            isNotNull(sessions.archivedAt),
          ),
        )
        .orderBy(desc(sessions.archivedAt))
        .all()
        .map(sessionMetadataSerializer(userId));
    },
  );

  on(
    "GET /sessions/{id}/images/{entryId}/{imageIndex} getSessionImage",
    { responses: { 200: image } },
    (c) => serveEntryImage(c, "imageIndex", false),
  );
  on(
    "GET /sessions/{id}/tool-result-images/{entryId}/{partIndex} getToolResultImage",
    { responses: { 200: image } },
    (c) => serveEntryImage(c, "partIndex", true),
  );

  on(
    "POST /sessions createSession",
    {
      body: S.SessionDraftRequestSchema,
      status: 201,
      ok: [S.SessionSchema, "Session"],
      errors: [404],
    },
    (c) => {
      const userId = c.get("user").id;
      const draft = c.req.valid("json");
      const { agent, modelRef, thinkingLevel } = resolveSessionTarget(userId, draft);
      const session = insertSession({
        title: draft.title ?? "Untitled session",
        userId,
        agentId: agent.id,
        modelRefId: modelRef.id,
        thinkingLevel,
      });
      return serializeSession({ ...session, messages: [], messageEntryIds: [] });
    },
  );

  on(
    "POST /sessions/import/open-webui importOpenWebUISessions",
    {
      body: Shared.openWebuiImportRequestSchema,
      status: 201,
      ok: [S.SessionImportResultSchema, "Import result"],
      errors: [400, 404],
    },
    async (c) => {
      const userId = c.get("user").id;
      const body = c.req.valid("json");
      const { agent, modelRef, thinkingLevel } = resolveSessionTarget(userId, body);
      const imported = importOpenWebuiSessions(body.source, {
        userId,
        agentId: agent.id,
        modelRefId: modelRef.id,
        thinkingLevel,
        modelRef: {
          provider: modelRef.provider,
          modelId: modelRef.modelId,
          api: modelRef.api ?? undefined,
        },
        now: now(),
      });
      if (!imported.sessions.length)
        throw new HttpError("No importable Open WebUI conversations found.", 400);
      await persistOrRollback(imported.sessions, async () => {
        for (const s of imported.sessions)
          if (s.messages.length) await piStorage.replacePiSessionMessages(s.id, s.messages);
      });
      const persisted = await Promise.all(imported.sessions.map((s) => loadSession(s.id)));
      return {
        sessions: persisted.filter((s): s is NonNullable<typeof s> => !!s).map(serializeSession),
        skipped: imported.skipped,
      } satisfies Shared.SessionImportResult;
    },
  );

  on(
    "PATCH /sessions/{id} patchSession",
    {
      body: S.SessionPatchRequestSchema,
      ok: [S.SessionSchema, "Session"],
      errors: [404],
      responses: { 409: activeRunConflict },
    },
    async (c) => {
      const patch = c.req.valid("json");
      const current = ownedSessionRecord(c);
      if (!current) throw new HttpError("Session not found.", 404);
      if (current.issueId) throw new HttpError("Issue attempt history is read-only.", 409);
      if (patch.archivedAt && sessionHome(current.id))
        throw new HttpError("Home cannot be archived.", 409);

      const keys = (Object.keys(patch) as (keyof Shared.SessionPatch)[]).filter(
        (k) => patch[k] !== undefined,
      );
      if (
        keys.length &&
        keys.every((k) => k === "pinnedAt" || k === "archivedAt" || k === "taskId")
      ) {
        db.update(sessions)
          .set({
            ...(patch.pinnedAt !== undefined ? { pinnedAt: patch.pinnedAt } : {}),
            ...(patch.archivedAt !== undefined ? { archivedAt: patch.archivedAt } : {}),
            ...(patch.taskId === null ? { taskId: null } : {}),
          })
          .where(eq(sessions.id, current.id))
          .run();
        return serializeSession((await loadSession(current.id))!);
      }

      assertNoActiveRun(readActiveRunLeaseForSession(current.id));
      const nextModelRef = patch.modelRefId
        ? access.readUsableModelRef(c.get("user").id, patch.modelRefId)
        : undefined;
      if (patch.modelRefId && !nextModelRef) throw new HttpError("Model not found.", 404);
      let thinkingLevel = patch.thinkingLevel ?? current.thinkingLevel;
      if (patch.thinkingLevel !== undefined) {
        const modelRef =
          nextModelRef ??
          db.select().from(modelRefs).where(eq(modelRefs.id, current.modelRefId)).get();
        if (modelRef) thinkingLevel = access.resolveSupportedThinkingLevel(modelRef, thinkingLevel);
      }
      return commitSessionChange(current.id, {
        title: patch.title ?? current.title,
        modelRefId: patch.modelRefId ?? current.modelRefId,
        thinkingLevel,
        forkedFrom: current.forkedFrom,
        pinnedAt: patch.pinnedAt === null ? null : (patch.pinnedAt ?? current.pinnedAt ?? null),
        archivedAt:
          patch.archivedAt === null ? null : (patch.archivedAt ?? current.archivedAt ?? null),
        taskId: patch.taskId === null ? null : current.taskId,
        updatedAt:
          patch.title !== undefined && patch.title !== current.title ? now() : current.updatedAt,
      });
    },
  );

  on(
    "POST /sessions/{id}/fork forkSession",
    {
      body: Shared.forkSessionRequestSchema,
      status: 201,
      ok: [S.SessionSchema, "Forked session"],
      errors: [404],
      responses: { 409: safeEntryConflict },
    },
    async (c) => {
      const body = c.req.valid("json");
      const source = await guardSessionMutation(c);
      const idx = assertCutPoint(source, body.entryId);
      const ts = now();
      const fork: Shared.Session = {
        ...source,
        id: id("session"),
        title: `${source.title} fork`,
        messages: source.messages.slice(0, idx + 1),
        messageEntryIds: source.messageEntryIds.slice(0, idx + 1),
        forkedFrom: { sessionId: source.id, entryId: body.entryId },
        pinnedAt: undefined,
        archivedAt: undefined,
        taskId: undefined,
        issueId: undefined,
        collaborationId: source.collaborationId ?? undefined,
        revision: 0,
        createdAt: ts,
        updatedAt: ts,
      };
      await persistOrRollback([fork], () =>
        piStorage.forkPiSession(source.id, fork.id, body.entryId),
      );
      return serializeSession((await loadSession(fork.id))!);
    },
  );

  on(
    "POST /sessions/{id}/messages/truncate truncateSession",
    {
      body: Shared.sessionTruncateRequestSchema,
      ok: [S.SessionSchema, "Session"],
      errors: [404],
      responses: { 409: safeEntryConflict },
    },
    async (c) => {
      const body = c.req.valid("json");
      const current = await guardSessionMutation(c);
      const idx = assertCutPoint(current, body.entryId);
      await piStorage.movePiSessionToEntry(current.id, body.entryId);
      invalidateHomeMemorySources(current.id, current.messageEntryIds.slice(idx + 1));
      return commitSessionChange(current.id, {
        thinkingLevel: body.thinkingLevel ?? current.thinkingLevel,
        updatedAt: now(),
      });
    },
  );

  on(
    "PATCH /sessions/{id}/messages/{entryId} editSessionMessage",
    { body: S.MessageEditRequestSchema, ok: [S.SessionSchema, "Session"], errors: [400, 404, 409] },
    async (c) => {
      const entryId = c.req.param("entryId");
      const body = c.req.valid("json");
      const current = await guardSessionMutation(c);
      const idx = current.messageEntryIds.indexOf(entryId);
      if (idx < 0) throw new HttpError("Message not found.", 404);
      const target = current.messages[idx];
      const editableUser = Shared.isUserMessage(target);
      if (!editableUser && !Shared.isEditableAssistantMessage(target))
        throw new HttpError("Message is not editable.", 400);
      const edited = editableUser
        ? Shared.updateUserMessageContent(target, body.content, {
            removedImageIndexes: body.removedImageIndexes,
          })
        : Shared.updateAssistantMessageContent(target, body.content);
      await piStorage.rewritePiSessionMessage(
        current.id,
        entryId,
        edited,
        editableUser && !!body.truncate,
      );
      if (editableUser)
        invalidateHomeMemorySources(
          current.id,
          body.truncate ? current.messageEntryIds.slice(idx) : [entryId],
        );
      return commitSessionChange(current.id, {
        thinkingLevel: body.thinkingLevel ?? current.thinkingLevel,
        updatedAt: now(),
      });
    },
  );

  on(
    "DELETE /sessions/{id} deleteSession",
    { ok: true, errors: [404], responses: { 409: activeRunConflict } },
    async (c) => {
      const session = ownedSessionRecord(c);
      if (!session) throw new HttpError("Session not found.", 404);
      if (sessionHome(session.id))
        throw new HttpError("Home cannot be deleted from Sessions.", 409);
      if (session.issueId)
        throw new HttpError("Delete the issue to remove its attempt history.", 409);
      assertNoActiveRun(readActiveRunLeaseForSession(session.id));
      await piStorage.deletePiSession(session);
      db.delete(sessions).where(eq(sessions.id, session.id)).run();
    },
  );

  onAgent(
    "GET /sessions/{id}/history readSessionHistory",
    {
      summary: "Read a bounded history page or a page around an entry",
      q: ["before", "around"],
      ok: [S.SessionSchema, "Successful operation"],
      errors: [400, 404, 409],
    },
    async (c) => {
      let page: Awaited<ReturnType<typeof readSessionSnapshot>>;
      try {
        page = await readSessionSnapshot(
          c.get("user").id,
          c.req.param("id"),
          c.req.query("before"),
          c.req.query("around"),
        );
      } catch {
        throw new HttpError("Conversation changed. Reload its history.", 409);
      }
      if (!page) throw new HttpError("Session not found.", 404);
      return page;
    },
  );

  return route;
}

async function persistOrRollback(rows: Shared.Session[], writePi: () => Promise<unknown>) {
  db.transaction((tx) => {
    for (const s of rows) tx.insert(sessions).values(Shared.toSessionRow(s)).run();
  });
  try {
    await writePi();
  } catch (err) {
    for (const s of rows) {
      await piStorage.deletePiSession(Shared.toSessionRow(s)).catch(() => undefined);
      db.delete(sessions).where(eq(sessions.id, s.id)).run();
    }
    throw err;
  }
}

function resolveSessionTarget(
  userId: string,
  req: {
    agentId: string;
    modelRefId: string;
    thinkingLevel?: Parameters<typeof access.resolveSupportedThinkingLevel>[1];
  },
) {
  const agent = access.readVisibleAgent(userId, req.agentId);
  if (!agent) throw new HttpError("Agent not found.", 404);
  const modelRef = access.readUsableModelRef(userId, req.modelRefId);
  if (!modelRef) throw new HttpError("Model not found.", 404);
  return {
    agent,
    modelRef,
    thinkingLevel: access.resolveSupportedThinkingLevel(
      modelRef,
      req.thinkingLevel ?? agent.defaultThinkingLevel ?? "off",
    ),
  };
}

function assertCutPoint(session: SessionWithMessages, entryId: string) {
  const idx = session.messageEntryIds.indexOf(entryId);
  if (idx < 0) throw new HttpError("Message not found.", 404);
  const cut = checkCutPoint(
    session.messageEntryIds.map((id, i) => ({ entryId: id, message: session.messages[i]! })),
    entryId,
  );
  if (!cut.ok)
    throw new RouteResponseError(409, {
      error: describeCutPointRejection(cut),
      safeEntryId: cut.safeEntryId,
    });
  return idx;
}

async function guardSessionMutation(c: Ctx): Promise<SessionWithMessages> {
  const sessionId = c.req.param("id");
  const session = sessionId ? await loadOwnedSession(c.get("user").id, sessionId) : undefined;
  if (!session) throw new HttpError("Session not found.", 404);
  if (session.issueId) throw new HttpError("Issue attempt history is read-only.", 409);
  assertNoActiveRun(readActiveRunLeaseForSession(session.id));
  if (blockingUserRequest(session.id))
    throw new HttpError("Respond to the pending request before changing this conversation.", 409);
  if (await piStorage.hasPendingPiSessionWork(session.id, true))
    throw new HttpError(
      "Resume or stop pending Durable work before changing this conversation.",
      409,
    );
  assertNoActiveRun(readActiveRunLeaseForSession(session.id));
  return session;
}

async function commitSessionChange(
  sessionId: string,
  patch: Partial<typeof sessions.$inferInsert>,
) {
  db.update(sessions)
    .set({ ...patch, revision: sql`${sessions.revision} + 1` })
    .where(eq(sessions.id, sessionId))
    .run();
  return serializeSession((await loadSession(sessionId))!);
}

function ownedSessionRecord(c: Ctx) {
  const sessionId = c.req.param("id");
  const record = sessionId
    ? db.select().from(sessions).where(eq(sessions.id, sessionId)).get()
    : undefined;
  return record?.userId === c.get("user").id ? record : undefined;
}

async function serveEntryImage(c: Ctx, param: string, toolResult: boolean) {
  const session = ownedSessionRecord(c);
  const entryId = c.req.param("entryId");
  const index = Number(c.req.param(param));
  const msg =
    session && entryId && Number.isInteger(index) && index >= 0
      ? await piStorage.readPiSessionMessageEntry(session.id, entryId)
      : undefined;
  const part = pickImagePart(msg, index, toolResult);
  if (!part) return c.json({ error: "Image not found." }, 404);
  const body = Buffer.from(
    part.data.includes(",") ? part.data.split(",", 2)[1]! : part.data,
    "base64",
  );
  return new Response(body, {
    headers: {
      "cache-control": "private, max-age=31536000, immutable",
      "content-length": String(body.byteLength),
      "content-type": part.mimeType.startsWith("image/") ? part.mimeType : "image/png",
    },
  });
}

function pickImagePart(message: AgentMessage | undefined, index: number, toolResult: boolean) {
  const msg = message as { role?: string; content?: unknown } | undefined;
  if (!msg || (toolResult && msg.role !== "toolResult") || !Array.isArray(msg.content))
    return undefined;
  const part = toolResult
    ? msg.content[index]
    : msg.content.filter((p) => Shared.isRecord(p) && p.type === "image")[index];
  if (!Shared.isRecord(part) || part.type !== "image" || typeof part.data !== "string")
    return undefined;
  return {
    data: part.data,
    mimeType: typeof part.mimeType === "string" ? part.mimeType : "image/png",
  };
}
