import { replaceGenerativeUi, type SessionSearchResult } from "@carmel-agent/shared";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Cursor } from "@earendil-works/pi-durable";
import { sqlite } from "../db/index.ts";
import { errorMessage } from "../errors.ts";
import * as TS from "../text-search.ts";
import { startWakeLoop, type WakeLoop } from "../wake-loop.ts";
import { forgottenEntryIds } from "./session-memory-links.ts";
import { readVisibleAgent } from "./agent-access.ts";
import {
  displayEntries,
  resolveEntryId,
  SessionEntryNotFoundError,
  textFromContent,
  withPiSession,
} from "./pi-session-storage.ts";

export const RECENT_WORK_WINDOW_MS = 48 * 3_600_000;
export const RECENT_WORK_MAX_LINES = 10;
export const RECENT_WORK_MAX_CHARS = 1_400;
export type SessionSearchOptions = {
  since?: string;
  until?: string;
  excludeSessionId?: string;
  beforeSeqBySession?: ReadonlyMap<string, number>;
  limit?: number;
};

type SearchRow = {
  sessionId: string;
  entryId: string;
  title: string;
  text: string;
  updatedAt: number;
};
type StaleRow = { id: string; revision: number; updatedAt: number; archivedAt: number | null };

const SPAN_UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 } as const;
const inFlightIndexes = new Map<string, Promise<void>>();
let indexerLoop: WakeLoop | undefined;
let indexerBatch: Promise<unknown> | undefined;
let indexerStopped = false;

const sqlAll = <T>(query: string, ...params: unknown[]) =>
  sqlite.prepare(query).all(...params) as T[];
const sqlGet = <T>(query: string, ...params: unknown[]) =>
  sqlite.prepare(query).get(...params) as T | undefined;
const recallTitle = `CASE WHEN EXISTS (
  SELECT 1 FROM forgotten_messages h WHERE h.session_id = s.id
) THEN '' ELSE s.title END`;

const availableForRecall = `NOT EXISTS (
  SELECT 1 FROM forgotten_messages h WHERE h.session_id = f.session_id AND h.entry_id = f.entry_id
)`;

const sessionLink = (agentId: string, sessionId: string, entryId?: string | null) =>
  `/agents/${agentId}/sessions/${sessionId}${entryId ? `?entry=${encodeURIComponent(entryId)}` : ""}`;
const textOf = (entry: ReturnType<typeof displayEntries>[number]) =>
  entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant")
    ? textFromContent(entry.message.content, "\n")
    : "";
const indexedRevision = (sessionId: string) =>
  sqlGet<{ revision: number }>(
    "SELECT revision FROM session_search_state WHERE session_id = ?",
    sessionId,
  )?.revision;

async function indexSession(sessionId: string, revision: number): Promise<void> {
  if (indexedRevision(sessionId) === revision) return;
  if (inFlightIndexes.has(sessionId)) {
    await inFlightIndexes.get(sessionId);
    if (indexedRevision(sessionId) === revision) return;
  }
  const task = (async () => {
    if (indexedRevision(sessionId) === revision) return;
    const entries: Array<{ entryId: string; text: string }> = [];
    try {
      await withPiSession(sessionId, async (pi) => {
        for (let cursor: Cursor | undefined; ;) {
          const page = await pi.conversation.entries(
            { order: "ascending" },
            250,
            cursor,
            BACKGROUND_CONTEXT,
          );
          for (const entry of displayEntries(page.items, sessionId)) {
            const text = replaceGenerativeUi(textOf(entry), "");
            if (text) entries.push({ entryId: entry.id, text });
          }
          if (!(cursor = page.next)) break;
        }
      });
    } catch (error) {
      if (error instanceof SessionEntryNotFoundError) return;
      throw error;
    }
    sqlite.transaction(() => {
      if (!sqlGet("SELECT 1 FROM sessions WHERE id = ? AND revision = ?", sessionId, revision))
        return;
      sqlite.prepare("DELETE FROM session_search WHERE session_id = ?").run(sessionId);
      const ins = sqlite.prepare(
        "INSERT INTO session_search(session_id, entry_id, text) VALUES (?, ?, ?)",
      );
      for (const e of entries) ins.run(sessionId, e.entryId, e.text);
      sqlite
        .prepare("INSERT OR REPLACE INTO session_search_state(session_id, revision) VALUES (?, ?)")
        .run(sessionId, revision);
    })();
  })().finally(() => {
    if (inFlightIndexes.get(sessionId) === task) inFlightIndexes.delete(sessionId);
  });
  inFlightIndexes.set(sessionId, task);
  await task;
}

async function indexStaleSessionsBatch(): Promise<number | undefined> {
  const stale = sqlAll<{ id: string; revision: number }>(
    `SELECT s.id, s.revision FROM sessions s LEFT JOIN session_search_state st ON st.session_id = s.id
     WHERE st.revision IS NULL OR st.revision != s.revision ORDER BY s.updated_at DESC LIMIT 10`,
  );
  let indexed = 0;
  for (const row of stale) {
    if (indexerStopped) return undefined;
    try {
      await indexSession(row.id, row.revision);
      indexed++;
    } catch (e) {
      console.warn(`Session search indexing failed for ${row.id}:`, errorMessage(e));
    }
  }
  return stale.length === 10 && indexed > 0 ? Date.now() + 50 : undefined;
}

export function startSessionSearchIndexer() {
  if (indexerLoop) return;
  indexerStopped = false;
  indexerLoop = startWakeLoop({
    topics: ["sessions"],
    sweepMs: 60_000,
    debounceMs: 150,
    run() {
      const batch = indexStaleSessionsBatch().finally(() => {
        if (indexerBatch === batch) indexerBatch = undefined;
      });
      return (indexerBatch = batch);
    },
    onError: (e) => console.warn("Session search indexer failed:", errorMessage(e)),
  });
}

export function stopSessionSearchIndexer() {
  indexerStopped = true;
  indexerLoop?.stop();
  indexerLoop = undefined;
}
export const drainSessionSearchIndexer = async () =>
  void (await Promise.allSettled([indexerBatch, ...inFlightIndexes.values()]));

async function indexSessions(owned: Array<{ id: string; revision: number; updatedAt: number }>) {
  const stale = owned.filter((s) => indexedRevision(s.id) !== s.revision);
  if (!stale.length) return;
  const targets = indexerLoop
    ? [...stale].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8)
    : stale;
  for (const s of targets) await indexSession(s.id, s.revision);
  if (indexerLoop && stale.length > targets.length) indexerLoop.wake();
}

export function parseSessionTimeBound(
  value: string | undefined,
  endOfDay = false,
  nowMs = Date.now(),
): number | null {
  const text = value?.trim().toLowerCase();
  if (!text) return null;
  const span = /^(\d{1,4})\s*([mhdw])$/u.exec(text);
  if (span) return nowMs - Number(span[1]) * SPAN_UNITS[span[2] as keyof typeof SPAN_UNITS];
  const bound = (ms: number) => (endOfDay ? new Date(ms).setHours(23, 59, 59, 999) : ms);
  if (text === "today" || text === "yesterday") {
    const day = new Date(nowMs);
    day.setHours(0, 0, 0, 0);
    if (text === "yesterday") day.setDate(day.getDate() - 1);
    return bound(day.getTime());
  }
  if (/^\d{12,}$/u.test(text)) return Number(text);
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/u.test(text);
  const parsed = Date.parse(dateOnly ? `${text}T00:00` : value!.trim());
  return Number.isFinite(parsed) ? (dateOnly ? bound(parsed) : parsed) : null;
}

function ownedSessions(userId: string, agentId?: string) {
  if (agentId) {
    if (!readVisibleAgent(userId, agentId)) throw new Error("Agent not found.");
    return sqlAll<StaleRow>(
      `SELECT id, revision, updated_at AS updatedAt, archived_at AS archivedAt
       FROM sessions WHERE user_id = ? AND agent_id = ? ORDER BY updated_at DESC, id`,
      userId,
      agentId,
    );
  }
  return sqlAll<StaleRow>(
    `SELECT s.id, s.revision, s.updated_at AS updatedAt, s.archived_at AS archivedAt
     FROM sessions s JOIN agents a ON a.id = s.agent_id
     WHERE s.user_id = @userId AND (a.owner_user_id = @userId OR a.shared = 1)`,
    { userId },
  );
}

export async function searchGlobalSessions(
  userId: string,
  query: string,
): Promise<SessionSearchResult[]> {
  const text = query.trim();
  if (!text) return [];
  await indexSessions(ownedSessions(userId));
  return sqlAll<{
    sessionId: string;
    agentId: string;
    title: string;
    entryId: string | null;
    excerpt: string;
  }>(
    `WITH message_matches AS (
       SELECT s.id AS sessionId, s.agent_id AS agentId, s.title, f.entry_id AS entryId,
         substr(f.text, max(1, instr(lower(f.text), lower(@text)) - 80), max(280, length(@text) + 80)) AS excerpt,
         s.updated_at AS updatedAt,
         row_number() OVER (PARTITION BY f.text ORDER BY s.updated_at DESC, s.id, f.entry_id) AS dup
       FROM session_search f JOIN sessions s ON s.id = f.session_id JOIN agents a ON a.id = s.agent_id
       WHERE s.user_id = @userId AND (a.owner_user_id = @userId OR a.shared = 1) AND instr(lower(f.text), lower(@text)) > 0
     )
     SELECT s.id AS sessionId, s.agent_id AS agentId, s.title, NULL AS entryId, '' AS excerpt, s.updated_at AS updatedAt, 0 AS kind
     FROM sessions s JOIN agents a ON a.id = s.agent_id
     WHERE s.user_id = @userId AND (a.owner_user_id = @userId OR a.shared = 1) AND instr(lower(s.title), lower(@text)) > 0
     UNION ALL
     SELECT sessionId, agentId, title, entryId, excerpt, updatedAt, 1 AS kind FROM message_matches WHERE dup = 1
     ORDER BY kind, updatedAt DESC, sessionId, entryId LIMIT 50`,
    { text, userId },
  ).map(({ sessionId, agentId, title, entryId, excerpt }) => ({
    sessionId,
    agentId,
    title,
    ...(entryId ? { entryId } : {}),
    excerpt,
    link: sessionLink(agentId, sessionId, entryId),
  }));
}

export async function searchSessions(
  userId: string,
  agentId: string,
  query: string,
  includeArchived = false,
  options?: SessionSearchOptions,
) {
  const sinceMs = parseSessionTimeBound(options?.since, false);
  const untilMs = parseSessionTimeBound(options?.until, true);
  const bound = Math.min(20, Math.max(1, options?.limit ?? 20));
  const owned = ownedSessions(userId, agentId).filter(
    (s) =>
      (includeArchived || !s.archivedAt) &&
      (!options?.excludeSessionId || s.id !== options.excludeSessionId) &&
      (sinceMs === null || s.updatedAt >= sinceMs),
  );
  if (!owned.length) return [];
  await indexSessions(owned);

  const trimmed = query.trim();
  const candidates = new Map<string, SearchRow & { ftsOrder: number }>();
  const addRows = (where: string, orderBy: string, extra: unknown[] = [], offset = 0) => {
    sqlAll<SearchRow>(
      `SELECT f.session_id AS sessionId, f.entry_id AS entryId, ${recallTitle} AS title, f.text, s.updated_at AS updatedAt
       FROM session_search f JOIN sessions s ON s.id = f.session_id
       WHERE ${where} AND ${availableForRecall} AND s.user_id = ? AND s.agent_id = ? AND (? OR s.archived_at IS NULL)
       ORDER BY ${orderBy} LIMIT ?`,
      ...extra,
      userId,
      agentId,
      includeArchived ? 1 : 0,
      bound * 3,
    ).forEach((row, i) => {
      const key = `${row.sessionId}:${row.entryId}`;
      if (!candidates.has(key)) candidates.set(key, { ...row, ftsOrder: offset + i });
    });
  };

  let terms: string[] = [];
  if (!trimmed) {
    if (sinceMs === null && untilMs === null) return [];
    addRows("1 = 1", "s.updated_at DESC, f.rowid DESC");
  } else {
    terms = TS.extractSearchTerms(trimmed);
    if (!terms.length) terms = (trimmed.toLowerCase().match(/[^\s]+/gu) ?? []).slice(0, 8);
    if (!terms.length) return [];
    const isFtsWord = (t: string) => !TS.hasCjk(t) && /^[\p{L}\p{N}_-]+$/u.test(t);
    const ftsTerms = terms.filter(isFtsWord);
    const subTerms = terms.filter((t) => !isFtsWord(t));
    if (ftsTerms.length) {
      try {
        addRows("session_search MATCH ?", "rank", [
          ftsTerms.map(TS.ftsTermExpression).join(" OR "),
        ]);
      } catch {}
    }
    if (subTerms.length || !candidates.size)
      addRows(
        "instr(lower(f.text), lower(?)) > 0",
        "s.updated_at DESC, f.rowid DESC",
        [subTerms[0] ?? trimmed.toLowerCase()],
        1000,
      );
  }

  const anchors = trimmed ? TS.extractLiteralAnchors(trimmed) : [];
  const minMatches = terms.length ? TS.requiredTermMatches(terms) : 0;
  return [...candidates.values()]
    .flatMap((row) => {
      if (options?.excludeSessionId && row.sessionId === options.excludeSessionId) return [];
      const maxSeq = options?.beforeSeqBySession?.get(row.sessionId);
      const seq = /^durable:\d+$/u.test(row.entryId) ? Number(row.entryId.slice(8)) : null;
      if (maxSeq !== undefined && seq !== null && seq >= maxSeq) return [];
      if (sinceMs !== null && row.updatedAt < sinceMs) return [];
      if (untilMs !== null && row.updatedAt > untilMs && sinceMs === null) return [];
      const excerpt = row.text.slice(0, 1600);
      if (!excerpt || (anchors.length && !TS.matchesLiteralAnchors(row.text, anchors))) return [];
      if (terms.length && TS.countMatchedTerms(excerpt, terms) < minMatches) return [];
      return [{ ...row, excerpt, score: terms.length ? TS.countMatchedTerms(row.text, terms) : 0 }];
    })
    .sort((a, b) =>
      trimmed
        ? b.score - a.score || a.ftsOrder - b.ftsOrder || b.updatedAt - a.updatedAt
        : a.ftsOrder - b.ftsOrder,
    )
    .slice(0, bound)
    .map(({ sessionId, entryId, title, excerpt }) => ({
      sessionId,
      entryId,
      title,
      excerpt,
      link: sessionLink(agentId, sessionId, entryId),
    }));
}

export const recallHomeConversations = (
  userId: string,
  agentId: string,
  homeSessionId: string,
  query: string,
  limit = 4,
) => {
  const q = query.trim().slice(0, 500);
  return TS.queryEffectiveLength(q) < 8
    ? Promise.resolve([])
    : searchSessions(userId, agentId, q, false, { excludeSessionId: homeSessionId, limit });
};

const pad = (n: number) => String(n).padStart(2, "0");
const dayOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const foldBriefText = (text: string, max: number) => {
  const s = text
    .replace(/<\/?[a-z_][\w-]*[^>]*>/giu, "")
    .replace(/```/gu, "'''")
    .replace(/\s+/gu, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

export function buildHomeRecentWorkBrief(
  userId: string,
  agentId: string,
  homeSessionId: string,
  nowMs = Date.now(),
): string | undefined {
  if (!readVisibleAgent(userId, agentId)) return undefined;
  const rows = sqlAll<{
    kind: "task" | "session";
    id: string;
    title: string;
    status: string | null;
    updatedAt: number;
    detail: string | null;
  }>(
    `SELECT 'task' AS kind, i.id, i.title, i.status, i.updated_at AS updatedAt,
       COALESCE(
         NULLIF((SELECT a.summary FROM issue_attempts a WHERE a.issue_id = i.id ORDER BY a.created_at DESC LIMIT 1), ''),
         NULLIF(i.verdict_summary, ''), NULLIF(i.last_run_detail, ''), i.description
       ) AS detail
     FROM issues i WHERE i.user_id = @userId AND i.agent_id = @agentId AND i.updated_at >= @since
     UNION ALL
     SELECT 'session' AS kind, s.id, ${recallTitle} AS title, NULL AS status, s.updated_at AS updatedAt,
       (SELECT f.text FROM session_search f WHERE f.session_id = s.id AND ${availableForRecall} ORDER BY f.rowid DESC LIMIT 1) AS detail
     FROM sessions s
     WHERE s.user_id = @userId AND s.agent_id = @agentId AND s.id != @homeSessionId AND s.updated_at >= @since
       AND s.archived_at IS NULL AND s.issue_id IS NULL
     ORDER BY updatedAt DESC LIMIT @limit`,
    {
      userId,
      agentId,
      homeSessionId,
      since: nowMs - RECENT_WORK_WINDOW_MS,
      limit: RECENT_WORK_MAX_LINES,
    },
  );
  const today = new Date(nowMs);
  const yest = new Date(today);
  yest.setDate(today.getDate() - 1);
  const [todayDay, yestDay] = [dayOf(today), dayOf(yest)];
  const lines: string[] = [];
  let chars = 0;
  for (const r of rows) {
    const d = new Date(r.updatedAt);
    const day = dayOf(d);
    const when = `${day === todayDay ? "today" : day === yestDay ? "yesterday" : day} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const label =
      r.kind === "task"
        ? `task "${foldBriefText(r.title, 60)}" (${r.status} · /agents/${agentId}/tasks/${r.id})`
        : `session "${foldBriefText(r.title || "Chat", 60)}" (${sessionLink(agentId, r.id)})`;
    const line = `- ${when} · ${label}${r.detail ? ` · "${foldBriefText(r.detail, 160)}"` : ""}`;
    if (chars + line.length + 1 > RECENT_WORK_MAX_CHARS) break;
    lines.push(line);
    chars += line.length + 1;
  }
  return lines.length ? lines.join("\n") : undefined;
}

export async function readSessionExcerpt(
  userId: string,
  agentId: string,
  sessionId: string,
  beforeEntryId?: string,
  limit = 30,
) {
  if (!readVisibleAgent(userId, agentId)) throw new Error("Agent not found.");
  const session = sqlGet<{ title: string }>(
    `SELECT ${recallTitle} AS title FROM sessions s WHERE id = ? AND user_id = ? AND agent_id = ?`,
    sessionId,
    userId,
    agentId,
  );
  if (!session) throw new Error("Conversation not found.");
  return withPiSession(sessionId, async (pi) => {
    const maxEntryId = beforeEntryId ? await resolveEntryId(pi, beforeEntryId) : undefined;
    const page = await pi.conversation.entries(
      { order: "descending", maxEntryId },
      Math.min(limit, 100),
      undefined,
      BACKGROUND_CONTEXT,
    );
    if (maxEntryId && page.items[0]?.id !== maxEntryId)
      return { sessionId, title: session.title, messages: [], truncated: false };
    const hidden = forgottenEntryIds(sessionId);
    let remaining = 12000;
    const messages = displayEntries(page.items, sessionId)
      .flatMap((entry) => {
        if (hidden.has(entry.id)) return [];
        const text = textOf(entry).slice(0, Math.min(2000, remaining));
        remaining -= text.length;
        return text ? [{ entryId: entry.id, text }] : [];
      })
      .reverse();
    return {
      sessionId,
      title: session.title,
      messages,
      truncated: Boolean(page.next) || remaining <= 0,
    };
  });
}
