import { and, eq, inArray } from "drizzle-orm";
import { db, sqlite } from "../db/index.ts";
import {
  forgottenMessages,
  homeEvents,
  homeMemories,
  homeMemoryCaptures,
  sessions,
} from "../db/schema.ts";
import { byId, columnValues, insertRow, updateRows } from "./db-helpers.ts";

export const forgottenEntryIds = (sessionId: string) =>
  new Set(
    columnValues(
      forgottenMessages,
      forgottenMessages.entryId,
      eq(forgottenMessages.sessionId, sessionId),
    ),
  );

export function copyForgottenEntries(sourceId: string, targetId: string) {
  sqlite
    .prepare(`INSERT OR IGNORE INTO forgotten_messages(session_id, entry_id)
    SELECT ?, entry_id FROM forgotten_messages WHERE session_id = ?`)
    .run(targetId, sourceId);
}

export function remapMemoryLinks(
  sessionId: string,
  editedId: string,
  replacements: Map<string, string>,
) {
  const session = byId(sessions, sessionId);
  if (!session) return;
  db.transaction(() => {
    for (const id of forgottenEntryIds(sessionId)) {
      const entryId = replacements.get(id);
      if (entryId) insertRow(forgottenMessages, { sessionId, entryId }, true);
    }
    replacements.delete(editedId);
    if (!replacements.size) return;
    const notes = db
      .select({
        id: homeMemories.id,
        sources: homeMemories.sources,
        sourceEntryId: homeMemories.sourceEntryId,
        sourceEventId: homeMemories.sourceEventId,
      })
      .from(homeMemories)
      .where(
        and(eq(homeMemories.userId, session.userId), eq(homeMemories.agentId, session.agentId)),
      )
      .all();
    const events = db
      .select({ id: homeEvents.id })
      .from(homeEvents)
      .where(eq(homeEvents.sessionId, sessionId));
    for (const row of notes) {
      const sourceEntryId = row.sourceEntryId && replacements.get(row.sourceEntryId);
      if (
        sourceEntryId &&
        row.sourceEventId &&
        byId(homeEvents, row.sourceEventId)?.sessionId === sessionId
      )
        updateRows(homeMemories, { sourceEntryId }, eq(homeMemories.id, row.id));
      if (row.sources.some((s) => s.sessionId === sessionId && replacements.has(s.entryId)))
        updateRows(
          homeMemories,
          {
            sources: row.sources.map((s) =>
              s.sessionId === sessionId
                ? { sessionId, entryId: replacements.get(s.entryId) ?? s.entryId }
                : s,
            ),
          },
          eq(homeMemories.id, row.id),
        );
    }
    const captures = db
      .select({ eventId: homeMemoryCaptures.eventId, entryId: homeMemoryCaptures.entryId })
      .from(homeMemoryCaptures)
      .where(inArray(homeMemoryCaptures.eventId, events))
      .all();
    for (const capture of captures) {
      const entryId = replacements.get(capture.entryId);
      if (entryId)
        updateRows(
          homeMemoryCaptures,
          { entryId },
          eq(homeMemoryCaptures.eventId, capture.eventId),
        );
    }
  });
}
