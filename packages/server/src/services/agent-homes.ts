import { imBindings, imIntegrations } from "../db/im-schema.ts";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db/index.ts";
import { agentHomes, homeEvents, homeMemoryCaptures, sessions } from "../db/schema.ts";
import { now } from "../db/seed.ts";
import {
  readVisibleAgent,
  readUsableModelRef,
  resolveSupportedThinkingLevel,
} from "./agent-access.ts";
import { insertSession } from "./session-launch.ts";
import { withPiSession, hasPendingPiSessionWork, navigatePiSession } from "./pi-session-storage.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getActiveAgentRunForSession } from "../runtime/run-stream.ts";
import { blockingUserRequest } from "./user-requests.ts";

export class HomeError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 409,
  ) {
    super(message);
  }
}

export function readHome(userId: string, agentId: string) {
  if (!readVisibleAgent(userId, agentId)) throw new HomeError("Agent not found.", 404);
  return db
    .select()
    .from(agentHomes)
    .where(and(eq(agentHomes.userId, userId), eq(agentHomes.agentId, agentId)))
    .get();
}

export function sessionHome(sessionId: string) {
  return db.select().from(agentHomes).where(eq(agentHomes.sessionId, sessionId)).get();
}

export function ensureHome(userId: string, agentId: string) {
  const current = readHome(userId, agentId);
  if (current) return current;
  const agent = readVisibleAgent(userId, agentId)!;
  return db.transaction(() => {
    const existing = readHome(userId, agentId);
    if (existing) return existing;
    const candidates = db
      .select({ session: sessions, preferred: imIntegrations.notificationDefault })
      .from(imIntegrations)
      .innerJoin(imBindings, eq(imBindings.integrationId, imIntegrations.id))
      .innerJoin(sessions, eq(sessions.id, imBindings.sessionId))
      .where(and(eq(imIntegrations.userId, userId), eq(imIntegrations.agentId, agentId)))
      .orderBy(desc(imIntegrations.notificationDefault), desc(sessions.updatedAt), sessions.id)
      .all();
    const adopted = candidates.find(
      ({ session }) =>
        session.userId === userId &&
        session.agentId === agentId &&
        !session.archivedAt &&
        !session.issueId &&
        !session.taskId,
    )?.session;
    let session = adopted;
    if (!session) {
      const model = readUsableModelRef(userId, agent.defaultModelRefId);
      if (!model) throw new HomeError("Choose an available default model for this agent.", 400);
      session = insertSession({
        userId,
        agentId,
        modelRefId: model.id,
        thinkingLevel: resolveSupportedThinkingLevel(model, agent.defaultThinkingLevel),
        title: "Home",
      });
    }
    const timestamp = now();
    db.insert(agentHomes)
      .values({
        userId,
        agentId,
        sessionId: session.id,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    return readHome(userId, agentId)!;
  });
}

async function assertHomeIdle(userId: string, sessionId: string, message: string) {
  if (
    db
      .select()
      .from(homeEvents)
      .where(
        and(
          eq(homeEvents.sessionId, sessionId),
          inArray(homeEvents.status, ["preparing", "queued"]),
        ),
      )
      .get() ||
    getActiveAgentRunForSession(userId, sessionId) ||
    blockingUserRequest(sessionId) ||
    (await hasPendingPiSessionWork(sessionId))
  )
    throw new HomeError(message);
}

function retirePendingCaptures(sessionId: string) {
  const doneEventIds = db
    .select({ id: homeEvents.id })
    .from(homeEvents)
    .where(and(eq(homeEvents.sessionId, sessionId), eq(homeEvents.status, "done")))
    .all()
    .map((row) => row.id);
  if (doneEventIds.length) {
    db.update(homeMemoryCaptures)
      .set({ retryAt: -1 })
      .where(
        and(
          inArray(homeMemoryCaptures.eventId, doneEventIds),
          eq(homeMemoryCaptures.status, "pending"),
        ),
      )
      .run();
  }
}

function touchSession(sessionId: string) {
  db.update(sessions)
    .set({
      revision: db.select().from(sessions).where(eq(sessions.id, sessionId)).get()!.revision + 1,
      updatedAt: now(),
    })
    .where(eq(sessions.id, sessionId))
    .run();
}

export async function resetHome(userId: string, agentId: string) {
  const home = readHome(userId, agentId);
  if (!home) throw new HomeError("Home not found.", 404);
  await assertHomeIdle(
    userId,
    home.sessionId,
    "Finish or stop the current reply before starting a new context.",
  );
  await withPiSession(home.sessionId, async (pi) => {
    if (getActiveAgentRunForSession(userId, home.sessionId))
      throw new HomeError("Finish the current reply first.");
    await pi.conversation.reset(undefined, BACKGROUND_CONTEXT);
    await pi.conversation.submit(
      {
        type: "write",
        entry: { kind: "carmel.notice", data: { text: "New context", timestamp: now() } },
      },
      BACKGROUND_CONTEXT,
    );
  });
  retirePendingCaptures(home.sessionId);
  touchSession(home.sessionId);
}

export async function clearHome(userId: string, agentId: string) {
  const home = readHome(userId, agentId);
  if (!home) throw new HomeError("Home not found.", 404);
  await assertHomeIdle(
    userId,
    home.sessionId,
    "Finish or stop the current reply before clearing the conversation.",
  );
  await withPiSession(home.sessionId, async (pi) => {
    if (getActiveAgentRunForSession(userId, home.sessionId))
      throw new HomeError("Finish the current reply first.");
    await navigatePiSession(pi, null);
  });
  retirePendingCaptures(home.sessionId);
  db.update(homeEvents)
    .set({ errorDismissedAt: now() })
    .where(and(eq(homeEvents.sessionId, home.sessionId), isNull(homeEvents.errorDismissedAt)))
    .run();
  touchSession(home.sessionId);
}
