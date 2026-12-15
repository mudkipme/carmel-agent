import { i18n } from "@lingui/core";
import type { SessionMetadata } from "@carmel-agent/shared";

export type SessionGroup<T> = { label: string; sessions: T[] };
type Groupable = Pick<SessionMetadata, "title" | "pinnedAt" | "updatedAt">;
const DAY_MS = 24 * 60 * 60 * 1000;

export function sortSessions<T extends Pick<SessionMetadata, "pinnedAt" | "updatedAt">>(
  a: T,
  b: T,
) {
  if (a.pinnedAt && b.pinnedAt) return b.pinnedAt - a.pinnedAt;
  if (a.pinnedAt) return -1;
  if (b.pinnedAt) return 1;
  return b.updatedAt - a.updatedAt;
}

export function matchesSessionQuery(session: Pick<SessionMetadata, "title">, query: string) {
  const title = session.title.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => title.includes(term));
}

export function groupSessions<T extends Groupable>(
  sessions: readonly T[],
  now = Date.now(),
  locale = i18n.locale,
): SessionGroup<T>[] {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const todayStart = today.getTime();
  const buckets = [
    { label: i18n._("Today"), from: todayStart },
    { label: i18n._("Yesterday"), from: todayStart - DAY_MS },
    { label: i18n._("Previous 7 days"), from: todayStart - 7 * DAY_MS },
    { label: i18n._("Previous 30 days"), from: todayStart - 30 * DAY_MS },
  ];
  const groups = new Map<string, T[]>();
  const year = today.getFullYear();
  for (const session of [...sessions].sort(sortSessions)) {
    const label = session.pinnedAt
      ? i18n._("Pinned")
      : (buckets.find((b) => session.updatedAt >= b.from)?.label ??
        new Date(session.updatedAt).toLocaleDateString(
          locale,
          new Date(session.updatedAt).getFullYear() === year
            ? { month: "long" }
            : { month: "long", year: "numeric" },
        ));
    const list = groups.get(label);
    if (list) list.push(session);
    else groups.set(label, [session]);
  }
  return [...groups].map(([label, grouped]) => ({ label, sessions: grouped }));
}

export function limitGroups<T>(groups: readonly SessionGroup<T>[], limit: number) {
  const shown: SessionGroup<T>[] = [];
  let remaining = limit;
  let hidden = 0;
  for (const group of groups) {
    if (remaining <= 0) {
      hidden += group.sessions.length;
      continue;
    }
    const sessions = group.sessions.slice(0, remaining);
    shown.push({ label: group.label, sessions });
    hidden += group.sessions.length - sessions.length;
    remaining -= sessions.length;
  }
  return { groups: shown, hidden };
}
