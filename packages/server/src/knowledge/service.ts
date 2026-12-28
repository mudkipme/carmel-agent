import { randomUUID } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { and, eq } from "drizzle-orm";
import {
  knowledgeReadSchema,
  knowledgeSearchSchema,
  knowledgeSettingsSchema,
  knowledgeSourceInputSchema,
  knowledgeSourcePreviewRequestSchema,
  type KnowledgeDocument,
  type KnowledgeOverview,
  type KnowledgeReadInput,
  type KnowledgeSearchInput,
  type KnowledgeSearchReason,
  type KnowledgeSearchResult,
  type KnowledgeSettings,
  type KnowledgeSource,
  type KnowledgeSourcePreview,
  type KnowledgeSourcePreviewRequest,
  type KnowledgeStatus,
} from "@carmel-agent/shared";
import { db } from "../db/index.ts";
import { agents, knowledgeConfigs, knowledgeSources } from "../db/schema.ts";
import { HttpError, errorMessage } from "../errors.ts";
import { AgentExecutionEnv } from "../runtime/execution-env.ts";
import { isInsideRoot } from "../runtime/sandbox/mountpoints.ts";
import { readVisibleAgent, type AgentRecord } from "../services/agent-access.ts";
import {
  byId,
  deleteRows,
  findAll,
  findOne,
  insertRow,
  updateRows,
} from "../services/db-helpers.ts";
import { extractKnowledgeExcerpt } from "./excerpts.ts";
import {
  isDefaultExcludedSegment,
  matchedIgnorePattern,
  MAX_KNOWLEDGE_DOC_BYTES,
  normalizeIgnorePatterns,
  previewKnowledgeDirectory,
  walkKnowledgeDirectory,
} from "./ignore.ts";
import { embeddingEndpoint, embeddingModel, embedQuery } from "./embeddings.ts";
import { createIndexRunner, EMPTY_INDEX_STATUS } from "./index-runner.ts";
import {
  documentStamps,
  documentTitle,
  embedPending,
  fuseRankings,
  indexCounts,
  putDocument,
  removeDocument,
  removeIndex,
  removeOtherSources,
  searchKeywords,
  searchVectors,
  sha256,
  type IndexHit,
} from "./index-store.ts";

const REFRESH_INTERVAL_MS = 5 * 60_000;
const cfgWhere = (agentId: string) => eq(knowledgeConfigs.agentId, agentId);
const srcWhere = (agentId: string) => eq(knowledgeSources.agentId, agentId);
const defaultSettings = () => knowledgeSettingsSchema.parse({});
function config(agentId: string) {
  const row = findOne(knowledgeConfigs, cfgWhere(agentId));
  return row ? { ...row, settings: knowledgeSettingsSchema.parse(row.settings) } : undefined;
}
export const knowledgeEnabled = (agentId: string) => config(agentId)?.settings.enabled === true;

export function knowledgePromptContext(userId: string, agentId: string) {
  const agent = readVisibleAgent(userId, agentId);
  if (!agent?.permissions.read || !knowledgeEnabled(agentId)) return undefined;
  return {
    shared: agent.shared,
    permissions: agent.permissions,
    semantic: embeddingModel() !== null,
    sources: findAll(
      knowledgeSources,
      srcWhere(agentId),
      knowledgeSources.createdAt,
      knowledgeSources.id,
    ).slice(0, 21),
  };
}

function requireAgent(userId: string, agentId: string, owner = false) {
  const agent = readVisibleAgent(userId, agentId);
  if (!agent) throw new HttpError("Agent not found.", 404);
  if (owner && agent.ownerUserId !== userId)
    throw new HttpError("Knowledge settings are owner-only.", 403);
  if (!agent.permissions.read)
    throw new HttpError("Knowledge requires the agent's read permission.", 403);
  return agent;
}
const sources = (agentId: string) => findAll(knowledgeSources, srcWhere(agentId));

async function sourceRoot(agent: AgentRecord, path: string) {
  const env = new AgentExecutionEnv(agent);
  let result: string;
  try {
    result = env.resolveAuthorizedPath(path, "read");
  } catch {
    throw new HttpError("Source must be inside the agent workspace or a configured mount.", 403);
  }
  const roots = [env.hostCwd, ...env.environment.mounts.map((m) => resolve(m.source))];
  const canonical = await realpath(result).catch(() => {
    throw new HttpError("Source directory does not exist.");
  });
  const allowed = await Promise.all(roots.map((p) => realpath(p).catch(() => p)));
  if (!allowed.some((root) => isInsideRoot(root, canonical)))
    throw new HttpError("Source is outside the permitted document roots.", 403);
  if (!(await stat(canonical)).isDirectory())
    throw new HttpError("Choose a directory containing Markdown files.");
  return canonical;
}

function setStatus(agentId: string, patch: Partial<KnowledgeStatus>, dirty?: boolean) {
  const current = config(agentId);
  if (current)
    updateRows(
      knowledgeConfigs,
      { status: { ...current.status, ...patch }, ...(dirty === undefined ? {} : { dirty }) },
      cfgWhere(agentId),
    );
}
const dirty = (agentId: string) => setStatus(agentId, {}, true);

export async function deleteAgentKnowledge(agentId: string) {
  await runner.cancel(agentId);
  deleteRows(knowledgeConfigs, cfgWhere(agentId));
  deleteRows(knowledgeSources, srcWhere(agentId));
  removeIndex(agentId);
}

export async function knowledgeOverview(
  userId: string,
  agentId: string,
): Promise<KnowledgeOverview> {
  requireAgent(userId, agentId);
  const current = config(agentId);
  return {
    settings: current?.settings ?? defaultSettings(),
    embeddingModel: embeddingModel(),
    sources: sources(agentId),
    status: current?.settings.enabled
      ? current.status
      : { ...EMPTY_INDEX_STATUS, state: "disabled" },
  };
}

export function readKnowledgeSettings(userId: string, agentId: string): KnowledgeSettings {
  requireAgent(userId, agentId);
  return config(agentId)?.settings ?? defaultSettings();
}

export async function saveKnowledgeSettings(
  userId: string,
  agentId: string,
  input: KnowledgeSettings,
) {
  requireAgent(userId, agentId, true);
  const settings = knowledgeSettingsSchema.parse(input);
  await runner.cancel(agentId);
  db.insert(knowledgeConfigs)
    .values({ agentId, settings, status: EMPTY_INDEX_STATUS, dirty: true })
    .onConflictDoUpdate({
      target: knowledgeConfigs.agentId,
      set: { settings, status: EMPTY_INDEX_STATUS, dirty: true },
    })
    .run();
  return settings;
}

export async function addKnowledgeSource(
  userId: string,
  agentId: string,
  input: unknown,
): Promise<KnowledgeSource> {
  const agent = requireAgent(userId, agentId, true),
    data = knowledgeSourceInputSchema.parse(input);
  await sourceRoot(agent, data.path);
  await runner.cancel(agentId);
  if (sources(agentId).length >= 20)
    throw new HttpError("An agent can register up to 20 source directories.");
  const source = {
    ...data,
    ignorePatterns: normalizeIgnorePatterns(data.ignorePatterns),
    id: `s${randomUUID().replaceAll("-", "")}`,
    agentId,
    createdAt: Date.now(),
  };
  insertRow(knowledgeSources, source);
  dirty(agentId);
  return source;
}

export async function previewKnowledgeSource(
  userId: string,
  agentId: string,
  input: KnowledgeSourcePreviewRequest,
): Promise<KnowledgeSourcePreview> {
  const agent = requireAgent(userId, agentId, true),
    data = knowledgeSourcePreviewRequestSchema.parse(input);
  return previewKnowledgeDirectory(await sourceRoot(agent, data.path), data.ignorePatterns);
}

export async function deleteKnowledgeSource(userId: string, agentId: string, sourceId: string) {
  requireAgent(userId, agentId, true);
  await runner.cancel(agentId);
  deleteRows(
    knowledgeSources,
    and(eq(knowledgeSources.id, sourceId), eq(knowledgeSources.agentId, agentId)),
  );
  removeOtherSources(
    agentId,
    sources(agentId).map((s) => s.id),
  );
  setStatus(agentId, indexCounts(agentId, embeddingEndpoint()), true);
}

async function readSourceFile(root: string, path: string) {
  const actual = await realpath(resolve(root, path)).catch(() => {
    throw new HttpError("Document not found.", 404);
  });
  if (!isInsideRoot(root, actual)) throw new HttpError("Document is outside its source.", 403);
  const handle = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_KNOWLEDGE_DOC_BYTES)
      throw new HttpError("Document exceeds the 2 MiB read limit.");
    const buffer = Buffer.allocUnsafe(Math.min(info.size, MAX_KNOWLEDGE_DOC_BYTES) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_KNOWLEDGE_DOC_BYTES)
      throw new HttpError("Document exceeds the 2 MiB read limit.");
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function readCanonical(agent: AgentRecord, sourceId: string, path: string) {
  if (
    isAbsolute(path) ||
    path.includes("\\") ||
    path.split("/").some(isDefaultExcludedSegment) ||
    !path.endsWith(".md")
  )
    throw new HttpError("Invalid document reference.", 400);
  const source = sources(agent.id).find((s) => s.id === sourceId);
  if (!source) throw new HttpError("Source not found.", 404);
  if (matchedIgnorePattern(path, source.ignorePatterns ?? []))
    throw new HttpError("Document is excluded by source ignore patterns.", 404);
  const root = await sourceRoot(agent, source.path);
  const content = await readSourceFile(root, path);
  return { content, lines: content.split(/\r?\n/), revision: sha256(content) };
}

function docMeta(
  agentId: string,
  sourceId: string,
  path: string,
  doc: { lines: string[]; revision: string },
  fromLine: number,
) {
  const params = new URLSearchParams({ source: sourceId, path, line: String(fromLine) });
  return {
    sourceId,
    path,
    title: doc.lines.find((l) => l.startsWith("# "))?.slice(2) ?? path,
    revision: doc.revision,
    fromLine,
    totalLines: doc.lines.length,
    citation: `/agents/${encodeURIComponent(agentId)}/knowledge?${params}`,
  };
}

export async function readKnowledge(
  userId: string,
  agentId: string,
  input: KnowledgeReadInput,
): Promise<KnowledgeDocument> {
  const agent = requireAgent(userId, agentId),
    args = knowledgeReadSchema.parse(input);
  const doc = await readCanonical(agent, args.sourceId, args.path);
  requireAgent(userId, agentId);
  return {
    ...docMeta(agentId, args.sourceId, args.path, doc, args.fromLine),
    content: doc.lines
      .slice(args.fromLine - 1, args.fromLine - 1 + args.maxLines)
      .join("\n")
      .slice(0, 30_000),
  };
}

export async function searchKnowledge(
  userId: string,
  agentId: string,
  input: KnowledgeSearchInput,
  signal?: AbortSignal,
): Promise<KnowledgeSearchResult> {
  requireAgent(userId, agentId);
  if (!knowledgeEnabled(agentId)) throw new HttpError("Knowledge is disabled for this agent.", 409);
  const args = knowledgeSearchSchema.parse(input),
    ids = sources(agentId).map((s) => s.id);
  if (args.sourceId && !ids.includes(args.sourceId)) throw new HttpError("Source not found.", 404);
  const searched = args.sourceId ? [args.sourceId] : ids;
  let mode = args.mode;
  const warnings: string[] = [],
    reasons: KnowledgeSearchReason[] = [];
  const addWarning = (reason: KnowledgeSearchReason, msg: string) => {
    if (!reasons.includes(reason)) reasons.push(reason);
    if (!warnings.includes(msg)) warnings.push(msg);
  };
  const candidates = args.limit * 2;
  const keywordHits = () => searchKeywords(agentId, searched, args.query, candidates);
  let rawHits: IndexHit[] = [];
  if (mode !== "fast")
    try {
      const endpoint = embeddingEndpoint();
      if (!endpoint) throw new Error("No embedding endpoint is configured.");
      const { documents, needsEmbedding } = indexCounts(agentId, endpoint);
      if (documents && documents === needsEmbedding)
        throw new Error("Embeddings are still being built.");
      const vectorHits = await searchVectors(
        agentId,
        searched,
        endpoint,
        await embedQuery(endpoint, args.query, signal),
        candidates,
        signal,
      );
      rawHits =
        mode === "semantic"
          ? vectorHits
          : fuseRankings([keywordHits(), vectorHits], (hit) => `${hit.sourceId}/${hit.path}`).map(
              ({ item, score }) => ({ ...item, score }),
            );
      if (needsEmbedding)
        addWarning(
          "embeddings_pending",
          `${needsEmbedding} documents are awaiting embeddings and may be missing.`,
        );
    } catch (error) {
      if (signal?.aborted) throw error;
      mode = "fast";
      addWarning(
        "semantic_fallback",
        `Semantic retrieval unavailable; showing keyword results. ${errorMessage(error, "")}`.trim(),
      );
    }
  if (mode === "fast") rawHits = keywordHits();
  const currentAgent = requireAgent(userId, agentId),
    sourceById = new Map(sources(agentId).map((s) => [s.id, s]));
  const hits: KnowledgeSearchResult["hits"] = [],
    seen = new Set<string>();
  for (const hit of rawHits) {
    if (!ids.includes(hit.sourceId) || (args.sourceId && hit.sourceId !== args.sourceId)) continue;
    const source = sourceById.get(hit.sourceId);
    if (source && matchedIgnorePattern(hit.path, source.ignorePatterns ?? [])) {
      if (!reasons.includes("ignored_or_excluded")) reasons.push("ignored_or_excluded");
      continue;
    }
    const key = `${hit.sourceId}/${hit.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const doc = await readCanonical(currentAgent, hit.sourceId, hit.path);
      if (hit.hash !== doc.revision) {
        dirty(agentId);
        addWarning(
          "source_stale",
          "Some indexed documents changed. Refresh the index for current matches.",
        );
        continue;
      }
      const extracted = extractKnowledgeExcerpt(doc.content, args.query, hit.match);
      hits.push({
        ...docMeta(agentId, hit.sourceId, hit.path, doc, extracted.fromLine),
        toLine: extracted.toLine,
        ...(extracted.headingPath.length ? { headingPath: extracted.headingPath } : {}),
        excerpt: extracted.excerpt,
        score: hit.score,
        sourceName: source?.name ?? "Source",
      });
      if (hits.length >= args.limit) break;
    } catch {
      dirty(agentId);
    }
  }
  if (!config(agentId)?.status.lastUpdatedAt)
    addWarning("index_uninitialized", "The index has not been refreshed yet.");
  const warning = warnings.length ? warnings.join(" ") : undefined;
  return {
    hits,
    mode,
    ...(warning ? { warning, warnings } : {}),
    ...(reasons.length ? { reasons } : {}),
  };
}

async function updateIndex(agent: AgentRecord, signal: AbortSignal) {
  const registered = sources(agent.id);
  removeOtherSources(
    agent.id,
    registered.map((s) => s.id),
  );
  const errors: string[] = [];
  for (const source of registered) {
    let root: string;
    try {
      root = await sourceRoot(agent, source.path);
    } catch (error) {
      errors.push(`${source.name}: ${errorMessage(error)}`);
      continue;
    }
    const missing = documentStamps(agent.id, source.id);
    for await (const entry of walkKnowledgeDirectory(root, source.ignorePatterns)) {
      signal.throwIfAborted();
      if (!entry.included || entry.path.includes("\\")) continue;
      const { path, stamp } = entry;
      if (missing.get(path)?.stamp !== stamp) {
        const content = await readSourceFile(root, path).catch(() => undefined);
        signal.throwIfAborted();
        if (content === undefined) continue;
        const title = documentTitle(content, path);
        putDocument(agent.id, { sourceId: source.id, path, title, content, stamp });
      }
      missing.delete(path);
    }
    for (const path of missing.keys()) removeDocument(agent.id, source.id, path);
  }
  return errors;
}

async function embedIndex(agent: AgentRecord, signal: AbortSignal) {
  const endpoint = embeddingEndpoint();
  if (!endpoint || !indexCounts(agent.id, endpoint).needsEmbedding) return true;
  setStatus(agent.id, { state: "embedding" });
  let reportedAt = Date.now();
  return embedPending(
    agent.id,
    endpoint,
    async ({ sourceId, path, hash }) => {
      const doc = await readCanonical(agent, sourceId, path).catch(() => undefined);
      return doc?.revision === hash
        ? { title: documentTitle(doc.content, path), content: doc.content }
        : undefined;
    },
    {
      signal,
      // Look for changed files again before continuing with a large source.
      deadline: Date.now() + REFRESH_INTERVAL_MS,
      onProgress() {
        if (Date.now() - reportedAt < 1000) return;
        reportedAt = Date.now();
        setStatus(agent.id, indexCounts(agent.id, endpoint));
      },
    },
  );
}

const lastAttempts = new Map<string, number>();
const runner = createIndexRunner({
  alreadyRunningMessage: "Knowledge maintenance is already running.",
  topics: ["knowledge"],
  sweepMs: 30_000,
  label: "Knowledge maintenance",
  onStart() {
    for (const row of findAll(knowledgeConfigs))
      if (row.settings.enabled) setStatus(row.agentId, { state: "idle" }, true);
  },
  tick() {
    const nowMs = Date.now();
    for (const { agentId, settings, status, dirty } of findAll(knowledgeConfigs)) {
      const last = Math.max(status.lastUpdatedAt ?? 0, lastAttempts.get(agentId) ?? 0);
      if (!settings.enabled || runner.isRunning(agentId)) continue;
      if (!dirty && nowMs - last < REFRESH_INTERVAL_MS) continue;
      const agent = byId(agents, agentId);
      if (agent?.permissions.read) refreshKnowledge(agent.ownerUserId, agentId);
    }
  },
});

export function refreshKnowledge(userId: string, agentId: string) {
  requireAgent(userId, agentId, true);
  if (!knowledgeEnabled(agentId)) throw new HttpError("Enable knowledge first.", 409);
  runner.enqueue(agentId, async (signal) => {
    lastAttempts.set(agentId, Date.now());
    try {
      const agent = requireAgent(userId, agentId, true);
      // Cleared first, so a change made while this runs starts another update.
      setStatus(agentId, { state: "updating", error: null }, false);
      const errors = await updateIndex(agent, signal);
      setStatus(agentId, {
        ...indexCounts(agentId, embeddingEndpoint()),
        lastUpdatedAt: Date.now(),
      });
      const finished = await embedIndex(agent, signal);
      if (errors.length) throw new Error(errors.join(" "));
      setStatus(
        agentId,
        { ...indexCounts(agentId, embeddingEndpoint()), state: "ready" },
        finished ? undefined : true,
      );
    } catch (error) {
      setStatus(
        agentId,
        signal.aborted
          ? { state: "idle" }
          : {
              ...indexCounts(agentId, embeddingEndpoint()),
              state: "error",
              error: errorMessage(error, String(error)).slice(0, 2000),
            },
      );
    }
  });
}

export const startKnowledgeScheduler = () => runner.start();
export const tickKnowledge = () => runner.tick();
export const stopKnowledgeScheduler = () => runner.stop();
export const waitKnowledgeJob = (agentId: string) => runner.wait(agentId);
