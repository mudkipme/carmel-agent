import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../db/index.ts";
import { imBindings, imIntegrations } from "../db/im-schema.ts";
import { agentHomes, homeEvents, homeMemoryCaptures, sessions } from "../db/schema.ts";
import { now } from "../db/seed.ts";
import { HttpError } from "../errors.ts";
import { getActiveAgentRunForSession } from "../runtime/run-stream.ts";
import {
  readUsableModelRef,
  readVisibleAgent,
  resolveSupportedThinkingLevel,
} from "./agent-access.ts";
import { columnValues, findOne, insertRow, updateRows } from "./db-helpers.ts";
import {
  hasPendingPiSessionWork,
  navigatePiSession,
  withPiSession,
  type PiSession,
} from "./pi-session-storage.ts";
import { insertSession } from "./session-launch.ts";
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
