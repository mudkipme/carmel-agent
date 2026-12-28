import { createHash } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { sqlite } from "../db/index.ts";
import {
  extractLiteralAnchors,
  extractSearchTerms,
  ftsTermExpression,
  hasCjk,
} from "../text-search.ts";
import { chunkMarkdown } from "./chunks.ts";
import {
  embedDocuments,
  embeddingEndpoint,
  EmbeddingError,
  type EmbeddingEndpoint,
} from "./embeddings.ts";

/*
 * The derived search index. A scope is one agent's Knowledge or one person's
 * private memory for an agent; every query is limited to a single scope.
 *
 * `embedded_key` records which embedding endpoint a document's vectors came
 * from, so progress survives restarts and a new endpoint re-embeds only what it
 * has not seen.
 */
export type IndexedDocument = {
  sourceId: string;
  path: string;
  title: string;
  content: string;
  stamp: string;
};
export type IndexHit = {
  sourceId: string;
  path: string;
  hash: string;
  score: number;
  match?: { start: number; end: number };
};
type DocumentRow = { id: number; sourceId: string; path: string; hash: string };

const BATCH_CHUNKS = 16;
const SCAN_CHUNKS = 500;
const RANK_CONSTANT = 60;

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export const documentTitle = (content: string, path: string) =>
  /^# (.+)$/mu.exec(content)?.[1]?.trim() ?? path;

// The tokenizer keeps a run of CJK text as one word, so index each character.
const spaceCjk = (text: string) =>
  hasCjk(text)
    ? text.replace(
        /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30fc\uff70\uff9e\uff9f]/gu,
        " $& ",
      )
    : text;

export function documentStamps(scope: string, sourceId: string) {
  return new Map(
    (
      sqlite
        .prepare(
          "SELECT path, stamp, hash FROM knowledge_documents WHERE scope = ? AND source_id = ?",
        )
        .all(scope, sourceId) as Array<{ path: string; stamp: string; hash: string }>
    ).map((row) => [row.path, row]),
  );
}

/** Keeps the embeddings of a document whose content did not change. */
export function putDocument(scope: string, doc: IndexedDocument, searchable = true) {
  const hash = sha256(doc.content);
  const where = [scope, doc.sourceId, doc.path];
  sqlite.transaction(() => {
    const kept = sqlite
      .prepare(
        "UPDATE knowledge_documents SET stamp = ? WHERE scope = ? AND source_id = ? AND path = ? AND hash = ?",
      )
      .run(doc.stamp, ...where, hash);
    if (kept.changes) return;
    removeDocument(scope, doc.sourceId, doc.path);
    const { lastInsertRowid } = sqlite
      .prepare(
        "INSERT INTO knowledge_documents(scope, source_id, path, hash, stamp) VALUES (?, ?, ?, ?, ?)",
      )
      .run(...where, hash, doc.stamp);
    if (searchable)
      sqlite
        .prepare("INSERT INTO knowledge_search(rowid, title, path, body) VALUES (?, ?, ?, ?)")
        .run(lastInsertRowid, spaceCjk(doc.title), spaceCjk(doc.path), spaceCjk(doc.content));
  })();
}

export const removeDocument = (scope: string, sourceId: string, path: string) =>
  sqlite
    .prepare("DELETE FROM knowledge_documents WHERE scope = ? AND source_id = ? AND path = ?")
    .run(scope, sourceId, path);

export const removeOtherSources = (scope: string, sourceIds: readonly string[]) =>
  sqlite
    .prepare(
      "DELETE FROM knowledge_documents WHERE scope = ? AND source_id NOT IN (SELECT value FROM json_each(?))",
    )
    .run(scope, JSON.stringify(sourceIds));

export const removeIndex = (scope: string) => removeOtherSources(scope, []);

export function indexCounts(scope: string, endpoint: EmbeddingEndpoint | undefined) {
  const row = sqlite
    .prepare(
      "SELECT count(*) AS documents, count(CASE WHEN embedded_key = ? THEN 1 END) AS embedded FROM knowledge_documents WHERE scope = ?",
    )
    .get(endpoint?.key ?? "", scope) as { documents: number; embedded: number };
  return {
    documents: row.documents,
    needsEmbedding: endpoint ? row.documents - row.embedded : 0,
  };
}

/**
 * Embeds what this endpoint has not embedded yet, saving after every batch.
 * Documents the endpoint rejects are skipped and reported at the end. Returns
 * false when the deadline passed with work left.
 */
export async function embedPending(
  scope: string,
  endpoint: EmbeddingEndpoint,
  /** Returns nothing when the document no longer matches the indexed revision. */
  load: (doc: DocumentRow) => Promise<{ title: string; content: string } | undefined>,
  options: { signal: AbortSignal; deadline: number; onProgress: () => void },
) {
  const { signal, deadline, onProgress } = options;
  const pending = sqlite
    .prepare(
      `SELECT id, source_id AS sourceId, path, hash FROM knowledge_documents
       WHERE scope = ? AND embedded_key IS NOT ? ORDER BY id`,
    )
    .all(scope, endpoint.key) as DocumentRow[];
  type Prepared = {
    doc: DocumentRow;
    chunks: Array<{ start: number; end: number }>;
    texts: string[];
  };
  const rejected: string[] = [];
  let finished = true;
  let batch: Prepared[] = [];

  const embed = async (items: Prepared[]) => {
    const texts = items.flatMap((item) => item.texts);
    const vectors: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += BATCH_CHUNKS)
      vectors.push(...(await embedDocuments(endpoint, texts.slice(i, i + BATCH_CHUNKS), signal)));
    signal.throwIfAborted();
    sqlite.transaction(() => {
      const insert = sqlite.prepare(
        "INSERT INTO knowledge_embeddings(document_id, start, end, vector) VALUES (?, ?, ?, ?)",
      );
      let next = 0;
      for (const { doc, chunks } of items) {
        const own = vectors.slice(next, (next += chunks.length));
        const marked = sqlite
          .prepare("UPDATE knowledge_documents SET embedded_key = ? WHERE id = ?")
          .run(endpoint.key, doc.id);
        if (!marked.changes) continue;
        sqlite.prepare("DELETE FROM knowledge_embeddings WHERE document_id = ?").run(doc.id);
        chunks.forEach(({ start, end }, i) => {
          const { buffer, byteOffset, byteLength } = own[i]!;
          insert.run(doc.id, start, end, Buffer.from(buffer, byteOffset, byteLength));
        });
      }
    })();
  };
  const flush = async () => {
    const items = batch;
    batch = [];
    if (!items.length) return;
    try {
      await embed(items);
    } catch (error) {
      if (!(error instanceof EmbeddingError && error.rejectedInput)) throw error;
      for (const item of items)
        try {
          await embed([item]);
        } catch (itemError) {
          if (!(itemError instanceof EmbeddingError && itemError.rejectedInput)) throw itemError;
          rejected.push(`${item.doc.path}: ${itemError.message}`);
        }
    }
    onProgress();
  };

  for (const doc of pending) {
    signal.throwIfAborted();
    if (embeddingEndpoint()?.key !== endpoint.key) break;
    if (Date.now() >= deadline) {
      finished = false;
      break;
    }
    const current = await load(doc);
    if (!current) continue;
    const chunks = chunkMarkdown(current.content);
    batch.push({
      doc,
      chunks,
      texts: chunks.map(
        ({ start, end }) => `${current.title}\n${current.content.slice(start, end)}`,
      ),
    });
    if (batch.reduce((n, item) => n + item.texts.length, 0) >= BATCH_CHUNKS) await flush();
  }
  await flush();
  if (rejected.length)
    throw new EmbeddingError(
      `${rejected.length} documents could not be embedded. ${rejected.slice(0, 3).join(" ")}`,
    );
  return finished;
}

export function searchKeywords(
  scope: string,
  sourceIds: readonly string[],
  query: string,
  limit: number,
): IndexHit[] {
  const phrase = (text: string) => `"${spaceCjk(text).replaceAll('"', " ").trim()}"`;
  const words = (
    query
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}_-]+/gu) ?? []
  ).filter((word) => !hasCjk(word));
  const terms = extractSearchTerms(query);
  const expression = (term: string) => (hasCjk(term) ? phrase(term) : ftsTermExpression(term));
  const required = extractLiteralAnchors(query).map(phrase);
  const any = [...new Set([...terms, ...words])].slice(0, 32).map(expression);
  if (!any.length && !required.length) return [];
  const statement = sqlite.prepare(
    // Rank first: joining inside the MATCH query makes SQLite scan the whole index.
    `WITH matches AS MATERIALIZED (
       SELECT rowid, bm25(knowledge_search, 4.0, 1.5, 1.0) AS rank
       FROM knowledge_search WHERE knowledge_search MATCH ?
     )
     SELECT d.source_id AS sourceId, d.path, d.hash, -m.rank AS strength
     FROM matches m JOIN knowledge_documents d ON d.id = m.rowid
     WHERE d.scope = ? AND d.source_id IN (SELECT value FROM json_each(?))
     ORDER BY m.rank, d.id LIMIT ?`,
  );
  const run = (match: string) =>
    (
      statement.all(match, scope, JSON.stringify(sourceIds), limit) as Array<
        Omit<IndexHit, "score"> & { strength: number }
      >
    ).map(({ strength, ...hit }) => ({ ...hit, score: strength / (1 + strength) }));
  // Documents with every term come first, then those with only some of them.
  const hits = terms.length ? run([...required, ...terms.map(expression)].join(" AND ")) : [];
  if (hits.length < limit) {
    const seen = new Set(hits.map((hit) => `${hit.sourceId}/${hit.path}`));
    const broad = [...required, any.length ? `(${any.join(" OR ")})` : ""].filter(Boolean);
    const floor = hits.at(-1)?.score ?? 1;
    for (const hit of run(broad.join(" AND ")))
      if (!seen.has(`${hit.sourceId}/${hit.path}`))
        hits.push({ ...hit, score: Math.min(hit.score, floor) });
  }
  return hits.slice(0, limit);
}

/** Ranks documents by their closest passage. */
export async function searchVectors(
  scope: string,
  sourceIds: readonly string[],
  endpoint: EmbeddingEndpoint,
  query: Float32Array,
  limit: number,
  signal?: AbortSignal,
): Promise<IndexHit[]> {
  const documents = sqlite
    .prepare(
      `SELECT id, source_id AS sourceId, path, hash FROM knowledge_documents
       WHERE scope = ? AND embedded_key = ? AND source_id IN (SELECT value FROM json_each(?))`,
    )
    .all(scope, endpoint.key, JSON.stringify(sourceIds)) as DocumentRow[];
  const passages = sqlite.prepare(
    "SELECT start, end, vector FROM knowledge_embeddings WHERE document_id = ?",
  );
  const hits: IndexHit[] = [];
  let scanned = 0;
  for (const { id, ...doc } of documents) {
    let best: IndexHit | undefined;
    for (const row of passages.all(id) as Array<{ start: number; end: number; vector: Buffer }>) {
      scanned++;
      const vector = new Float32Array(new Uint8Array(row.vector).buffer);
      if (vector.length !== query.length) continue;
      let score = 0;
      for (let i = 0; i < vector.length; i++) score += vector[i]! * query[i]!;
      if (!best || score > best.score)
        best = { ...doc, score, match: { start: row.start, end: row.end } };
    }
    if (best) hits.push(best);
    if (scanned >= SCAN_CHUNKS) {
      scanned = 0;
      await yieldToEventLoop();
      signal?.throwIfAborted();
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** Reciprocal rank fusion: scores of different searches are not comparable, ranks are. */
export function fuseRankings<T>(rankings: ReadonlyArray<readonly T[]>, keyOf: (item: T) => string) {
  const fused = new Map<string, { item: T; score: number }>();
  for (const ranking of rankings)
    ranking.forEach((item, rank) => {
      const entry = fused.get(keyOf(item)) ?? { item, score: 0 };
      entry.score += 1 / (RANK_CONSTANT + rank + 1);
      fused.set(keyOf(item), entry);
    });
  return [...fused.values()].sort((a, b) => b.score - a.score);
}
