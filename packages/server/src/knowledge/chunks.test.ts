import assert from "node:assert/strict";
import { test } from "node:test";
import { chunkMarkdown } from "./chunks.ts";

test("short documents are one chunk and blank ones have none", () => {
  assert.deepEqual(chunkMarkdown("# Title\n\nText"), [{ start: 0, end: 13 }]);
  assert.deepEqual(chunkMarkdown(" \n\n"), []);
});

test("long documents break before headings, overlap, and cover everything", () => {
  const section = (i: number) => `## Section ${i}\n\n${"Some sentence here. ".repeat(160)}\n\n`;
  const text = Array.from({ length: 6 }, (_, i) => section(i)).join("");
  const chunks = chunkMarkdown(text);
  assert.ok(chunks.length >= 6);
  assert.equal(chunks[0]!.start, 0);
  assert.equal(chunks.at(-1)!.end, text.length);
  for (const [i, chunk] of chunks.entries()) {
    assert.ok(chunk.end - chunk.start <= 3600);
    if (i) assert.ok(chunk.start < chunks[i - 1]!.end && chunk.start > chunks[i - 1]!.start);
  }
  assert.ok(text.slice(chunks[0]!.end).startsWith("\n## Section 1"));
});

test("CJK text gets shorter chunks and emoji are never split", () => {
  for (const unit of ["预算会议", "🥾"]) {
    const text = unit.repeat(3000);
    const chunks = chunkMarkdown(text);
    assert.equal(chunks.at(-1)!.end, text.length);
    for (const { start, end } of chunks) {
      const part = text.slice(start, end);
      assert.ok([...part].length <= 900);
      assert.doesNotMatch(part, /\p{Surrogate}/u);
    }
  }
});
