import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { HomeMemory, HomeMemorySearchHit } from "@carmel-agent/shared";
import { extractSearchTerms, hasCjk, sameSearchWord } from "../text-search.ts";

export const HOME_MEMORY_MAX_LINES = 200;
export const HOME_MEMORY_MAX_BYTES = 24_000;
export const HOME_MEMORY_TOPIC_INDEX_MAX_TOPICS = 40;
export const HOME_MEMORY_TOPIC_INDEX_MAX_CHARS = 2_000;
export const HOME_MEMORY_RECALL_MAX_CHARS = 6_000;

type Note = Pick<HomeMemory, "id" | "revision" | "scope" | "content"> &
  Partial<Pick<HomeMemory, "title" | "expiresAt">> & { fromLine?: number; toLine?: number };

export const cleanMemoryPromptText = (value: string) =>
  value
    .replace(/<\/?[a-z_][\w-]*[^>]*>/giu, (t) => t.replaceAll("<", "&lt;").replaceAll(">", "&gt;"))
    .replace(/```/gu, "'''")
    .trim();

export function renderHomeMemoryNotes(notes: readonly Note[]) {
  if (!notes.length) return "";
  return notes
    .map(({ id, scope, content, title, fromLine, toLine, expiresAt }) => {
      const cleanScope = scope ? cleanMemoryPromptText(scope) : "";
      const cleanTitle = title ? cleanMemoryPromptText(title) : "";
      const heading =
        cleanScope && cleanTitle && cleanScope.toLowerCase() !== cleanTitle.toLowerCase()
          ? `${cleanScope} / ${cleanTitle}`
          : cleanScope || cleanTitle;
      const range =
        fromLine !== undefined && toLine !== undefined ? `lines ${fromLine}–${toLine}` : "";
      const until =
        typeof expiresAt === "number" && Number.isFinite(expiresAt)
          ? `until ${new Date(expiresAt - 1).toISOString().slice(0, 10)}`
          : "";
      const meta = [heading, ...(fromLine !== undefined ? [`id: ${id}`, range] : []), until]
        .filter(Boolean)
        .join(" · ");
      const body = cleanMemoryPromptText(content)
        .replace(/\s*\n+\s*/gu, " ")
        .replace(/[ \t]+/gu, " ");
      return `- ${meta ? `[${meta}] ` : ""}${body}`;
    })
    .join("\n");
}

export function homeMemoryNotebookSize(notes: readonly Note[]) {
  const text = renderHomeMemoryNotes(notes);
  return { lines: text ? text.split("\n").length : 0, bytes: Buffer.byteLength(text, "utf8") };
}

export function homeMemoryNotebookFits(notes: readonly Note[]) {
  const size = homeMemoryNotebookSize(notes);
  return size.lines <= HOME_MEMORY_MAX_LINES && size.bytes <= HOME_MEMORY_MAX_BYTES;
}

export function packCoreNotes<T extends Note>(notes: readonly T[], tokenBudget = Infinity) {
  let text = "",
    bytes = 0,
    lines = 0;
  const overflow: T[] = [];
  for (const note of notes) {
    const rendered = renderHomeMemoryNotes([note]);
    const nextLines = lines + rendered.split("\n").length;
    const nextBytes = bytes + Buffer.byteLength(rendered) + (lines ? 1 : 0);
    const next = text ? text + "\n" + rendered : rendered;
    if (
      nextLines > HOME_MEMORY_MAX_LINES ||
      nextBytes > HOME_MEMORY_MAX_BYTES ||
      estimateTextTokens(next) > tokenBudget
    ) {
      overflow.push(note);
      continue;
    }
    text = next;
    lines = nextLines;
    bytes = nextBytes;
  }
  return { text, overflow };
}

export function homeMemoryTopicGroups(notes: readonly HomeMemory[]) {
  const groups = new Map<string, { scope: string; aliases: string[]; notes: HomeMemory[] }>();
  for (const note of notes) {
    if (note.pinned || note.placement === "core") continue;
    const topic = (note.scope || note.title || "General").trim();
    const key = topic.normalize("NFKC").toLowerCase();
    const group = groups.get(key) ?? { scope: topic, aliases: [], notes: [] };
    group.notes.push(note);
    group.aliases = [...new Set([...group.aliases, ...note.aliases])].slice(0, 12);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => a.scope.localeCompare(b.scope));
}

export function renderHomeMemoryTopicIndex(notes: readonly HomeMemory[]) {
  const lines: string[] = [];
  let chars = 0,
    omitted = 0;
  for (const { scope, aliases, notes: items } of homeMemoryTopicGroups(notes)) {
    const cleanAliases = aliases.map(cleanMemoryPromptText).filter(Boolean);
    const line = `- ${cleanMemoryPromptText(scope)}${cleanAliases.length ? ` (also: ${cleanAliases.join(", ")})` : ""} — ${items.length} ${items.length === 1 ? "note" : "notes"}`;
    const nextChars = chars + (lines.length ? 1 : 0) + line.length;
    if (
      lines.length >= HOME_MEMORY_TOPIC_INDEX_MAX_TOPICS ||
      nextChars > HOME_MEMORY_TOPIC_INDEX_MAX_CHARS - 60
    ) {
      omitted++;
      continue;
    }
    lines.push(line);
    chars = nextChars;
  }
  if (omitted) lines.push(`- …and ${omitted} more ${omitted === 1 ? "topic" : "topics"}`);
  return lines.length ? lines.join("\n") : undefined;
}

export function homeMemoryPassage(note: HomeMemorySearchHit, query: string, maxChars: number) {
  const { content } = note;
  const totalLines = content.split("\n").length;
  if (content.length <= maxChars)
    return { content, fromLine: 1, toLine: totalLines, totalLines, truncated: false };
  const limit = Math.max(0, maxChars - 2);
  const padding = Math.min(100, Math.floor(limit / 4));
  const matchWidth = limit - padding * 2;
  const regionStart = note.match?.start ?? 0;
  const regionEnd = note.match?.end ?? content.length;
  const slice = content.slice(regionStart, regionEnd);
  const terms = extractSearchTerms(query);
  const wordTerms = terms.filter((t) => !hasCjk(t));
  const hits: Array<{ word: string; start: number }> = [];
  for (const hit of slice.matchAll(/[\p{L}\p{N}_-]{2,}/gu)) {
    const matched = wordTerms.find((t) => sameSearchWord(t, hit[0].toLowerCase()));
    if (matched) hits.push({ word: matched, start: hit.index + regionStart });
  }
  const lowerSlice = slice.toLowerCase();
  for (const term of terms.filter(hasCjk)) {
    for (let at = lowerSlice.indexOf(term); at >= 0; at = lowerSlice.indexOf(term, at + 1))
      hits.push({ word: term, start: at + regionStart });
  }
  hits.sort((a, b) => a.start - b.start);
  const counts = new Map<string, number>();
  let left = 0,
    bestTerms = 0,
    bestHits = 0,
    start = regionStart;
  for (let right = 0; right < hits.length; right++) {
    const hit = hits[right]!;
    counts.set(hit.word, (counts.get(hit.word) ?? 0) + 1);
    while (left < right && hit.start + hit.word.length - hits[left]!.start > matchWidth) {
      const w = hits[left++]!.word;
      const c = counts.get(w)! - 1;
      if (c) counts.set(w, c);
      else counts.delete(w);
    }
    if (counts.size > bestTerms || (counts.size === bestTerms && right - left + 1 > bestHits)) {
      bestTerms = counts.size;
      bestHits = right - left + 1;
      start = Math.max(regionStart, hits[left]!.start - padding);
    }
  }
  start = Math.max(regionStart, Math.min(start, Math.max(regionStart, regionEnd - limit)));
  const end = Math.min(regionEnd, start + limit);
  const text = content.slice(start, end);
  const fromLine = content.slice(0, start).split("\n").length;
  return {
    content: `${start > 0 ? "…" : ""}${text}${end < content.length ? "…" : ""}`.slice(0, maxChars),
    fromLine,
    toLine: fromLine + text.split("\n").length - 1,
    totalLines,
    truncated: start > 0 || end < content.length,
  };
}
