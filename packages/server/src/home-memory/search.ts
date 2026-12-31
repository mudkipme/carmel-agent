import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import {
  homeMemorySearchSchema,
  type HomeMemory,
  type HomeMemorySearchHit,
  type HomeMemorySearchInput,
  type HomeMemorySearchResult,
  type KnowledgeStatus,
} from "@carmel-agent/shared";
import { and, eq, gt, isNull, or } from "drizzle-orm";
import { homeMemories, homeMemorySettings } from "../db/schema.ts";
import { HttpError, errorMessage } from "../errors.ts";
import { embeddingEndpoint, embedQuery } from "../knowledge/embeddings.ts";
import { createIndexRunner, EMPTY_INDEX_STATUS } from "../knowledge/index-runner.ts";
import {
  documentStamps,
  embedPending,
  fuseRankings,
  indexCounts,
  putDocument,
  removeDocument,
  removeIndex,
  searchVectors,
} from "../knowledge/index-store.ts";
import { dataDir } from "../paths.ts";
import { readVisibleAgent } from "../services/agent-access.ts";
import { findAll, findOne } from "../services/db-helpers.ts";
import { sha256 } from "./llm.ts";
import {
  activeHomeMemories,
  homeMemoryOwner,
  patchHomeMemorySettings,
  readHomeMemorySettings,
  searchHomeMemories,
  serializeHomeMemory,
} from "./service.ts";

export { EMPTY_INDEX_STATUS as emptyMemoryIndexStatus };

const REFRESH_INTERVAL_MS = 5 * 60_000;
const SOURCE = "memories";
const notePath = (note: HomeMemory) => `${note.id}.md`;

export const homeMemoryIndexKey = (userId: string, agentId: string) =>
  `home-memory:${sha256(JSON.stringify([userId, agentId]))}`;

export async function purgeHomeMemoryIndex(userId: string, agentId: string) {
  const key = homeMemoryIndexKey(userId, agentId);
  await runner.cancel(key);
  removeIndex(key);
  patchHomeMemorySettings(userId, agentId, { indexStatus: null, indexDirty: true });
}

/** Drops notes that were removed right away, instead of at the next refresh. */
export async function pruneHomeMemoryIndex(userId: string, agentId: string) {
  const key = homeMemoryIndexKey(userId, agentId);
  await runner.cancel(key);
  const paths = new Set(activeHomeMemories(userId, agentId).map(notePath));
  for (const path of documentStamps(key, SOURCE).keys())
    if (!paths.has(path)) removeDocument(key, SOURCE, path);
}

const homeMemoryDocumentHeader = (note: HomeMemory) =>
  `# ${note.title || note.scope || "Memory"}\n\n`;
export const homeMemoryDocument = (note: HomeMemory) =>
  `${homeMemoryDocumentHeader(note)}${note.content}${note.aliases.length ? `\n\nAliases: ${note.aliases.join(", ")}` : ""}`;

function setStatus(
  userId: string,
  agentId: string,
  patch: Partial<KnowledgeStatus>,
  dirty?: boolean,
) {
  const current = readHomeMemorySettings(userId, agentId);
  patchHomeMemorySettings(userId, agentId, {
    indexStatus: { ...(current.indexStatus ?? EMPTY_INDEX_STATUS), ...patch },
    ...(dirty === undefined ? {} : { indexDirty: dirty }),
  });
}

export async function searchHomeMemory(
  userId: string,
  agentId: string,
  input: HomeMemorySearchInput,
  signal?: AbortSignal,
): Promise<HomeMemorySearchResult> {
  const args = homeMemorySearchSchema.parse(input);
  const settings = readHomeMemorySettings(userId, agentId);
  if (settings.mode === "off") return { memories: [], mode: "fast" };
  const keyword = (active = activeHomeMemories(userId, agentId)) =>
    args.query
      ? searchHomeMemories(userId, agentId, args.query, 20, active)
      : active.map(serializeHomeMemory);
  if (!args.query || args.mode === "fast") return { memories: keyword(), mode: "fast" };
  const key = homeMemoryIndexKey(userId, agentId);
  const endpoint = settings.retrieval.enabled ? embeddingEndpoint() : undefined;
  if (!endpoint || !settings.indexStatus?.lastUpdatedAt)
    return {
      memories: keyword(),
      mode: "fast",
      warning: "Embeddings are not ready; using keyword search.",
    };
  try {
    const query = await embedQuery(endpoint, args.query, signal);
    const hits = await searchVectors(key, [SOURCE], endpoint, query, 20, signal);
    const current = readHomeMemorySettings(userId, agentId);
    if (current.mode === "off" || !current.retrieval.enabled) return { memories: [], mode: "fast" };
    const active = activeHomeMemories(userId, agentId);
    const notesByPath = new Map(active.map((n) => [notePath(n), n]));
    const semantic: HomeMemorySearchHit[] = [];
    let stale = false;
    for (const hit of hits) {
      const note = notesByPath.get(hit.path);
      if (!note || hit.hash !== sha256(homeMemoryDocument(note))) {
        stale = true;
        continue;
      }
      const headerLen = homeMemoryDocumentHeader(note).length;
      const start = Math.max(0, (hit.match?.start ?? 0) - headerLen);
      const end = Math.min(note.content.length, (hit.match?.end ?? 0) - headerLen);
      semantic.push({
        ...serializeHomeMemory(note),
        ...(hit.match && end > start ? { match: { start, end } } : {}),
      });
    }
    let memories: HomeMemorySearchHit[];
    if (args.mode === "deep")
      memories = fuseRankings([semantic, keyword(active)], (note) => note.id).map(
        ({ item }) => item,
      );
    else {
      const seen = new Set(semantic.map((note) => note.id));
      memories = [...semantic, ...keyword(active).filter((note) => !seen.has(note.id))];
    }
    if (stale) patchHomeMemorySettings(userId, agentId, { indexDirty: true });
    const staleWarning =
      stale || current.indexDirty
        ? "Some memory changes are awaiting index refresh; current keyword matches are included."
        : undefined;
    return {
      memories: memories.slice(0, 20),
      mode: args.mode,
      ...(staleWarning
        ? {
            warning: staleWarning,
            warnings: [staleWarning],
            reasons: ["source_stale" as const],
          }
        : {}),
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (readHomeMemorySettings(userId, agentId).mode === "off")
      return { memories: [], mode: "fast" };
    const warning =
      `Semantic retrieval unavailable; using keyword search. ${errorMessage(error, "")}`.trim();
    return {
      memories: keyword(),
      mode: "fast",
      warning,
      warnings: [warning],
      reasons: ["semantic_fallback"],
    };
  }
}

export async function recallHomeMemories(userId: string, agentId: string, query: string) {
  try {
    return (
      await searchHomeMemory(
        userId,
        agentId,
        { query, mode: "semantic" },
        AbortSignal.timeout(5000),
      )
    ).memories;
  } catch {
    return readHomeMemorySettings(userId, agentId).mode === "off"
      ? []
      : searchHomeMemories(userId, agentId, query);
  }
}

async function updateIndex(userId: string, agentId: string, signal: AbortSignal) {
  const key = homeMemoryIndexKey(userId, agentId);
  const missing = documentStamps(key, SOURCE);
  for (const note of activeHomeMemories(userId, agentId)) {
    const path = notePath(note);
    const content = homeMemoryDocument(note);
    const stamp = sha256(content);
    if (missing.get(path)?.stamp !== stamp)
      putDocument(key, { sourceId: SOURCE, path, title: note.title, content, stamp }, false);
    missing.delete(path);
  }
  for (const path of missing.keys()) removeDocument(key, SOURCE, path);

  const endpoint = embeddingEndpoint();
  if (!endpoint || !indexCounts(key, endpoint).needsEmbedding) return true;
  setStatus(userId, agentId, { ...indexCounts(key, endpoint), state: "embedding" });
  const loadNote = (path: string) =>
    findOne(
      homeMemories,
      and(
        homeMemoryOwner(userId, agentId),
        eq(homeMemories.id, path.slice(0, -3)),
        or(isNull(homeMemories.expiresAt), gt(homeMemories.expiresAt, Date.now())),
      ),
    );
  return embedPending(
    key,
    endpoint,
    async ({ path, hash }) => {
      const note = loadNote(path);
      const content = note && homeMemoryDocument(note);
      return content && sha256(content) === hash
        ? { title: note.title || note.scope, content }
        : undefined;
    },
    {
      signal,
      deadline: Date.now() + REFRESH_INTERVAL_MS,
      onProgress: () => setStatus(userId, agentId, indexCounts(key, endpoint)),
    },
  );
}

const lastAttempts = new Map<string, number>();
const runner = createIndexRunner({
  alreadyRunningMessage: "Memory indexing is already running.",
  topics: ["homes", "knowledge"],
  sweepMs: REFRESH_INTERVAL_MS,
  debounceMs: 250,
  label: "Memory indexing",
  // Earlier versions kept plain-text copies of notes here for the runner.
  // Forgetting a note no longer reaches them, so they must not stay behind.
  async onStart() {
    for (const folder of ["home-memory", "home-memory-undo"])
      await rm(resolve(dataDir, folder), { recursive: true, force: true });
  },
  tick() {
    if (!embeddingEndpoint()) return;
    const nowMs = Date.now();
    for (const row of findAll(homeMemorySettings)) {
      const { userId, agentId } = row;
      const key = homeMemoryIndexKey(userId, agentId);
      const last = Math.max(row.indexStatus?.lastUpdatedAt ?? 0, lastAttempts.get(key) ?? 0);
      if (row.mode === "off" || !row.retrieval.enabled || runner.isRunning(key)) continue;
      if (!row.indexDirty && nowMs - last < REFRESH_INTERVAL_MS) continue;
      if (readVisibleAgent(userId, agentId)) refreshHomeMemoryIndex(userId, agentId);
    }
  },
});

export function refreshHomeMemoryIndex(userId: string, agentId: string) {
  const settings = readHomeMemorySettings(userId, agentId);
  if (!settings.retrieval.enabled) throw new HttpError("Enable memory indexing first.", 400);
  const key = homeMemoryIndexKey(userId, agentId);
  runner.enqueue(key, async (signal) => {
    lastAttempts.set(key, Date.now());
    try {
      setStatus(userId, agentId, { state: "updating", error: null }, false);
      const finished = await updateIndex(userId, agentId, signal);
      setStatus(
        userId,
        agentId,
        {
          ...indexCounts(key, embeddingEndpoint()),
          state: "ready",
          lastUpdatedAt: Date.now(),
        },
        finished ? undefined : true,
      );
    } catch (error) {
      if (readVisibleAgent(userId, agentId))
        setStatus(
          userId,
          agentId,
          signal.aborted
            ? { state: "idle" }
            : { state: "error", error: errorMessage(error, String(error)).slice(0, 2000) },
        );
    }
  });
}

export const waitHomeMemoryIndexJob = (userId: string, agentId: string) =>
  runner.wait(homeMemoryIndexKey(userId, agentId));
export const tickHomeMemoryIndexes = () => runner.tick();
export const startHomeMemoryIndexes = () => runner.start();
export const stopHomeMemoryIndexes = () => runner.stop();
