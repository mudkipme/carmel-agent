import { and, eq, inArray, sql } from "drizzle-orm";
import { db, sqlite } from "../db/index.ts";
import {
  forgottenMessages,
  homeEvents,
  homeMemories,
  homeMemoryCaptures,
  sessions,
  sessionShares,
} from "../db/schema.ts";
import { HttpError } from "../errors.ts";
import { inspectBranchIntegrity } from "../effectors/branch-integrity.ts";
import { readActiveRunLeaseForSession } from "../services/active-run-lease.ts";
import { byId, deleteRows, findOne, insertRow, updateRows } from "../services/db-helpers.ts";
import {
  deletePiMessageEntries,
  piSessionHasPendingWork,
  readPiSessionBranch,
  textFromContent,
  withPiSession,
} from "../services/pi-session-storage.ts";
import { blockingUserRequest } from "../services/user-requests.ts";
import { sha256 } from "./llm.ts";

type Note = typeof homeMemories.$inferSelect;
type SourceGroup = {
  sessionId: string;
  revision: number;
  title: string;
  messages: {
    seq: number;
    entryId: string;
    eventId?: string;
    role: "user" | "assistant" | "toolResult";
    text: string;
    images: number;
  }[];
};

export async function resolveSources(notes: readonly Note[], deleting = false) {
  const refs = new Map<string, { note: Note; entries: Set<string>; events: Set<string> }>();
  function group(sessionId: string, note: Note) {
    if (!refs.has(sessionId)) refs.set(sessionId, { note, entries: new Set(), events: new Set() });
    return refs.get(sessionId)!;
  }
  for (const note of notes) {
    for (const { sessionId, entryId } of note.sources) group(sessionId, note).entries.add(entryId);
    const event = note.sourceEventId && byId(homeEvents, note.sourceEventId);
    if (event) {
      const ref = group(event.sessionId, note);
      ref.events.add(event.id);
      if (note.sourceEntryId) ref.entries.add(note.sourceEntryId);
    }
  }
  const groups: SourceGroup[] = [];
  for (const [sessionId, { note, entries, events }] of refs) {
    const session = byId(sessions, sessionId);
    if (
      !session ||
      session.userId !== note.userId ||
      session.agentId !== note.agentId ||
      session.issueId ||
      session.taskId ||
      session.collaborationId
    )
      continue;
    const branch = await withPiSession(sessionId, async (pi) => {
      if (
        deleting &&
        (readActiveRunLeaseForSession(sessionId) ||
          blockingUserRequest(sessionId) ||
          (await piSessionHasPendingWork(pi, true)))
      )
        throw new HttpError("Finish or stop the current reply before deleting messages.", 409);
      return readPiSessionBranch(pi);
    });
    const messages: SourceGroup["messages"] = [];
    let linked = false;
    for (const entry of branch) {
      if (entry.type !== "message") {
        if (entry.native.kind === "carmel.background-input") linked = false;
        continue;
      }
      const m = entry.message;
      const eventId =
        "homeEventId" in m && typeof m.homeEventId === "string" ? m.homeEventId : undefined;
      if (m.role === "user") linked = entries.has(entry.id) || !!(eventId && events.has(eventId));
      else if (m.role !== "assistant" && m.role !== "toolResult") {
        linked = false;
        continue;
      }
      if (!linked) continue;
      messages.push({
        seq: entry.seq,
        entryId: entry.id,
        eventId,
        role: m.role,
        text: deleting ? (m.role === "toolResult" ? m.toolName : textFromContent(m.content)) : "",
        images:
          typeof m.content === "string" ? 0 : m.content.filter((p) => p.type === "image").length,
      });
    }
    if (!messages.length) continue;
    if (deleting) {
      const removed = new Set(messages.map((m) => m.seq));
      const remaining = branch.flatMap((e) =>
        e.type === "message" && !removed.has(e.seq) ? [{ entryId: e.id, message: e.message }] : [],
      );
      if (inspectBranchIntegrity(remaining).length)
        throw new HttpError(
          "Deleting these messages would leave an incomplete tool exchange.",
          409,
        );
    }
    groups.push({ sessionId, revision: session.revision, title: session.title, messages });
  }
  return groups;
}

export function sourcePreview(note: Note, groups: SourceGroup[]) {
  if (!groups.length) throw new HttpError("The original messages are no longer available.", 404);
  return {
    version: sha256(JSON.stringify([note.id, note.revision, groups])),
    conversations: groups.map(({ title, messages }) => ({
      title,
      messages: messages.map(({ role, text, images }) => ({ role, text, images })),
    })),
  };
}

export function suppressSources(groups: SourceGroup[]) {
  for (const { sessionId, messages } of groups)
    for (const { entryId } of messages) insertRow(forgottenMessages, { sessionId, entryId }, true);
}

export function eraseSources(note: Note, groups: SourceGroup[]) {
  for (const { sessionId, revision } of groups) {
    if (byId(sessions, sessionId)?.revision !== revision || readActiveRunLeaseForSession(sessionId))
      throw new HttpError("The conversation changed. Review the messages again.", 409);
    if (findOne(sessionShares, eq(sessionShares.sessionId, sessionId)))
      throw new HttpError(
        "Remove the public conversation link before deleting source messages.",
        409,
      );
  }
  deletePiMessageEntries(
    groups.map(({ sessionId, messages }) => ({
      sessionId,
      ids: messages.map((m) => m.seq),
    })),
  );
  const removed = new Map(
    groups.map((g) => [g.sessionId, new Set(g.messages.map((m) => m.entryId))]),
  );
  const events = new Set<string>();
  for (const { sessionId, messages } of groups) {
    const purge = sqlite.prepare(
      "DELETE FROM session_search WHERE session_id = ? AND entry_id = ?",
    );
    for (const { entryId, eventId } of messages) {
      purge.run(sessionId, entryId);
      if (eventId && byId(homeEvents, eventId)?.sessionId === sessionId) events.add(eventId);
    }
    updateRows(sessions, { revision: sql`${sessions.revision} + 1` }, eq(sessions.id, sessionId));
  }
  if (note.sourceEventId) events.add(note.sourceEventId);
  if (events.size) {
    deleteRows(homeMemoryCaptures, inArray(homeMemoryCaptures.eventId, [...events]));
    updateRows(
      homeEvents,
      { prompt: { text: "" }, reply: null, error: null },
      and(inArray(homeEvents.id, [...events]), inArray(homeEvents.sessionId, [...removed.keys()])),
    );
  }
  const siblings = db
    .select()
    .from(homeMemories)
    .where(and(eq(homeMemories.userId, note.userId), eq(homeMemories.agentId, note.agentId)))
    .all();
  for (const sibling of siblings) {
    const sources = sibling.sources.filter((s) => !removed.get(s.sessionId)?.has(s.entryId));
    if (
      sources.length !== sibling.sources.length ||
      (sibling.sourceEventId && events.has(sibling.sourceEventId))
    )
      updateRows(
        homeMemories,
        { sources, sourceQuote: null, sourceEventId: null, sourceEntryId: null },
        eq(homeMemories.id, sibling.id),
      );
  }
}
