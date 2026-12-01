import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, realpath, rm, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { and, eq } from "drizzle-orm";
import {
  knowledgeSettingsSchema,
  knowledgeSearchSchema,
  knowledgeReadSchema,
  knowledgeSourceInputSchema,
  knowledgeSourcePreviewRequestSchema,
  type KnowledgeStatus,
  type KnowledgeSettings,
  type KnowledgeOverview,
  type KnowledgeSource,
  type KnowledgeSourcePreview,
  type KnowledgeSourcePreviewRequest,
  type KnowledgeSearchInput,
  type KnowledgeSearchReason,
  type KnowledgeReadInput,
  type KnowledgeDocument,
  type KnowledgeSearchResult,
} from "@carmel-agent/shared";
import { db } from "../db/index.ts";
import { agents, knowledgeConfigs, knowledgeSources } from "../db/schema.ts";
import { dataDir } from "../paths.ts";
import { readVisibleAgent, type AgentRecord } from "../services/agent-access.ts";
import { AgentExecutionEnv } from "../runtime/execution-env.ts";
import {
  callKnowledgeWorker,
  knowledgeWorkerSearchSchema as workerSearchSchema,
  knowledgeWorkerStatusSchema as workerStatusSchema,
  stopKnowledgeWorker,
  type KnowledgeWorkerPlan,
} from "./worker-client.ts";
import { knowledgeLock } from "./queue.ts";

import { knowledgeEmbeddingModel, knowledgeModelPlan } from "./models.ts";
import { errorMessage } from "../errors.ts";
import { extractKnowledgeExcerpt } from "./excerpts.ts";
import {
  isDefaultExcludedSegment,
  matchedIgnorePattern,
  MAX_KNOWLEDGE_DOC_BYTES,
  normalizeIgnorePatterns,
  previewKnowledgeDirectory,
} from "./ignore.ts";

const initialStatus: KnowledgeStatus = {
  state: "idle",
  lastUpdatedAt: null,
  documents: 0,
  needsEmbedding: 0,
  error: null,
  backend: null,
  devices: [],
};
export class KnowledgeError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 503 = 400,
  ) {
    super(message);
  }
}
function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
export function knowledgeDir(agentId: string) {
  return resolve(dataDir, "knowledge", hash(agentId));
}
function config(agentId: string) {
  const row = db.select().from(knowledgeConfigs).where(eq(knowledgeConfigs.agentId, agentId)).get();
  return row ? { ...row, settings: knowledgeSettingsSchema.parse(row.settings) } : undefined;
}
export function knowledgeEnabled(agentId: string) {
  return config(agentId)?.settings.enabled === true;
}
/** Metadata only: building a prompt must not read notes or start a qmd worker. */
export function knowledgePromptContext(userId: string, agentId: string) {
  const agent = readVisibleAgent(userId, agentId);
  if (!agent?.permissions.read || !knowledgeEnabled(agentId)) return undefined;
  return {
    shared: agent.shared,
    permissions: agent.permissions,
    sources: db
      .select({
        id: knowledgeSources.id,
        name: knowledgeSources.name,
        description: knowledgeSources.description,
      })
      .from(knowledgeSources)
      .where(eq(knowledgeSources.agentId, agentId))
      .orderBy(knowledgeSources.createdAt, knowledgeSources.id)
      .limit(21)
      .all(),
  };
}
function requireAgent(userId: string, agentId: string, owner = false) {
  const agent = readVisibleAgent(userId, agentId);
  if (!agent) throw new KnowledgeError("Agent not found.", 404);
  if (owner && agent.ownerUserId !== userId)
    throw new KnowledgeError("Knowledge settings are owner-only.", 403);
  if (!agent.permissions.read)
    throw new KnowledgeError("Knowledge requires the agent's read permission.", 403);
  return agent;
}
function sources(agentId: string) {
  return db.select().from(knowledgeSources).where(eq(knowledgeSources.agentId, agentId)).all();
}
function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith("../");
}
async function sourceRoot(agent: AgentRecord, path: string) {
  const env = new AgentExecutionEnv(agent);
  let result: string;
  try {
    result = env.resolveAuthorizedPath(path, "read");
  } catch {
    throw new KnowledgeError(
      "Source must be inside the agent workspace or a configured mount.",
      403,
    );
  }
  // Knowledge never implicitly indexes tool homes, scratch, or the application database.
  const roots = [env.hostCwd, ...env.environment.mounts.map((m) => resolve(m.source))];
  const canonical = await realpath(result).catch(() => {
    throw new KnowledgeError("Source directory does not exist.");
  });
  const allowed = await Promise.all(roots.map((p) => realpath(p).catch(() => p)));
  if (!allowed.some((root) => inside(root, canonical)))
    throw new KnowledgeError("Source is outside the permitted document roots.", 403);
  if (!(await stat(canonical)).isDirectory())
    throw new KnowledgeError("Choose a directory containing Markdown files.");
  if (canonical.includes(":")) throw new KnowledgeError("Source paths cannot contain colons.");
  return canonical;
}
async function plan(agent: AgentRecord, network = false): Promise<KnowledgeWorkerPlan> {
  const settings = config(agent.id)?.settings ?? knowledgeSettingsSchema.parse({});
  if (!settings.enabled) throw new KnowledgeError("Knowledge is disabled for this agent.", 409);
  const stateDir = knowledgeDir(agent.id);
  await Promise.all(
    ["notes", "home", "cache", "config"].map((p) =>
      mkdir(resolve(stateDir, p), { recursive: true }),
    ),
  );
  const registered = await Promise.all(
    sources(agent.id).map(async (s) => ({
      id: s.id,
      hostPath: await sourceRoot(agent, s.path),
      description: s.description,
      ignorePatterns: normalizeIgnorePatterns(s.ignorePatterns),
    })),
  );
  const result: KnowledgeWorkerPlan = {
    agentId: agent.id,
    stateDir,
    ...(await knowledgeModelPlan()),
    settings,
    network: network && agent.permissions.network,
    sources: registered,
  };
  return result;
}
function setStatus(agentId: string, patch: Partial<KnowledgeStatus>, dirty?: boolean) {
  const current = config(agentId);
  if (!current) return;
  db.update(knowledgeConfigs)
    .set({
      status: { ...current.status, ...patch },
      ...(dirty === undefined ? {} : { dirty }),
    })
    .where(eq(knowledgeConfigs.agentId, agentId))
    .run();
}
function dirty(agentId: string) {
  setStatus(agentId, {}, true);
}

// Purge every derived generation so forgotten content is not retained in old indexes.
async function purgeIndexes(agentId: string) {
  await stopKnowledgeWorker(agentId);
  await rm(resolve(knowledgeDir(agentId), "index"), {
    recursive: true,
    force: true,
  });
  setStatus(agentId, initialStatus, true);
}
export async function deleteAgentKnowledge(agentId: string) {
  return knowledgeLock(agentId, async () => {
    await stopKnowledgeWorker(agentId);
    await rm(knowledgeDir(agentId), { recursive: true, force: true });
    db.delete(knowledgeConfigs).where(eq(knowledgeConfigs.agentId, agentId)).run();
    db.delete(knowledgeSources).where(eq(knowledgeSources.agentId, agentId)).run();
  });
}

export async function knowledgeOverview(
  userId: string,
  agentId: string,
): Promise<KnowledgeOverview> {
  requireAgent(userId, agentId);
  const current = config(agentId);
  return {
    settings: current?.settings ?? knowledgeSettingsSchema.parse({}),
    embeddingModel: knowledgeEmbeddingModel(),
    sources: sources(agentId),
    status: current?.settings.enabled ? current.status : { ...initialStatus, state: "disabled" },
  };
}
/** Read navigation settings without loading memory files or starting a worker. */
export function readKnowledgeSettings(userId: string, agentId: string): KnowledgeSettings {
  requireAgent(userId, agentId);
  return config(agentId)?.settings ?? knowledgeSettingsSchema.parse({});
}
export async function saveKnowledgeSettings(
  userId: string,
  agentId: string,
  input: KnowledgeSettings,
) {
  return knowledgeLock(agentId, async () => {
    requireAgent(userId, agentId, true);
    const settings = knowledgeSettingsSchema.parse(input);
    await stopKnowledgeWorker(agentId);
    db.insert(knowledgeConfigs)
      .values({ agentId, settings, status: initialStatus, dirty: true })
      .onConflictDoUpdate({
        target: knowledgeConfigs.agentId,
        set: { settings, status: initialStatus, dirty: true },
      })
      .run();
    return settings;
  });
}
export async function addKnowledgeSource(
  userId: string,
  agentId: string,
  input: unknown,
): Promise<KnowledgeSource> {
  return knowledgeLock(agentId, async () => {
    const agent = requireAgent(userId, agentId, true);
    const data = knowledgeSourceInputSchema.parse(input);
    await sourceRoot(agent, data.path);
    if (sources(agentId).length >= 20)
      throw new KnowledgeError("An agent can register up to 20 source directories.");
    const source = {
      ...data,
      ignorePatterns: normalizeIgnorePatterns(data.ignorePatterns),
      id: `s${randomUUID().replaceAll("-", "")}`,
      agentId,
      createdAt: Date.now(),
    };
    db.insert(knowledgeSources).values(source).run();
    dirty(agentId);
    await stopKnowledgeWorker(agentId);
    return source;
  });
}
export async function previewKnowledgeSource(
  userId: string,
  agentId: string,
  input: KnowledgeSourcePreviewRequest,
): Promise<KnowledgeSourcePreview> {
  const agent = requireAgent(userId, agentId, true);
  const data = knowledgeSourcePreviewRequestSchema.parse(input);
  const root = await sourceRoot(agent, data.path);
  return previewKnowledgeDirectory(root, data.ignorePatterns);
}
export async function deleteKnowledgeSource(userId: string, agentId: string, sourceId: string) {
  return knowledgeLock(agentId, async () => {
    requireAgent(userId, agentId, true);
    db.delete(knowledgeSources)
      .where(and(eq(knowledgeSources.id, sourceId), eq(knowledgeSources.agentId, agentId)))
      .run();
    await purgeIndexes(agentId);
  });
}

async function readCanonical(agent: AgentRecord, sourceId: string, path: string) {
  if (
    isAbsolute(path) ||
    path.includes("\\") ||
    path.split("/").some(isDefaultExcludedSegment) ||
    !path.endsWith(".md")
  )
    throw new KnowledgeError("Invalid document reference.", 400);
  const source = sources(agent.id).find((s) => s.id === sourceId);
  if (!source) throw new KnowledgeError("Source not found.", 404);
  if (matchedIgnorePattern(path, source.ignorePatterns ?? []))
    throw new KnowledgeError("Document is excluded by source ignore patterns.", 404);
  const root = await sourceRoot(agent, source.path);
  const pathName = resolve(root, path);
  const actual = await realpath(pathName).catch(() => {
    throw new KnowledgeError("Document not found.", 404);
  });
  if (!inside(await realpath(root), actual))
    throw new KnowledgeError("Document is outside its source.", 403);
  const handle = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_KNOWLEDGE_DOC_BYTES)
      throw new KnowledgeError("Document exceeds the 2 MiB read limit.");
    const limit = Math.min(info.size, MAX_KNOWLEDGE_DOC_BYTES);
    const buffer = Buffer.allocUnsafe(limit + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_KNOWLEDGE_DOC_BYTES)
      throw new KnowledgeError("Document exceeds the 2 MiB read limit.");
    const content = buffer.subarray(0, offset).toString("utf8");
    return { content, revision: hash(content) };
  } finally {
    await handle.close();
  }
}
function document(
  agentId: string,
  sourceId: string,
  path: string,
  text: { content: string; revision: string },
  fromLine: number,
  maxLines: number,
): KnowledgeDocument {
  const lines = text.content.split(/\r?\n/);
  const params = new URLSearchParams({
    source: sourceId,
    path,
    line: String(fromLine),
  });
  return {
    sourceId,
    path,
    title: lines.find((l) => l.startsWith("# "))?.slice(2) ?? path,
    content: lines
      .slice(fromLine - 1, fromLine - 1 + maxLines)
      .join("\n")
      .slice(0, 30_000),
    revision: text.revision,
    fromLine,
    totalLines: lines.length,
    citation: `/agents/${encodeURIComponent(agentId)}/knowledge?${params}`,
  };
}
export async function readKnowledge(
  userId: string,
  agentId: string,
  input: KnowledgeReadInput,
): Promise<KnowledgeDocument> {
  const agent = requireAgent(userId, agentId);
  const args = knowledgeReadSchema.parse(input);
  const result = await readCanonical(agent, args.sourceId, args.path);
  requireAgent(userId, agentId);
  return document(agentId, args.sourceId, args.path, result, args.fromLine, args.maxLines);
}

export async function searchKnowledge(
  userId: string,
  agentId: string,
  input: KnowledgeSearchInput,
  signal?: AbortSignal,
): Promise<KnowledgeSearchResult> {
  return knowledgeLock(agentId, async () => {
    const agent = requireAgent(userId, agentId);
    const args = knowledgeSearchSchema.parse(input);
    const workerPlan = await plan(agent);
    const ids = workerPlan.sources.map((s) => s.id);
    if (args.sourceId && !ids.includes(args.sourceId))
      throw new KnowledgeError("Source not found.", 404);
    const request = {
      op: "search",
      query: args.query,
      mode: args.mode,
      collections: args.sourceId ? [args.sourceId] : ids,
      limit: args.limit * 2,
    };
    let mode = args.mode;
    const warnings: string[] = [];
    const reasons: KnowledgeSearchReason[] = [];
    const addWarning = (reason: KnowledgeSearchReason, message: string) => {
      if (!reasons.includes(reason)) reasons.push(reason);
      if (!warnings.includes(message)) warnings.push(message);
    };
    let response;
    try {
      response = workerSearchSchema.parse(
        await (mode === "fast"
          ? callKnowledgeWorker(workerPlan, request, signal)
          : knowledgeLock("$gpu", () => callKnowledgeWorker(workerPlan, request, signal))),
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      if (mode === "fast")
        throw new KnowledgeError(errorMessage(error, "Knowledge runner unavailable."), 503);
      mode = "fast";
      addWarning(
        "semantic_fallback",
        `Semantic retrieval unavailable; showing keyword results. ${errorMessage(error, "")}`.trim(),
      );
      try {
        response = workerSearchSchema.parse(
          await callKnowledgeWorker(workerPlan, { ...request, mode }, signal),
        );
      } catch {
        throw new KnowledgeError(
          "Knowledge runner unavailable. No search results could be retrieved.",
          503,
        );
      }
    }
    setStatus(agentId, {
      documents: response.documents,
      needsEmbedding: response.needsEmbedding,
      backend: response.backend,
      devices: response.devices,
    });
    const currentAgent = requireAgent(userId, agentId);
    const agentSources = sources(agentId);
    const sourceById = new Map(agentSources.map((s) => [s.id, s]));
    const hits: KnowledgeSearchResult["hits"] = [];
    const seen = new Set<string>();
    for (const hit of response.hits) {
      if (!ids.includes(hit.sourceId) || (args.sourceId && hit.sourceId !== args.sourceId))
        continue;
      const source = sourceById.get(hit.sourceId);
      if (source && matchedIgnorePattern(hit.path, source.ignorePatterns ?? [])) {
        if (!reasons.includes("ignored_or_excluded")) reasons.push("ignored_or_excluded");
        continue;
      }
      const key = `${hit.sourceId}/${hit.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const text = await readCanonical(currentAgent, hit.sourceId, hit.path);
        if (hit.hash !== text.revision) {
          dirty(agentId);
          addWarning(
            "source_stale",
            "Some indexed documents changed. Refresh the index for current matches.",
          );
          continue;
        }
        const extracted = extractKnowledgeExcerpt(text.content, args.query, hit.match);
        const doc = document(agentId, hit.sourceId, hit.path, text, extracted.fromLine, 1);
        const { content: _unused, ...rest } = doc;
        hits.push({
          ...rest,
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
  });
}

export async function refreshKnowledge(
  userId: string,
  agentId: string,
  embed: boolean,
  allowDownloads = false,
  deep = false,
) {
  requireAgent(userId, agentId, true);
  if (jobs.has(agentId)) throw new KnowledgeError("Knowledge maintenance is already running.", 409);
  if (!knowledgeEnabled(agentId)) throw new KnowledgeError("Enable knowledge first.", 409);
  const job = knowledgeLock(agentId, async () => {
    const agent = requireAgent(userId, agentId, true);
    try {
      setStatus(agentId, { state: "updating", error: null });
      const workerPlan = await plan(agent, allowDownloads);
      const updated = workerStatusSchema.parse(
        await callKnowledgeWorker(workerPlan, { op: "update" }, maintenance.signal),
      );
      setStatus(
        agentId,
        { ...updated, lastUpdatedAt: Date.now(), state: "ready", error: null },
        false,
      );
      if (deep) {
        setStatus(agentId, { state: "embedding" });
        await callKnowledgeWorker(workerPlan, { op: "prepare" }, maintenance.signal);
        setStatus(agentId, { state: "ready" });
      }
      if (embed) {
        setStatus(agentId, { state: "embedding" });
        const embedded = workerStatusSchema.parse(
          await knowledgeLock("$gpu", () =>
            callKnowledgeWorker(workerPlan, { op: "embed" }, maintenance.signal),
          ),
        );
        setStatus(agentId, { ...embedded, state: "ready" });
      }
    } catch (error) {
      setStatus(agentId, {
        state: "error",
        error: errorMessage(error, String(error)).slice(0, 2000),
      });
    }
  });
  jobs.set(agentId, job);
  void job.finally(() => jobs.delete(agentId)).catch(() => {});
}
const jobs = new Map<string, Promise<void>>();
let maintenance = new AbortController();
let timer: ReturnType<typeof setInterval> | undefined;
export function startKnowledgeScheduler() {
  if (timer) return;
  maintenance = new AbortController();
  for (const row of db.select().from(knowledgeConfigs).all())
    if (row.settings.enabled) setStatus(row.agentId, { state: "idle" }, true);
  timer = setInterval(
    () =>
      void tickKnowledge().catch((error) => console.error("Knowledge maintenance failed", error)),
    30_000,
  );
  timer.unref();
}
export async function tickKnowledge() {
  // One background index scan at a time. Failed jobs retry after a bounded delay.
  if (jobs.size || maintenance.signal.aborted) return;
  for (const row of db.select().from(knowledgeConfigs).all()) {
    if (!row.settings.enabled) continue;
    if (!row.dirty && Date.now() - (row.status.lastUpdatedAt ?? 0) < 5 * 60_000) continue;
    const agent = db.select().from(agents).where(eq(agents.id, row.agentId)).get();
    if (!agent?.permissions.read) continue;
    if (row.status.state === "error" && Date.now() - (lastRetry.get(agent.id) ?? 0) < 5 * 60_000)
      continue;
    lastRetry.set(agent.id, Date.now());
    await refreshKnowledge(agent.ownerUserId, agent.id, false).catch(() => {});
    break;
  }
}
const lastRetry = new Map<string, number>();
export async function stopKnowledgeScheduler() {
  if (timer) clearInterval(timer);
  timer = undefined;
  maintenance.abort();
  await Promise.allSettled(jobs.values());
}
export async function waitKnowledgeJob(agentId: string) {
  await jobs.get(agentId);
}
