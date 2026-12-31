import * as Shared from "@carmel-agent/shared";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createModels, type Message, type Models } from "@earendil-works/pi-ai";
import * as D from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sessions } from "../db/schema.ts";
import { HttpError } from "../errors.ts";
import { dataDir } from "../paths.ts";
import { piClientIdentity } from "../runtime/model-runtime.ts";
import { publishUserStateChange } from "../state-changes.ts";
import { byId } from "./db-helpers.ts";
import { copyForgottenEntries, remapMemoryLinks } from "./session-memory-links.ts";
import { legacyUserRequestReceipt } from "./user-requests.ts";

const ctx = BACKGROUND_CONTEXT;
export const PENDING_ENTRY_ID_PREFIX = "pending:";
const sessionDoc = <T extends Record<string, JsonValue>>(kind: string, initial: () => T) =>
  D.defineDoc({ kind, version: 1, scope: "session", initial, checkpointWhen: () => false });
export const ActiveConversation = sessionDoc("carmel.active", () => ({ id: 0 }));
export const EntryIndex = sessionDoc("carmel.entry-index", () => ({}) as Record<string, number>);

export type DisplayEntry = {
  id: string;
  parentId: string | null;
  seq: number;
  timestamp: number;
} & ({ type: "message"; message: AgentMessage } | { type: "other"; native: D.EntryRecord });
export type PiSession = {
  id: string;
  native: D.Harness;
  registry: D.Registry;
  settings: D.HarnessSettings;
  models: Models;
  env?: ExecutionEnv;
  conversation: D.Conversation;
  path: string;
};
type EntryData = {
  carmelEntryId?: string;
  carmelMessage?: AgentMessage;
  timestamp?: number;
  text?: string;
  issue?: Shared.HomeIssueUpdate;
  collaboration?: Shared.CollaborationReply;
  carmelDisplayText?: string;
  carmelReferences?: Shared.MessageReference[];
  carmelUserRequestReceipt?: Shared.UserRequestReceipt;
  homeEventId?: string;
};

const directory = resolvePiStorageDirectory();
mkdirSync(directory, { recursive: true, mode: 0o700 });
const leases = new Map<string, { session: PiSession; holders: number }>();
const opening = new Map<string, Promise<PiSession>>();
const closing = new Map<string, Promise<void>>();
const NATIVE_KINDS = new Set([
  "pi.user",
  "pi.assistant",
  "pi.tool-result",
  "carmel.system-message",
  "carmel.home-input",
]);

export const durableSessionPath = (id: string) =>
  join(directory, `${createHash("sha256").update(id).digest("hex")}.sqlite`);
export const displayId = (entry: D.EntryRecord) =>
  (entry.data as EntryData | undefined)?.carmelEntryId ?? `durable:${entry.id}`;
export const textFromContent = (
  content: string | readonly { type: string; text?: string }[],
  sep = "\n\n",
  skip = 0,
) =>
  typeof content === "string"
    ? skip
      ? ""
      : content
    : content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .slice(skip)
        .map((p) => p.text)
        .join(sep);

async function track<T>(map: Map<string, Promise<T>>, key: string, promise: Promise<T>) {
  map.set(key, promise);
  try {
    return await promise;
  } finally {
    map.delete(key);
  }
}

export async function openPiSession(sessionId: string): Promise<PiSession> {
  if (closing.has(sessionId)) await closing.get(sessionId);
  if (opening.has(sessionId)) await opening.get(sessionId);
  const held = leases.get(sessionId);
  if (held) return (held.holders++, held.session);
  const owner = byId(sessions, sessionId)?.userId;
  if (!owner) throw new SessionEntryNotFoundError(`session ${sessionId}`);
  const pending = openNative(sessionId, owner).then((session) => {
    leases.set(sessionId, { session, holders: 1 });
    return session;
  });
  return track(opening, sessionId, pending);
}

async function openNative(id: string, owner: string): Promise<PiSession> {
  const path = durableSessionPath(id);
  const registry = D.createRegistry();
  const session = {
    id,
    registry,
    path,
    models: createModels(),
    settings: {} as D.HarnessSettings,
    env: undefined as ExecutionEnv | undefined,
  } as unknown as PiSession;
  const native = await D.Harness.open(
    await openNodeSqliteStorage(path),
    {
      models: () => session.models,
      identity: piClientIdentity(),
      registry,
      settings: () => session.settings,
      env: () => session.env,
    },
    ctx,
  );
  try {
    session.native = native;
    const saved = await native.snapshot(ActiveConversation, ctx);
    session.conversation = saved?.id
      ? (await native.conversation(saved.id as D.ConversationId, ctx))!
      : await native.root(ctx);
    native.observeCommits({
      advance: (pub) => pub.changes.length && publishUserStateChange(owner, "subtasks"),
      end() {},
    });
    return session;
  } catch (error) {
    await native.close(ctx);
    throw error;
  }
}

export async function closePiSession(session: PiSession) {
  const lease = leases.get(session.id);
  if (!lease || lease.session !== session || --lease.holders > 0) return;
  leases.delete(session.id);
  await track(closing, session.id, session.native.close(ctx));
}

export async function retainPiSessionCompactions(session: PiSession) {
  const pending =
    (await session.native.snapshot(D.LiveDoc, session.conversation.id, ctx))?.compactions?.filter(
      (c) => !c.blocking,
    ) ?? [];
  if (!pending.length) return;
  const held = await openPiSession(session.id);
  void Promise.all(
    pending.map(async ({ taskId }) => {
      const { outcome } = (await held.native.waitForTask(taskId, ctx)).state;
      if (outcome.status === "completed" && outcome.result.submissionId)
        await (await held.native.submission(outcome.result.submissionId, ctx))?.wait(ctx);
    }),
  )
    .finally(() => closePiSession(held))
    .catch((error) => console.warn("Background compaction cleanup failed:", error));
}

export async function withPiSession<T>(id: string, op: (session: PiSession) => Promise<T>) {
  const session = await openPiSession(id);
  try {
    return await op(session);
  } finally {
    await closePiSession(session);
  }
}

export async function scanEntries(
  tx: D.Tx,
  conversationId: D.ConversationId,
  bounds?: Pick<D.EntryQuery, "minEntryId" | "maxEntryId">,
): Promise<D.EntryRecord[]> {
  const entries: D.EntryRecord[] = [];
  for (let cursor: D.Cursor | undefined; ;) {
    const page = await tx.scanEntries(
      { conversationId, order: "ascending", ...bounds },
      500,
      cursor,
    );
    entries.push(...page.items);
    if (!(cursor = page.next)) return entries;
  }
}

export async function readPiSessionTitleMessages(session: PiSession): Promise<AgentMessage[]> {
  const messages: AgentMessage[] = [];
  let hasUser = false;
  let hasAssistant = false;
  for (let cursor: D.Cursor | undefined; ;) {
    const page = await session.conversation.entries({ order: "ascending" }, 100, cursor, ctx);
    for (const entry of displayEntries(page.items, session.id)) {
      if (entry.type !== "message") continue;
      const m = entry.message;
      if (m.role !== "user" && m.role !== "assistant") continue;
      const okA = m.role === "assistant" && !m.errorMessage;
      if (messages.length < 4 || (m.role === "user" && !hasUser) || (okA && !hasAssistant)) {
        messages.push(m);
        hasUser ||= m.role === "user";
        hasAssistant ||= okA;
      }
      if (messages.length >= 4 && hasUser && hasAssistant) return messages;
    }
    if (!(cursor = page.next)) return messages;
  }
}

function resolveEntryMessage(entry: D.EntryRecord, data: EntryData | undefined, sid?: string) {
  if (entry.kind === "carmel.notice" || entry.kind === "carmel.helper-result")
    return {
      role: "homeNotice" as const,
      text: data?.text ?? "",
      ...(data?.issue ? { issue: data.issue } : {}),
      ...(data?.collaboration ? { collaboration: data.collaboration } : {}),
      timestamp: data?.timestamp ?? 0,
    };
  if (data?.carmelMessage) return data.carmelMessage;
  const native = entry.model?.[0];
  if (native?.role === "user") {
    const text = textFromContent(native.content);
    const receipt =
      entry.kind === "carmel.user-request-response"
        ? data?.carmelUserRequestReceipt
        : entry.kind === "pi.user" && sid
          ? legacyUserRequestReceipt(sid, text)
          : undefined;
    if (receipt)
      return {
        ...native,
        content: Shared.userRequestReceiptText(receipt),
        userRequestReceipt: receipt,
        userRequestContext: text,
      } as Shared.UserRequestReceiptMessage;
    if (
      entry.kind === "carmel.referenced-input" &&
      data?.carmelReferences &&
      typeof data.carmelDisplayText === "string"
    )
      return {
        ...native,
        content: [
          { type: "text" as const, text: data.carmelDisplayText },
          ...(typeof native.content === "string"
            ? []
            : native.content.filter((p) => p.type === "image")),
        ],
        references: data.carmelReferences,
        referenceContext: textFromContent(native.content, "\n\n", 1),
      } as Shared.ReferenceMessage;
  }
  return NATIVE_KINDS.has(entry.kind) ? native : undefined;
}

export const displayEntries = (
  entries: readonly D.EntryRecord[],
  sessionId?: string,
): DisplayEntry[] =>
  entries.map((entry, i) => {
    const data = entry.data as EntryData | undefined;
    const msg = resolveEntryMessage(entry, data, sessionId);
    const base = {
      id: displayId(entry),
      parentId: i ? displayId(entries[i - 1]!) : null,
      seq: entry.id,
      timestamp: Number(data?.timestamp ?? (msg && "timestamp" in msg ? msg.timestamp : 0)),
    };
    return msg
      ? {
          ...base,
          type: "message",
          message: (data?.homeEventId
            ? { ...msg, homeEventId: data.homeEventId }
            : msg) as AgentMessage,
        }
      : { ...base, type: "other", native: entry };
  });

export function messageDraft(message: AgentMessage): D.EntryDraft {
  const safe = JSON.parse(JSON.stringify(message)) as AgentMessage;
  if (safe.role === "user") {
    if (Shared.getUserRequestReceipt(safe)) {
      const { userRequestReceipt, userRequestContext, ...model } =
        safe as Shared.UserRequestReceiptMessage;
      return {
        kind: "carmel.user-request-response",
        data: { carmelUserRequestReceipt: userRequestReceipt } as unknown as JsonValue,
        model: [{ ...model, content: userRequestContext } as Message],
      };
    }
    const refs = Shared.getMessageReferences(safe);
    if (refs.length) {
      const { references: _r, referenceContext, ...model } = safe as Shared.ReferenceMessage;
      const content =
        typeof safe.content === "string"
          ? [{ type: "text" as const, text: safe.content }]
          : safe.content;
      return {
        kind: "carmel.referenced-input",
        data: {
          carmelDisplayText: textFromContent(safe.content),
          carmelReferences: refs,
        } as unknown as JsonValue,
        model: [
          {
            ...model,
            content: [
              ...content,
              ...(referenceContext ? [{ type: "text" as const, text: referenceContext }] : []),
            ],
          } as Message,
        ],
      };
    }
  }
  return ["user", "assistant", "toolResult", "system"].includes(safe.role)
    ? {
        kind:
          safe.role === "system"
            ? "carmel.system-message"
            : `pi.${safe.role === "toolResult" ? "tool-result" : safe.role}`,
        model: [safe as Message],
      }
    : { kind: "carmel.message", data: { carmelMessage: safe as unknown as JsonValue } };
}

export async function resolveEntryId(session: PiSession, id: string): Promise<D.EntryId> {
  const n = /^durable:\d+$/.test(id)
    ? Number(id.slice(8))
    : ((await session.native.snapshot(EntryIndex, ctx))?.[id] ?? NaN);
  if (!Number.isSafeInteger(n)) throw new SessionEntryNotFoundError(id);
  return n as D.EntryId;
}

function appendPendingPartial(
  entries: DisplayEntry[],
  live: D.LiveState | undefined,
  cid: D.ConversationId,
  seq: number,
) {
  const partial = live?.generation?.message;
  if (partial)
    entries.push({
      id: `${PENDING_ENTRY_ID_PREFIX}${live.run?.taskId ?? cid}`,
      parentId: entries.at(-1)?.id ?? null,
      seq,
      timestamp: partial.timestamp,
      type: "message",
      message: JSON.parse(JSON.stringify(partial)) as AgentMessage,
    });
}

async function createForkedConversation(
  tx: D.Tx,
  agent: unknown,
  source?: { conversationId: D.ConversationId; entryId: D.EntryId },
) {
  const opts = { ownership: { kind: "ownerless" as const } };
  const next = source
    ? await tx.forkConversation(source.conversationId, source.entryId, opts)
    : await tx.createConversation(opts);
  if (agent) Object.assign(await tx.doc(D.AgentDoc, next.id), structuredClone(agent));
  return next;
}

async function switchConversation<T extends { conversation: D.ConversationId }>(
  session: PiSession,
  build: (tx: D.Tx, agent: unknown) => Promise<T>,
) {
  const agent = await session.native.snapshot(D.AgentDoc, session.conversation.id, ctx);
  const result = await session.native.commit(async (tx) => {
    const out = await build(tx, agent);
    (await tx.doc(ActiveConversation)).id = out.conversation;
    return out;
  }, ctx);
  session.conversation = (await session.native.conversation(result.conversation, ctx))!;
  return result;
}

export const readPiSessionBranch = (session: PiSession): Promise<DisplayEntry[]> =>
  session.conversation.commit(async (tx) => {
    const cid = session.conversation.id;
    const entries = displayEntries(await scanEntries(tx, cid), session.id);
    appendPendingPartial(
      entries,
      await tx.doc(D.LiveDoc, cid),
      cid,
      (entries.at(-1)?.seq ?? 0) + 1,
    );
    return entries;
  }, ctx);

export async function readPiSessionPage(
  session: PiSession,
  token?: string,
  limit = 100,
  around?: string,
) {
  let cursor: D.Cursor | undefined;
  if (token) {
    const saved = JSON.parse(Buffer.from(token, "base64url").toString()) as {
      conversation: number;
      cursor: D.Cursor;
    };
    if (saved.conversation !== session.conversation.id)
      throw new Error("Conversation changed. Reload its history.");
    cursor = saved.cursor;
  }
  const maxEntryId = around ? await resolveEntryId(session, around) : undefined;
  return session.conversation.commit(async (tx) => {
    const cid = session.conversation.id;
    const page = await tx.scanEntries(
      { conversationId: cid, order: "descending", ...(maxEntryId ? { maxEntryId } : {}) },
      limit,
      cursor,
    );
    if (maxEntryId && page.items[0]?.id !== maxEntryId)
      throw new Error("Message is no longer on this conversation branch.");
    const entries = displayEntries([...page.items].reverse(), session.id);
    if (!token && !around) appendPendingPartial(entries, await tx.doc(D.LiveDoc, cid), cid, 0);
    return {
      entries,
      olderCursor: page.next
        ? Buffer.from(JSON.stringify({ conversation: cid, cursor: page.next })).toString(
            "base64url",
          )
        : undefined,
    };
  }, ctx);
}

export const appendPiMessage = async (session: PiSession, message: AgentMessage) =>
  displayId(
    await session.conversation.commit(
      (tx) => tx.appendEntry(session.conversation.id, messageDraft(message)),
      ctx,
    ),
  );

export async function navigatePiSession(session: PiSession, id: string | null) {
  const entryId = id === null ? undefined : await resolveEntryId(session, id);
  await switchConversation(session, async (tx, agent) => {
    const entry = entryId === undefined ? undefined : await tx.entry(entryId);
    if (entryId !== undefined && !entry) throw new SessionEntryNotFoundError(id!);
    const src = entry ? { conversationId: entry.conversationId, entryId: entry.id } : undefined;
    return { conversation: (await createForkedConversation(tx, agent, src)).id };
  });
}

export const replacePiSessionMessages = (sessionId: string, messages: AgentMessage[]) =>
  withPiSession(sessionId, async (session) => {
    await navigatePiSession(session, null);
    await session.conversation.commit(async (tx) => {
      for (const m of messages) await tx.appendEntry(session.conversation.id, messageDraft(m));
    }, ctx);
  });

export const readPiSessionMessageEntry = (sessionId: string, id: string) =>
  withPiSession(sessionId, async (session) => {
    let nativeId: D.EntryId;
    try {
      nativeId = await resolveEntryId(session, id);
    } catch (error) {
      if (error instanceof SessionEntryNotFoundError) return undefined;
      throw error;
    }
    const entry = await session.native.commit((tx) => tx.entry(nativeId), ctx);
    const display = entry && displayEntries([entry], session.id)[0];
    return display?.type === "message" ? display.message : undefined;
  });

export const movePiSessionToEntry = (sessionId: string, id: string) =>
  withPiSession(sessionId, (session) => navigatePiSession(session, id));

export const rewritePiSessionMessage = (
  sessionId: string,
  id: string,
  message: AgentMessage,
  truncate: boolean,
) =>
  withPiSession(sessionId, async (session) => {
    const targetId = await resolveEntryId(session, id);
    const result = await switchConversation(session, async (tx, agent) => {
      const cid = session.conversation.id;
      const entries = await scanEntries(tx, cid);
      const index = entries.findIndex((e) => e.id === targetId);
      if (index < 0 || displayEntries([entries[index]!])[0]?.type !== "message")
        throw new SessionEntryNotFoundError(id);
      const src = index ? { conversationId: cid, entryId: entries[index - 1]!.id } : undefined;
      const next = await createForkedConversation(tx, agent, src);
      const replacement = await tx.appendEntry(next.id, messageDraft(message));
      const remaps = new Map<number, D.EntryId>([[targetId, replacement.id]]);
      if (!truncate) {
        for (const { id: oldId, conversationId: _c, byTaskId: _t, ...draft } of entries.slice(
          index + 1,
        )) {
          const data =
            draft.data && typeof draft.data === "object" && !Array.isArray(draft.data)
              ? (({ carmelEntryId: _drop, ...rest }) => rest)(draft.data)
              : draft.data;
          const copy: D.EntryDraft = {
            ...draft,
            ...(data !== undefined ? { data } : {}),
            ...(draft.head ? { head: remaps.get(draft.head) ?? draft.head } : {}),
            ...(draft.edits
              ? {
                  edits: draft.edits.map((e) => ({
                    ...e,
                    target: remaps.get(e.target) ?? e.target,
                  })),
                }
              : {}),
          };
          remaps.set(oldId, (await tx.appendEntry(next.id, copy)).id);
        }
      }
      const replacements = new Map<string, string>();
      for (const old of entries.slice(index)) {
        const newId = remaps.get(old.id);
        if (newId) replacements.set(displayId(old), `durable:${newId}`);
      }
      return { conversation: next.id, entry: displayId(replacement), replacements };
    });
    remapMemoryLinks(sessionId, id, result.replacements);
    return result.entry;
  });

export const forkPiSession = (sourceId: string, targetId: string, id: string) =>
  withPiSession(sourceId, async (source) => {
    await resolveEntryId(source, id);
    const work = await source.native.inspect(ctx);
    if (work.tasks.length || work.submissions.length)
      throw new Error("Resume or stop pending Durable work before forking this session.");
    const targetPath = durableSessionPath(targetId);
    if (existsSync(targetPath)) throw new Error("Fork target storage already exists.");
    const snapshot = new Database(source.path);
    try {
      snapshot.prepare("VACUUM INTO ?").run(targetPath);
    } finally {
      snapshot.close();
    }
    try {
      await withPiSession(targetId, (target) => navigatePiSession(target, id));
      copyForgottenEntries(sourceId, targetId);
    } catch (error) {
      rmSync(targetPath, { force: true });
      throw error;
    }
  });

export async function piSessionHasPendingWork(session: PiSession, includeBackground = false) {
  if (includeBackground) {
    const work = await session.native.inspect(ctx);
    return Boolean(work.tasks.length || work.submissions.length);
  }
  return session.conversation.commit(
    async (tx) =>
      Boolean(
        (await tx.doc(D.LiveDoc, session.conversation.id)).run ||
        (await tx.doc(D.InboxDoc, session.conversation.id)).items.length,
      ),
    ctx,
  );
}

export const hasPendingPiSessionWork = (sessionId: string, includeBackground = false) =>
  withPiSession(sessionId, (session) => piSessionHasPendingWork(session, includeBackground));

export async function deletePiSession(session: typeof sessions.$inferSelect) {
  if (leases.has(session.id)) throw new Error("Cannot delete an open Pi session.");
  for (const suffix of ["", "-wal", "-shm"])
    rmSync(`${durableSessionPath(session.id)}${suffix}`, { force: true });
}

export async function deletePiSessions(records: Array<typeof sessions.$inferSelect>) {
  for (const r of records) await deletePiSession(r);
}

export class SessionEntryNotFoundError extends Error {
  constructor(id: string) {
    super(`Message entry ${id} not found`);
    this.name = "SessionEntryNotFoundError";
  }
}

function resolvePiStorageDirectory() {
  const configured = process.env.CARMEL_PI_SESSION_DIR;
  if (configured && configured !== ":memory:") return resolve(configured);
  if (process.env.DATABASE_URL === ":memory:" || configured === ":memory:") {
    const ephemeral = mkdtempSync(join(tmpdir(), "carmel-pi-sessions-"));
    process.once("exit", () => {
      try {
        rmSync(ephemeral, { recursive: true, force: true });
      } catch {}
    });
    return ephemeral;
  }
  return join(dataDir, "pi-sessions.sqlite.durable");
}

export function deletePiMessageEntries(groups: { sessionId: string; ids: number[] }[]) {
  const stores: Database.Database[] = [];
  try {
    for (const { sessionId, ids } of groups) {
      if (leases.has(sessionId) || opening.has(sessionId) || closing.has(sessionId))
        throw new HttpError("The conversation is busy. Try again when it is idle.", 409);
      const store = new Database(durableSessionPath(sessionId), { fileMustExist: true });
      stores.push(store);
      store.exec("BEGIN IMMEDIATE");
      // Durable has no single-entry deletion API. Preserve IDs and branch heads, removing
      // both the display payload and the model input so later messages keep their links.
      const erase = store.prepare(`UPDATE entries SET record = json_remove(
        json_set(record, '$.kind', 'carmel.deleted'), '$.model', '$.data', '$.edits')
        WHERE id = ? AND json_extract(record, '$.kind') != 'carmel.deleted'`);
      for (const id of ids)
        if (erase.run(id).changes !== 1)
          throw new HttpError("The conversation changed. Review the messages again.", 409);
    }
    for (const store of stores) store.exec("COMMIT");
  } finally {
    for (const store of stores) store.close();
  }
}
