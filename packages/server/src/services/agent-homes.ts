import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as Shared from "@carmel-agent/shared";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../db/index.ts";
import { imBindings, imIntegrations } from "../db/im-schema.ts";
import { agentHomes, homeEvents, homeMemoryCaptures, sessions } from "../db/schema.ts";
import { id, now } from "../db/seed.ts";
import { checkCutPoint } from "../effectors/branch-integrity.ts";
import { HttpError } from "../errors.ts";
import { getActiveAgentRunForSession } from "../runtime/run-stream.ts";
import { serializeSession } from "../serializers.ts";
import {
  readUsableModelRef,
  readVisibleAgent,
  resolveSupportedThinkingLevel,
} from "./agent-access.ts";
import { columnValues, deleteRows, findOne, insertRow, updateRows } from "./db-helpers.ts";
import {
  forkPiSession,
  hasPendingPiSessionWork,
  navigatePiSession,
  withPiSession,
  type PiSession,
} from "./pi-session-storage.ts";
import { insertSession } from "./session-launch.ts";
import { loadSession } from "./session-store.ts";
import { blockingUserRequest } from "./user-requests.ts";

export function readHome(userId: string, agentId: string) {
  if (!readVisibleAgent(userId, agentId)) throw new HttpError("Agent not found.", 404);
  return findOne(agentHomes, and(eq(agentHomes.userId, userId), eq(agentHomes.agentId, agentId)));
}

export const sessionHome = (sessionId: string) =>
  findOne(agentHomes, eq(agentHomes.sessionId, sessionId));

export function ensureHome(userId: string, agentId: string) {
  const current = readHome(userId, agentId);
  if (current) return current;
  const agent = readVisibleAgent(userId, agentId)!;
  return db.transaction(() => {
    const existing = readHome(userId, agentId);
    if (existing) return existing;
    let session = db
      .select({ session: sessions })
      .from(imIntegrations)
      .innerJoin(imBindings, eq(imBindings.integrationId, imIntegrations.id))
      .innerJoin(sessions, eq(sessions.id, imBindings.sessionId))
      .where(and(eq(imIntegrations.userId, userId), eq(imIntegrations.agentId, agentId)))
      .orderBy(desc(imIntegrations.notificationDefault), desc(sessions.updatedAt), sessions.id)
      .all()
      .find(
        ({ session: s }) =>
          s.userId === userId && s.agentId === agentId && !s.archivedAt && !s.issueId && !s.taskId,
      )?.session;
    if (!session) {
      const model = readUsableModelRef(userId, agent.defaultModelRefId);
      if (!model) throw new HttpError("Choose an available default model for this agent.", 400);
      session = insertSession({
        userId,
        agentId,
        modelRefId: model.id,
        thinkingLevel: resolveSupportedThinkingLevel(model, agent.defaultThinkingLevel),
        title: "Home",
      });
    }
    const ts = now();
    insertRow(agentHomes, {
      userId,
      agentId,
      sessionId: session.id,
      createdAt: ts,
      updatedAt: ts,
    });
    return readHome(userId, agentId)!;
  });
}

async function mutateIdleHome(
  userId: string,
  agentId: string,
  busyMessage: string,
  action: (pi: PiSession) => Promise<void>,
  dismissErrors = false,
) {
  const home = readHome(userId, agentId);
  if (!home) throw new HttpError("Home not found.", 404);
  if (
    findOne(
      homeEvents,
      and(
        eq(homeEvents.sessionId, home.sessionId),
        inArray(homeEvents.status, ["preparing", "queued"]),
      ),
    ) ||
    getActiveAgentRunForSession(userId, home.sessionId) ||
    blockingUserRequest(home.sessionId) ||
    (await hasPendingPiSessionWork(home.sessionId))
  )
    throw new HttpError(busyMessage, 409);

  await withPiSession(home.sessionId, async (pi) => {
    if (getActiveAgentRunForSession(userId, home.sessionId))
      throw new HttpError("Finish the current reply first.", 409);
    await action(pi);
  });

  const doneIds = columnValues(
    homeEvents,
    homeEvents.id,
    and(eq(homeEvents.sessionId, home.sessionId), eq(homeEvents.status, "done")),
  );
  if (doneIds.length)
    updateRows(
      homeMemoryCaptures,
      { retryAt: -1 },
      and(inArray(homeMemoryCaptures.eventId, doneIds), eq(homeMemoryCaptures.status, "pending")),
    );
  if (dismissErrors)
    updateRows(
      homeEvents,
      { errorDismissedAt: now() },
      and(eq(homeEvents.sessionId, home.sessionId), isNull(homeEvents.errorDismissedAt)),
    );
  updateRows(
    sessions,
    { revision: sql`${sessions.revision} + 1`, updatedAt: now() },
    eq(sessions.id, home.sessionId),
  );
}

export const resetHome = (userId: string, agentId: string) =>
  mutateIdleHome(
    userId,
    agentId,
    "Finish or stop the current reply before starting a new context.",
    async (pi) => {
      await pi.conversation.reset(undefined, BACKGROUND_CONTEXT);
      await pi.conversation.submit(
        {
          type: "write",
          entry: { kind: "carmel.notice", data: { text: "New context", timestamp: now() } },
        },
        BACKGROUND_CONTEXT,
      );
    },
  );

export const clearHome = (userId: string, agentId: string) =>
  mutateIdleHome(
    userId,
    agentId,
    "Finish or stop the current reply before clearing the conversation.",
    (pi) => navigatePiSession(pi, null),
    true,
  );

function messageText(msg: Shared.Session["messages"][number]): string {
  const content = (msg as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } =>
      Boolean(Shared.isRecord(part) && part.type === "text" && typeof part.text === "string"),
    )
    .map((part) => part.text)
    .join(" ");
}

function titleFromHomeSegment(source: Awaited<ReturnType<typeof loadSession>>, cutIdx: number) {
  if (!source) return "From Home";
  let candidate = "";
  for (let i = cutIdx; i >= 0; i -= 1) {
    const msg = source.messages[i];
    if (!msg) continue;
    if (msg.role === "homeNotice") break;
    if (Shared.isUserMessage(msg)) {
      const text = messageText(msg).replace(/\s+/gu, " ").trim();
      if (text) candidate = text;
    }
  }
  return candidate ? candidate.slice(0, 60) : "From Home";
}

export async function moveHomeToSession(userId: string, agentId: string): Promise<Shared.Session> {
  const home = readHome(userId, agentId);
  if (!home) throw new HttpError("Home not found.", 404);
  if (
    findOne(
      homeEvents,
      and(
        eq(homeEvents.sessionId, home.sessionId),
        inArray(homeEvents.status, ["preparing", "queued"]),
      ),
    ) ||
    getActiveAgentRunForSession(userId, home.sessionId) ||
    blockingUserRequest(home.sessionId) ||
    (await hasPendingPiSessionWork(home.sessionId))
  )
    throw new HttpError("Finish or stop the current reply before moving to a session.", 409);

  const source = await loadSession(home.sessionId);
  const lastEntryId = source?.messageEntryIds.at(-1);
  if (!source || !lastEntryId) throw new HttpError("Home has no messages to move.", 400);

  const cut = checkCutPoint(
    source.messageEntryIds.map((entryId, i) => ({ entryId, message: source.messages[i]! })),
    lastEntryId,
  );
  const cutEntryId = cut.ok ? lastEntryId : cut.safeEntryId;
  if (!cutEntryId) throw new HttpError("Home has no messages to move.", 400);
  const cutIdx = source.messageEntryIds.indexOf(cutEntryId);
  const title = titleFromHomeSegment(source, cutIdx);
  const ts = now();
  const targetId = id("session");

  insertRow(sessions, {
    id: targetId,
    title,
    userId: source.userId,
    agentId: source.agentId,
    modelRefId: source.modelRefId,
    thinkingLevel: source.thinkingLevel,
    forkedFrom: { sessionId: source.id, entryId: cutEntryId },
    revision: 0,
    createdAt: ts,
    updatedAt: ts,
  });

  try {
    await forkPiSession(source.id, targetId, cutEntryId);
  } catch (error) {
    deleteRows(sessions, eq(sessions.id, targetId));
    throw error;
  }

  await mutateIdleHome(
    userId,
    agentId,
    "Finish or stop the current reply before starting a new context.",
    async (pi) => {
      await pi.conversation.reset(undefined, BACKGROUND_CONTEXT);
      await pi.conversation.submit(
        {
          type: "write",
          entry: { kind: "carmel.notice", data: { text: "Moved to session", timestamp: now() } },
        },
        BACKGROUND_CONTEXT,
      );
    },
  );

  return serializeSession((await loadSession(targetId))!);
}
