import {
  extractLiteralAnchors,
  extractSearchTerms,
  matchesLiteralAnchors,
} from "../text-search.ts";

const MAX_EXCERPT_LINES = 14;
const MAX_EXCERPT_CHARS = 1_800;
type Heading = { line: number; level: number; text: string };

function scanMarkdown(lines: readonly string[]) {
  const fences: Array<{ start: number; end: number }> = [];
  const headings: Heading[] = [];
  let fence: { char: string; len: number; start: number } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!fence) {
      const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (open) {
        fence = { char: open[1]![0]!, len: open[1]!.length, start: i };
        continue;
      }
      const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (heading) headings.push({ line: i, level: heading[1]!.length, text: heading[2]!.trim() });
    } else if (new RegExp(`^\\s{0,3}${fence.char}{${fence.len},}\\s*$`).test(line)) {
      fences.push({ start: fence.start, end: i });
      fence = undefined;
    }
  }
  if (fence) fences.push({ start: fence.start, end: lines.length - 1 });
  return { fences, headings };
}

const lineForOffset = (content: string, offset: number) =>
  content.slice(0, Math.max(0, Math.min(content.length, offset))).split("\n").length - 1;

function headingPathAt(headings: readonly Heading[], lineIndex: number): string[] {
  const stack: Heading[] = [];
  for (const h of headings) {
    if (h.line > lineIndex) break;
    while (stack.length && stack.at(-1)!.level >= h.level) stack.pop();
    stack.push(h);
  }
  return stack.map((h) => h.text);
}

function findMatchingLine(lines: readonly string[], start: number, end: number, query: string) {
  const anchors = extractLiteralAnchors(query);
  if (anchors.length)
    for (let i = start; i <= end; i++) if (matchesLiteralAnchors(lines[i]!, anchors)) return i;
  const terms = extractSearchTerms(query);
  const needles = terms.length
    ? terms
    : query
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length >= 2);
  if (!needles.length) return -1;
  let best = -1,
    bestHits = 0;
  for (let i = start; i <= end; i++) {
    const lower = lines[i]!.normalize("NFKC").toLowerCase();
    const hits = needles.reduce((n, needle) => n + Number(lower.includes(needle)), 0);
    if (hits > bestHits) {
      bestHits = hits;
      best = i;
      if (hits === needles.length) break;
    }
  }
  return best;
}

export function extractKnowledgeExcerpt(
  content: string,
  query: string,
  match?: { start: number; end: number },
): { fromLine: number; toLine: number; excerpt: string; headingPath: string[] } {
  const lines = content.split(/\r?\n/);
  if (!lines.length) return { fromLine: 1, toLine: 1, excerpt: "", headingPath: [] };
  const { fences, headings } = scanMarkdown(lines);
  const headingLines = new Set(headings.map((h) => h.line));
  const fenceAt = (line: number) => fences.find((f) => line >= f.start && line <= f.end);

  let anchor = 0;
  if (match && match.start >= 0 && match.start < content.length) {
    const chunkStart = lineForOffset(content, match.start);
    const chunkEnd = Math.min(
      lines.length - 1,
      Math.max(chunkStart, lineForOffset(content, match.end)),
    );
    const refined = findMatchingLine(lines, chunkStart, chunkEnd, query);
    anchor = refined >= 0 ? refined : chunkStart;
  } else {
    anchor = Math.max(0, findMatchingLine(lines, 0, lines.length - 1, query));
  }

  let sectionStart = 0,
    sectionEnd = lines.length - 1;
  for (const h of headings) {
    if (h.line <= anchor) sectionStart = h.line;
    else {
      sectionEnd = h.line - 1;
      break;
    }
  }

  const anchorFence = fenceAt(anchor);
  let start = anchorFence ? anchorFence.start : anchor;
  let end = anchorFence ? anchorFence.end : anchor;
  if (!anchorFence) {
    const canJoin = (i: number) => lines[i]!.trim() !== "" && !headingLines.has(i) && !fenceAt(i);
    while (start > sectionStart && canJoin(start - 1)) start--;
    while (end < sectionEnd && canJoin(end + 1)) end++;
  }
  for (
    let step = 0;
    step < 2 && start > sectionStart && end - start + 1 < MAX_EXCERPT_LINES;
    step++
  ) {
    if (fenceAt(start - 1)) break;
    start--;
  }

  let chars = lines.slice(start, end + 1).join("\n").length;
  while (end < sectionEnd && end - start + 1 < MAX_EXCERPT_LINES) {
    const next = end + 1;
    if (headingLines.has(next)) break;
    const f = fenceAt(next);
    if (f) {
      const fenceLen = lines.slice(f.start, f.end + 1).join("\n").length;
      if (f.end - start + 1 <= MAX_EXCERPT_LINES + 4 && chars + 1 + fenceLen <= MAX_EXCERPT_CHARS) {
        end = f.end;
        chars += 1 + fenceLen;
      }
      break;
    }
    const nextLen = 1 + lines[next]!.length;
    if (chars + nextLen > MAX_EXCERPT_CHARS) break;
    end = next;
    chars += nextLen;
  }

  return {
    fromLine: start + 1,
    toLine: end + 1,
    excerpt: lines
      .slice(start, end + 1)
      .join("\n")
      .slice(0, MAX_EXCERPT_CHARS),
    headingPath: headingPathAt(headings, anchor),
  };
}
