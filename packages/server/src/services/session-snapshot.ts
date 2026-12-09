import type { Session, SessionConnection } from "@carmel-agent/shared";
import { sessions } from "../db/schema.ts";
import { HttpError } from "../errors.ts";
import { sessionRunSnapshot, sessionRunVersion } from "../runtime/run-stream.ts";
import { serializeSession } from "../serializers.ts";
import { byId } from "./db-helpers.ts";
import {
  PENDING_ENTRY_ID_PREFIX,
  piSessionHasPendingWork,
  readPiSessionPage,
  withPiSession,
} from "./pi-session-storage.ts";
import { loadOwnedSessionPage } from "./session-store.ts";
import { readUserRequests } from "./user-requests.ts";

export async function readSessionSnapshot(
  userId: string,
  sessionId: string,
  cursor?: string,
  around?: string,
): Promise<Session | undefined> {
  const session = await loadOwnedSessionPage(userId, sessionId, cursor, around);
  return session ? { ...serializeSession(session), observedAt: Date.now() } : undefined;
}

export async function readSessionConnection(
  userId: string,
  sessionId: string,
  maxAttempts = 5,
): Promise<SessionConnection | undefined> {
  const initial = byId(sessions, sessionId);
  if (!initial || initial.userId !== userId) return undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const version = sessionRunVersion(sessionId);
    const { page, pendingWork, userRequests } = await withPiSession(sessionId, async (pi) => ({
      page: await readPiSessionPage(pi, undefined, 100),
      pendingWork: await piSessionHasPendingWork(pi),
      userRequests: readUserRequests(sessionId, String(pi.conversation.id)),
    }));
    const record = byId(sessions, sessionId);
    if (!record || record.userId !== userId) return undefined;
    if (version !== sessionRunVersion(sessionId)) continue;

    const entries = page.entries.flatMap((e) =>
      e.type === "message" ? [{ entryId: e.id, message: e.message }] : [],
    );
    const session: Session = {
      ...serializeSession({
        ...record,
        messages: entries.map((e) => e.message),
        messageEntryIds: entries.map((e) => e.entryId),
        olderCursor: page.olderCursor,
      }),
      observedAt: Date.now(),
    };
    const run = sessionRunSnapshot(userId, sessionId);
    if (run.activeRun) {
      const streaming = run.runProgress?.live?.generation?.message;
      const committed = session.messageEntryIds.flatMap((id, idx) => {
        const message = session.messages[idx]!;
        return id.startsWith(PENDING_ENTRY_ID_PREFIX) ||
          (idx === session.messages.length - 1 &&
            streaming &&
            message.role === streaming.role &&
            message.timestamp === streaming.timestamp)
          ? []
          : [{ id, message }];
      });
      session.messages = committed.map((e) => e.message);
      session.messageEntryIds = committed.map((e) => e.id);
    }
    return {
      session,
      ...run,
      pendingWork:
        pendingWork &&
        !userRequests.some((r) => r.status === "pending" || r.delivery === "pending"),
      userRequests,
    };
  }
  throw new HttpError("Session snapshot is temporarily unavailable; please retry.", 503);
}
