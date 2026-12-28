/** Part of every embedding key, so changing how text is split re-embeds it. */
export const CHUNKING_VERSION = 1;

const CHUNK_TOKENS = 900;
const OVERLAP_TOKENS = 135;
/** How far back from the size limit a better break point may be, in tokens. */
const WINDOW_TOKENS = 200;

const BREAKS: Array<[RegExp, number]> = [
  [/\n(?=# )/g, 100],
  [/\n(?=## )/g, 90],
  [/\n(?=### )/g, 80],
  [/\n(?=#### )/g, 70],
  [/\n(?=#{5,6} )/g, 60],
  [/\n(?=(?:---|\*\*\*|___)[ \t]*\n)/g, 60],
  [/\n\n+/g, 20],
  [/\n(?=(?:[-*+]|\d+\.)\s)/g, 5],
  [/\n/g, 1],
];

// Without the model's tokenizer: about four Latin characters to a token, and
// one token for each CJK character or emoji.
const tokensOf = (codePoint: number) => (codePoint >= 0x2e80 ? 1 : 0.25);

function forward(text: string, from: number, tokens: number) {
  let pos = from;
  for (let used = 0; pos < text.length;) {
    const code = text.codePointAt(pos)!;
    used += tokensOf(code);
    if (used > tokens) break;
    pos += code > 0xffff ? 2 : 1;
  }
  return pos;
}

function backward(text: string, from: number, tokens: number) {
  let pos = from;
  for (let used = 0; pos > 0;) {
    const low = text.charCodeAt(pos - 1);
    const width = low >= 0xdc00 && low <= 0xdfff && pos > 1 ? 2 : 1;
    used += tokensOf(text.codePointAt(pos - width)!);
    if (used > tokens) break;
    pos -= width;
  }
  return pos;
}

function breakPoints(text: string) {
  const fences: Array<{ start: number; end: number }> = [];
  let open = -1;
  for (const match of text.matchAll(/^ {0,3}(?:```|~~~)/gm)) {
    if (open < 0) open = match.index;
    else {
      fences.push({ start: open, end: match.index });
      open = -1;
    }
  }
  if (open >= 0) fences.push({ start: open, end: text.length });

  const scores = new Map<number, number>();
  for (const [pattern, score] of BREAKS)
    for (const { index } of text.matchAll(pattern))
      if (score > (scores.get(index) ?? 0)) scores.set(index, score);
  const points = [...scores].sort(([a], [b]) => a - b);
  let fence = 0;
  return points.filter(([pos]) => {
    while (fence < fences.length && fences[fence]!.end <= pos) fence++;
    return !(fence < fences.length && pos > fences[fence]!.start);
  });
}

/** Splits Markdown into overlapping passages, preferring to break before headings. */
export function chunkMarkdown(text: string): Array<{ start: number; end: number }> {
  const chunks: Array<{ start: number; end: number }> = [];
  let points: Array<[number, number]> | undefined;
  for (let start = 0; start < text.length;) {
    let end = forward(text, start, CHUNK_TOKENS);
    if (end < text.length) {
      points ??= breakPoints(text);
      const windowStart = Math.max(start + 1, backward(text, end, WINDOW_TOKENS));
      let best = 0,
        cut = end;
      for (const [pos, score] of points) {
        if (pos < windowStart) continue;
        if (pos > end) break;
        const distance = (end - pos) / (end - windowStart || 1);
        const weighted = score * (1 - 0.7 * distance ** 2);
        if (weighted > best) {
          best = weighted;
          cut = pos;
        }
      }
      end = cut;
    }
    if (text.slice(start, end).trim()) chunks.push({ start, end });
    if (end >= text.length) break;
    start = Math.max(start + 1, backward(text, end, OVERLAP_TOKENS));
  }
  return chunks;
}
