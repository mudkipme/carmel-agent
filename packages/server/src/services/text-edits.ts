export type TextEdit = { oldText: string; newText: string };

const normalizeLines = (text: string) => text.replace(/\r\n?/g, "\n");

export function applyTextEdits(content: string, edits: readonly TextEdit[], label: string): string {
  const source = normalizeLines(content);
  const normalized = edits.map((e) => ({
    oldText: normalizeLines(e.oldText),
    newText: normalizeLines(e.newText),
  }));
  if (!normalized.length)
    throw new Error(`Could not edit ${label}. edits must contain at least one replacement.`);

  const single = normalized.length === 1;
  const matches = normalized.map(({ oldText, newText }, i) => {
    if (!oldText)
      throw new Error(
        single
          ? `oldText must not be empty in ${label}.`
          : `edits[${i}].oldText must not be empty in ${label}.`,
      );
    let count = 0;
    let first = -1;
    for (
      let at = source.indexOf(oldText);
      at >= 0;
      at = source.indexOf(oldText, at + oldText.length)
    ) {
      if (first < 0) first = at;
      count++;
    }
    if (count === 0)
      throw new Error(
        single
          ? `Could not find the exact text in ${label}. The old text must match exactly including all whitespace and newlines.`
          : `Could not find edits[${i}] in ${label}. The oldText must match exactly including all whitespace and newlines.`,
      );
    if (count > 1)
      throw new Error(
        single
          ? `Found ${count} occurrences of the text in ${label}. The text must be unique. Please provide more context to make it unique.`
          : `Found ${count} occurrences of edits[${i}] in ${label}. Each oldText must be unique. Please provide more context to make it unique.`,
      );
    return { editIndex: i, index: first, length: oldText.length, newText };
  });

  matches.sort((a, b) => a.index - b.index);
  for (let i = 1; i < matches.length; i++) {
    const prev = matches[i - 1]!;
    const curr = matches[i]!;
    if (prev.index + prev.length > curr.index)
      throw new Error(
        `edits[${prev.editIndex}] and edits[${curr.editIndex}] overlap in ${label}. Merge them into one edit or target disjoint regions.`,
      );
  }

  let next = source;
  for (const m of [...matches].reverse())
    next = next.slice(0, m.index) + m.newText + next.slice(m.index + m.length);
  if (next === source)
    throw new Error(
      single
        ? `No changes made to ${label}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`
        : `No changes made to ${label}. The replacements produced identical content.`,
    );
  return next;
}
