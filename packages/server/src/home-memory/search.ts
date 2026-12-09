import { createHash } from "node:crypto";
import { readdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { and, eq } from "drizzle-orm";
import {
  homeMemorySearchSchema,
  type HomeMemory,
  type HomeMemorySearchHit,
  type HomeMemorySearchInput,
  type HomeMemorySearchResult,
  type KnowledgeStatus,
} from "@carmel-agent/shared";
import { db } from "../db/index.ts";
import { homeMemorySettings } from "../db/schema.ts";
import { HttpError, errorMessage } from "../errors.ts";
import {
  createIndexRunner,
  EMPTY_INDEX_STATUS,
  executeWorkerSearch,
  knowledgeLock,
  knowledgeModelPlan,
  prepareWorkerStateDirs,
  purgeWorkerIndex,
  runWorkerMaintenance,
} from "../knowledge/index-runner.ts";
import { callKnowledgeWorker, type KnowledgeWorkerPlan } from "../knowledge/worker-client.ts";
import { dataDir } from "../paths.ts";
import { readVisibleAgent } from "../services/agent-access.ts";
import {
  activeHomeMemories,
  readHomeMemorySettings,
  searchHomeMemories,
  serializeHomeMemory,
} from "./service.ts";

export { EMPTY_INDEX_STATUS as emptyMemoryIndexStatus };

const owner = (userId: string, agentId: string) =>
  and(eq(homeMemorySettings.userId, userId), eq(homeMemorySettings.agentId, agentId));
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const fingerprint = (notes: readonly HomeMemory[]) =>
  hash(JSON.stringify(notes.map((n) => [n.id, n.revision]).sort()));

export const homeMemoryIndexKey = (userId: string, agentId: string) =>
  `home-memory:${hash(JSON.stringify([userId, agentId]))}`;
export const homeMemoryIndexDir = (userId: string, agentId: string) =>
  resolve(dataDir, "home-memory", homeMemoryIndexKey(userId, agentId).slice(12));

export async function purgeHomeMemoryIndex(userId: string, agentId: string) {
  const key = homeMemoryIndexKey(userId, agentId);
  await knowledgeLock(key, () =>
    purgeWorkerIndex(key, homeMemoryIndexDir(userId, agentId), () => {
      db.update(homeMemorySettings)
        .set({ indexStatus: null, indexDirty: true })
        .where(owner(userId, agentId))
        .run();
    }),
  );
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
  db.update(homeMemorySettings)
    .set({
      indexStatus: { ...(current.indexStatus ?? EMPTY_INDEX_STATUS), ...patch },
      ...(dirty === undefined ? {} : { indexDirty: dirty }),
    })
    .where(owner(userId, agentId))
    .run();
}

export async function homeMemoryWorkerPlan(
  userId: string,
  agentId: string,
  allowDownloads = false,
): Promise<KnowledgeWorkerPlan> {
  const settings = readHomeMemorySettings(userId, agentId);
  const agent = readVisibleAgent(userId, agentId)!;
  const stateDir = homeMemoryIndexDir(userId, agentId);
  await prepareWorkerStateDirs(stateDir, 0o700);
  return {
    agentId,
    scopeKey: homeMemoryIndexKey(userId, agentId),
    stateDir,
    settings: settings.retrieval,
    ...(await knowledgeModelPlan()),
    network: allowDownloads && agent.permissions.network,
    sources: [
      {
        id: "memories",
        hostPath: resolve(stateDir, "notes"),
        description: "Private Home notes for this user and agent only.",
      },
    ],
  };
}

export async function searchHomeMemory(
  userId: string,
  agentId: string,
  input: HomeMemorySearchInput,
  signal?: AbortSignal,
  worker = callKnowledgeWorker,
): Promise<HomeMemorySearchResult> {
  const args = homeMemorySearchSchema.parse(input);
  const settings = readHomeMemorySettings(userId, agentId);
  if (settings.mode === "off") return { memories: [], mode: "fast" };
  const keyword = () =>
    args.query
      ? searchHomeMemories(userId, agentId, args.query)
      : activeHomeMemories(userId, agentId).map(serializeHomeMemory);
  if (!args.query || args.mode === "fast") return { memories: keyword(), mode: "fast" };
  if (!settings.retrieval.enabled || !settings.indexStatus?.lastUpdatedAt)
    return {
      memories: keyword(),
      mode: "fast",
      warning: "Embeddings are not ready; using keyword search.",
    };
  try {
    return await knowledgeLock(
      homeMemoryIndexKey(userId, agentId),
      async () => {
        signal?.throwIfAborted();
        const response = await executeWorkerSearch(
          await homeMemoryWorkerPlan(userId, agentId),
          { query: args.query, mode: args.mode, collections: ["memories"], limit: 20 },
          signal,
          worker,
        );
        const current = readHomeMemorySettings(userId, agentId);
        if (current.mode === "off" || !current.retrieval.enabled)
          return { memories: [], mode: "fast" as const };
        const notesByPath = new Map(
          activeHomeMemories(userId, agentId).map((n) => [`${n.id}.md`, n]),
        );
        const memories: HomeMemorySearchHit[] = [];
        const seen = new Set<string>();
        let stale = false;
        for (const hit of response.hits) {
          const note = hit.sourceId === "memories" ? notesByPath.get(hit.path) : undefined;
          if (!note || hit.hash !== hash(homeMemoryDocument(note))) {
            stale = true;
            continue;
          }
          if (seen.has(note.id)) continue;
          seen.add(note.id);
          const headerLen = homeMemoryDocumentHeader(note).length;
          const start = Math.max(0, (hit.match?.start ?? 0) - headerLen);
          const end = Math.min(note.content.length, (hit.match?.end ?? 0) - headerLen);
          memories.push({
            ...serializeHomeMemory(note),
            ...(hit.match && end > start ? { match: { start, end } } : {}),
          });
        }
        for (const note of keyword())
          if (!seen.has(note.id)) {
            seen.add(note.id);
            memories.push(note);
          }
        if (stale)
          db.update(homeMemorySettings)
            .set({ indexDirty: true })
            .where(owner(userId, agentId))
            .run();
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
      },
      signal,
    );
  } catch (error) {
    signal?.throwIfAborted();
    if (readHomeMemorySettings(userId, agentId).mode === "off")
      return { memories: [], mode: "fast" };
    const fallbackWarning =
      `Semantic retrieval unavailable; using keyword search. ${errorMessage(error, "")}`.trim();
    return {
      memories: keyword(),
      mode: "fast",
      warning: fallbackWarning,
      warnings: [fallbackWarning],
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

const runner = createIndexRunner({
  alreadyRunningMessage: "Memory indexing is already running.",
  topics: ["homes"],
  sweepMs: 5 * 60_000,
  debounceMs: 250,
  label: "Memory indexing",
  async tick({ aborted, busy, retries }) {
    if (busy || aborted) return undefined;
    const nowMs = Date.now();
    let nextDueAt: number | undefined;
    for (const row of db.select().from(homeMemorySettings).all()) {
      if (
        row.mode === "off" ||
        !row.retrieval.enabled ||
        !readVisibleAgent(row.userId, row.agentId)
      )
        continue;
      if (!row.indexDirty && nowMs < (row.indexStatus?.lastUpdatedAt ?? 0) + 5 * 60_000) continue;
      const key = homeMemoryIndexKey(row.userId, row.agentId);
      const retryAt = (retries.get(key) ?? 0) + 5 * 60_000;
      if (nowMs < retryAt) {
        if (nextDueAt === undefined || retryAt < nextDueAt) nextDueAt = retryAt;
        continue;
      }
      retries.set(key, nowMs);
      await refreshHomeMemoryIndex(row.userId, row.agentId, {
        embed: Boolean(row.indexStatus?.backend),
      });
      return nextDueAt;
    }
    return nextDueAt;
  },
});

export async function refreshHomeMemoryIndex(
  userId: string,
  agentId: string,
  options: { embed?: boolean; allowDownloads?: boolean; deep?: boolean } = {},
  worker = callKnowledgeWorker,
) {
  const settings = readHomeMemorySettings(userId, agentId);
  if (!settings.retrieval.enabled) throw new HttpError("Enable memory indexing first.", 400);
  runner.enqueue(homeMemoryIndexKey(userId, agentId), async (signal) => {
    try {
      setStatus(userId, agentId, { state: "updating", error: null });
      const plan = await homeMemoryWorkerPlan(userId, agentId, options.allowDownloads);
      const notes = activeHomeMemories(userId, agentId);
      const before = fingerprint(notes);
      const notesDir = resolve(plan.stateDir, "notes");
      const names = new Set(notes.map((n) => `${n.id}.md`));
      for (const name of await readdir(notesDir))
        if (!names.has(name)) await rm(resolve(notesDir, name), { force: true });
      for (const note of notes)
        await writeFile(resolve(notesDir, `${note.id}.md`), homeMemoryDocument(note), {
          mode: 0o600,
        });
      const status = await runWorkerMaintenance(
        plan,
        { embed: options.embed, deep: options.deep, gpuPrepare: true },
        { onStage: (state) => setStatus(userId, agentId, { state }) },
        signal,
        worker,
      );
      setStatus(
        userId,
        agentId,
        {
          ...status,
          backend: status.backend ?? settings.indexStatus?.backend ?? null,
          devices: status.backend ? status.devices : (settings.indexStatus?.devices ?? []),
          state: "ready",
          lastUpdatedAt: Date.now(),
          error: null,
        },
        before !== fingerprint(activeHomeMemories(userId, agentId)),
      );
    } catch (error) {
      if (readVisibleAgent(userId, agentId))
        setStatus(userId, agentId, { state: "error", error: errorMessage(error, String(error)) });
    }
  });
}

export const waitHomeMemoryIndexJob = (userId: string, agentId: string) =>
  runner.wait(homeMemoryIndexKey(userId, agentId));
export const tickHomeMemoryIndexes = () => runner.tick();
export const startHomeMemoryIndexes = () => runner.start();
export const stopHomeMemoryIndexes = () => runner.stop();
