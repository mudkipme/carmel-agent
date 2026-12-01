import {
  extractLiteralAnchors,
  extractSearchTerms,
  matchesLiteralAnchors,
} from "../text-search.ts";

const MAX_EXCERPT_LINES = 14;
const MAX_EXCERPT_CHARS = 1_800;

type FenceSpan = { start: number; end: number };

function scanMarkdownStructure(lines: readonly string[]) {
  const fences: FenceSpan[] = [];
  const headings: Array<{ line: number; level: number; text: string }> = [];
  let fenceChar = "";
  let fenceLen = 0;
  let fenceStart = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!fenceChar) {
      const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (open) {
        fenceChar = open[1]![0]!;
        fenceLen = open[1]!.length;
        fenceStart = i;
        continue;
      }
      const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (heading) {
        headings.push({ line: i, level: heading[1]!.length, text: heading[2]!.trim() });
      }
    } else {
      const close = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (close.test(line)) {
        fences.push({ start: fenceStart, end: i });
        fenceChar = "";
        fenceLen = 0;
        fenceStart = -1;
      }
    }
  }
  if (fenceChar && fenceStart >= 0) {
    fences.push({ start: fenceStart, end: lines.length - 1 });
  }
  return { fences, headings };
}

function lineForCharOffset(content: string, offset: number): number {
  const clamped = Math.max(0, Math.min(content.length, offset));
  let line = 0;
  for (let i = 0; i < clamped; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

function headingPathAt(
  headings: ReadonlyArray<{ line: number; level: number; text: string }>,
  lineIndex: number,
): string[] {
  const stack: Array<{ level: number; text: string }> = [];
  for (const h of headings) {
    if (h.line > lineIndex) break;
    while (stack.length && stack[stack.length - 1]!.level >= h.level) stack.pop();
    stack.push({ level: h.level, text: h.text });
  }
  return stack.map((h) => h.text);
}

function findMatchingLine(
  lines: readonly string[],
  startLine: number,
  endLine: number,
  query: string,
): number {
  const anchors = extractLiteralAnchors(query);
  if (anchors.length) {
    for (let i = startLine; i <= endLine; i++) {
      if (matchesLiteralAnchors(lines[i]!, anchors)) return i;
    }
  }
  const terms = extractSearchTerms(query);
  const needles = terms.length
    ? terms
    : query
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length >= 2);
  if (!needles.length) return -1;
  let bestLine = -1;
  let bestHits = 0;
  for (let i = startLine; i <= endLine; i++) {
    const lower = lines[i]!.normalize("NFKC").toLowerCase();
    let hits = 0;
    for (const needle of needles) {
      if (lower.includes(needle)) hits++;
    }
    if (hits > bestHits) {
      bestHits = hits;
      bestLine = i;
      if (hits === needles.length) break;
    }
  }
  return bestLine;
}

export function extractKnowledgeExcerpt(
  content: string,
  query: string,
  match?: { start: number; end: number },
): { fromLine: number; toLine: number; excerpt: string; headingPath: string[] } {
  const lines = content.split(/\r?\n/);
  if (!lines.length) {
    return { fromLine: 1, toLine: 1, excerpt: "", headingPath: [] };
  }

  const { fences, headings } = scanMarkdownStructure(lines);
  const headingLineSet = new Set(headings.map((h) => h.line));
  const fenceAt = (line: number) => fences.find((f) => line >= f.start && line <= f.end);

  let anchor = 0;
  if (match && match.start >= 0 && match.start < content.length) {
    const chunkStart = lineForCharOffset(content, match.start);
    const chunkEnd = Math.min(
      lines.length - 1,
      Math.max(chunkStart, lineForCharOffset(content, match.end)),
    );
    const refined = findMatchingLine(lines, chunkStart, chunkEnd, query);
    anchor = refined >= 0 ? refined : chunkStart;
  } else {
    const found = findMatchingLine(lines, 0, lines.length - 1, query);
    anchor = found >= 0 ? found : 0;
  }

  // Stop section expansion at nearest enclosing heading above and next heading below.
  let sectionStart = 0;
  let sectionEnd = lines.length - 1;
  for (const h of headings) {
    if (h.line <= anchor) sectionStart = h.line;
    else {
      sectionEnd = h.line - 1;
      break;
    }
  }

  let start = anchor;
  let end = anchor;

  const anchorFence = fenceAt(anchor);
  if (anchorFence) {
    start = anchorFence.start;
    end = anchorFence.end;
  } else {
    // Expand to enclosing paragraph within section boundaries.
    while (
      start > sectionStart &&
      lines[start - 1]!.trim() !== "" &&
      !headingLineSet.has(start - 1)
    ) {
      const f = fenceAt(start - 1);
      if (f) break;
      start--;
    }
    while (end < sectionEnd && lines[end + 1]!.trim() !== "" && !headingLineSet.has(end + 1)) {
      const f = fenceAt(end + 1);
      if (f) break;
      end++;
    }
  }

  // Pull in up to 2 leading context lines (including the section heading if nearby).
  for (let step = 0; step < 2 && start > sectionStart; step++) {
    if (end - start + 1 >= MAX_EXCERPT_LINES) break;
    const prev = start - 1;
    const f = fenceAt(prev);
    if (f) break;
    start = prev;
  }

  // Expand trailing lines within section until line/char budget, avoiding splitting a code fence.
  let charCount = lines.slice(start, end + 1).join("\n").length;
  while (end < sectionEnd && end - start + 1 < MAX_EXCERPT_LINES) {
    const next = end + 1;
    if (headingLineSet.has(next)) break;
    const f = fenceAt(next);
    if (f) {
      const fenceText = lines.slice(f.start, f.end + 1).join("\n");
      if (
        f.end - start + 1 <= MAX_EXCERPT_LINES + 4 &&
        charCount + 1 + fenceText.length <= MAX_EXCERPT_CHARS
      ) {
        end = f.end;
        charCount += 1 + fenceText.length;
      }
      break;
    }
    const nextLen = 1 + lines[next]!.length;
    if (charCount + nextLen > MAX_EXCERPT_CHARS) break;
    end = next;
    charCount += nextLen;
  }

  // Clamp if a single huge fence exceeded MAX_EXCERPT_CHARS.
  let excerpt = lines.slice(start, end + 1).join("\n");
  if (excerpt.length > MAX_EXCERPT_CHARS) {
    excerpt = excerpt.slice(0, MAX_EXCERPT_CHARS);
  }

  return {
    fromLine: start + 1,
    toLine: end + 1,
    excerpt,
    headingPath: headingPathAt(headings, anchor),
  };
}
