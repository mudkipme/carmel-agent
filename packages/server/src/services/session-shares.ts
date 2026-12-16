import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import * as Shared from "@carmel-agent/shared";
import { db } from "../db/index.ts";
import { agents, sessionShares, sessions, type SharedMessageRecord } from "../db/schema.ts";
import { now } from "../db/seed.ts";
import { HttpError } from "../errors.ts";
import { byId, findOne } from "./db-helpers.ts";
import { PENDING_ENTRY_ID_PREFIX } from "./pi-session-storage.ts";
import { entryImageResponse } from "./session-images.ts";
import { readSessionMessageEntries, type SessionMessageEntry } from "./session-store.ts";

type ShareRow = typeof sessionShares.$inferSelect;

const serializeShare = (row: ShareRow): Shared.SessionShare => ({
  token: row.id,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

export function readSessionShare(sessionId: string) {
  const row = findOne(sessionShares, eq(sessionShares.sessionId, sessionId));
  return row ? serializeShare(row) : null;
}

/** Shares the session's current conversation, or replaces an existing share's copy and keeps its link. */
export async function publishSessionShare(sessionId: string) {
  const session = byId(sessions, sessionId);
  if (!session) throw new HttpError("Session not found.", 404);
  const messages = projectSharedMessages(await readSessionMessageEntries(sessionId));
  if (!messages.length) throw new HttpError("This conversation has no messages to share.", 409);
  const agent = byId(agents, session.agentId);
  const snapshot = {
    title: session.title,
    agentName: agent?.name ?? "",
    messages,
    generativeUiEnabled: agent?.generativeUiEnabled ?? false,
    updatedAt: now(),
  };
  const existing = findOne(sessionShares, eq(sessionShares.sessionId, sessionId));
  if (existing) {
    db.update(sessionShares).set(snapshot).where(eq(sessionShares.id, existing.id)).run();
    return serializeShare({ ...existing, ...snapshot });
  }
  const row = {
    id: randomBytes(16).toString("base64url"),
    sessionId,
    ...snapshot,
    createdAt: snapshot.updatedAt,
  };
  db.insert(sessionShares).values(row).run();
  return serializeShare(row);
}

export function deleteSessionShare(sessionId: string) {
  db.delete(sessionShares).where(eq(sessionShares.sessionId, sessionId)).run();
}

export function readSharedConversation(token: string): Shared.SharedConversation | undefined {
  const row = byId(sessionShares, token);
  if (!row) return undefined;
  let image = 0;
  return {
    title: row.title,
    agentName: row.agentName,
    sharedAt: row.updatedAt,
    generativeUiEnabled: row.generativeUiEnabled,
    messages: row.messages.map((m) => ({
      role: m.role,
      text: m.text,
      ...(m.skill ? { skill: m.skill } : {}),
      images: m.images.map((img) => ({
        mimeType: img.mimeType,
        url: `/api/public/shares/${encodeURIComponent(token)}/images/${image++}`,
      })),
    })),
  };
}

export function sharedImageResponse(token: string, index: number) {
  const row = byId(sessionShares, token);
  const image = row?.messages.flatMap((m) => m.images)[index];
  return row && image
    ? entryImageResponse(row.sessionId, image.entryId, image.index, false, "public, max-age=3600")
    : undefined;
}

/**
 * The conversation as its owner reads it with work collapsed: each user message, then the
 * final answer of the run that follows it. Thinking, tool calls, tool results, intermediate
 * remarks, notices, request receipts, and message references are left out.
 */
export function projectSharedMessages(entries: readonly SessionMessageEntry[]) {
  const shared: SharedMessageRecord[] = [];
  let answer: SessionMessageEntry | undefined;
  const endRun = () => {
    if (answer) shared.push(toShared(answer, "assistant"));
    answer = undefined;
  };
  for (const entry of entries) {
    if (entry.entryId.startsWith(PENDING_ENTRY_ID_PREFIX)) continue;
    const role = (entry.message as { role?: string }).role;
    if (role === "user" || role === "homeNotice") {
      endRun();
      if (role === "user" && !Shared.getUserRequestReceipt(entry.message)) {
        const message = toShared(entry, "user");
        if (message.text || message.skill || message.images.length) shared.push(message);
      }
    } else if (role === "assistant" && (textOf(entry.message) || imagesOf(entry).length)) {
      answer = entry;
    }
  }
  endRun();
  return shared;
}

function toShared(entry: SessionMessageEntry, role: SharedMessageRecord["role"]) {
  const text = textOf(entry.message);
  const skill = role === "user" ? Shared.parseSkillInvocation(text) : undefined;
  return {
    role,
    text: skill ? (skill.prompt ?? "") : text,
    ...(skill ? { skill: skill.name } : {}),
    images: imagesOf(entry),
  } satisfies SharedMessageRecord;
}

function textOf(message: AgentMessage) {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((p) =>
      Shared.isRecord(p) && p.type === "text" && typeof p.text === "string" ? [p.text] : [],
    )
    .join("\n\n")
    .trim();
}

function imagesOf({ entryId, message }: SessionMessageEntry) {
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];
  return content
    .filter((p) => Shared.isRecord(p) && p.type === "image")
    .map((p, index) => ({
      entryId,
      index,
      mimeType: typeof p.mimeType === "string" ? p.mimeType : "image/png",
    }));
}
