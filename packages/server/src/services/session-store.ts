import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { sessions } from "../db/schema.ts";
import { byId } from "./db-helpers.ts";
import {
  readPiSessionBranch,
  readPiSessionPage,
  withPiSession,
  type DisplayEntry,
} from "./pi-session-storage.ts";

type SessionRecord = typeof sessions.$inferSelect;
export type SessionMessageEntry = { entryId: string; message: AgentMessage };
export type SessionWithMessages = SessionRecord & {
  messages: AgentMessage[];
  messageEntryIds: string[];
  olderCursor?: string;
};

const toMessageEntries = (entries: readonly DisplayEntry[]): SessionMessageEntry[] =>
  entries.flatMap((e) => (e.type === "message" ? [{ entryId: e.id, message: e.message }] : []));

const withEntries = (
  record: SessionRecord,
  entries: SessionMessageEntry[],
  olderCursor?: string,
): SessionWithMessages => ({
  ...record,
  messages: entries.map((e) => e.message),
  messageEntryIds: entries.map((e) => e.entryId),
  ...(olderCursor !== undefined ? { olderCursor } : {}),
});

export const readSessionMessageEntries = (sessionId: string) =>
  withPiSession(sessionId, async (s) => toMessageEntries(await readPiSessionBranch(s)));

export const readSessionMessages = async (sessionId: string) =>
  (await readSessionMessageEntries(sessionId)).map((e) => e.message);

export async function loadSession(sessionId: string): Promise<SessionWithMessages | undefined> {
  const record = byId(sessions, sessionId);
  return record ? withEntries(record, await readSessionMessageEntries(record.id)) : undefined;
}

export async function loadOwnedSession(
  userId: string,
  sessionId: string,
): Promise<SessionWithMessages | undefined> {
  const record = byId(sessions, sessionId);
  return record?.userId === userId
    ? withEntries(record, await readSessionMessageEntries(record.id))
    : undefined;
}

export async function loadOwnedSessionPage(
  userId: string,
  sessionId: string,
  cursor?: string,
  around?: string,
) {
  const record = byId(sessions, sessionId);
  if (!record || record.userId !== userId) return undefined;
  return withPiSession(sessionId, async (pi) => {
    const page = await readPiSessionPage(pi, cursor, 100, around);
    return withEntries(record, toMessageEntries(page.entries), page.olderCursor);
  });
}
