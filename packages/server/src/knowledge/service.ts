import { createHash, randomUUID } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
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
import { dataDir } from "../paths.ts";
import { AgentExecutionEnv } from "../runtime/execution-env.ts";
import { readVisibleAgent, type AgentRecord } from "../services/agent-access.ts";
import { extractKnowledgeExcerpt } from "./excerpts.ts";
import {
  isDefaultExcludedSegment,
  matchedIgnorePattern,
  MAX_KNOWLEDGE_DOC_BYTES,
  normalizeIgnorePatterns,
  previewKnowledgeDirectory,
} from "./ignore.ts";
import {
  createIndexRunner,
  EMPTY_INDEX_STATUS,
  executeWorkerSearch,
  knowledgeEmbeddingModel,
  knowledgeLock,
  knowledgeModelPlan,
  prepareWorkerStateDirs,
  purgeWorkerIndex,
  runWorkerMaintenance,
} from "./index-runner.ts";
import { stopKnowledgeWorker, type KnowledgeWorkerPlan } from "./worker-client.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const knowledgeDir = (agentId: string) => resolve(dataDir, "knowledge", hash(agentId));
function config(agentId: string) {
  const row = db.select().from(knowledgeConfigs).where(eq(knowledgeConfigs.agentId, agentId)).get();
  return row ? { ...row, settings: knowledgeSettingsSchema.parse(row.settings) } : undefined;
}
export const knowledgeEnabled = (agentId: string) => config(agentId)?.settings.enabled === true;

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
  if (!agent) throw new HttpError("Agent not found.", 404);
  if (owner && agent.ownerUserId !== userId)
    throw new HttpError("Knowledge settings are owner-only.", 403);
  if (!agent.permissions.read)
    throw new HttpError("Knowledge requires the agent's read permission.", 403);
  return agent;
}
const sources = (agentId: string) =>
  db.select().from(knowledgeSources).where(eq(knowledgeSources.agentId, agentId)).all();
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith("../");
};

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
  if (!allowed.some((root) => inside(root, canonical)))
    throw new HttpError("Source is outside the permitted document roots.", 403);
  if (!(await stat(canonical)).isDirectory())
    throw new HttpError("Choose a directory containing Markdown files.");
  if (canonical.includes(":")) throw new HttpError("Source paths cannot contain colons.");
  return canonical;
}

async function plan(agent: AgentRecord, network = false): Promise<KnowledgeWorkerPlan> {
  const settings = config(agent.id)?.settings ?? knowledgeSettingsSchema.parse({});
  if (!settings.enabled) throw new HttpError("Knowledge is disabled for this agent.", 409);
  const stateDir = knowledgeDir(agent.id);
  await prepareWorkerStateDirs(stateDir);
  return {
    agentId: agent.id,
    stateDir,
    ...(await knowledgeModelPlan()),
    settings,
    network: network && agent.permissions.network,
    sources: await Promise.all(
      sources(agent.id).map(async (s) => ({
        id: s.id,
        hostPath: await sourceRoot(agent, s.path),
        description: s.description,
        ignorePatterns: normalizeIgnorePatterns(s.ignorePatterns),
      })),
    ),
  };
}

function setStatus(agentId: string, patch: Partial<KnowledgeStatus>, dirty?: boolean) {
  const current = config(agentId);
  if (current)
    db.update(knowledgeConfigs)
      .set({ status: { ...current.status, ...patch }, ...(dirty === undefined ? {} : { dirty }) })
      .where(eq(knowledgeConfigs.agentId, agentId))
      .run();
}
const dirty = (agentId: string) => setStatus(agentId, {}, true);

export const deleteAgentKnowledge = (agentId: string) =>
  knowledgeLock(agentId, () =>
    purgeWorkerIndex(agentId, knowledgeDir(agentId), () => {
      db.delete(knowledgeConfigs).where(eq(knowledgeConfigs.agentId, agentId)).run();
      db.delete(knowledgeSources).where(eq(knowledgeSources.agentId, agentId)).run();
    }),
  );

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
    status: current?.settings.enabled
      ? current.status
      : { ...EMPTY_INDEX_STATUS, state: "disabled" },
  };
}

export function readKnowledgeSettings(userId: string, agentId: string): KnowledgeSettings {
  requireAgent(userId, agentId);
  return config(agentId)?.settings ?? knowledgeSettingsSchema.parse({});
}

export const saveKnowledgeSettings = (userId: string, agentId: string, input: KnowledgeSettings) =>
  knowledgeLock(agentId, async () => {
    requireAgent(userId, agentId, true);
    const settings = knowledgeSettingsSchema.parse(input);
    await stopKnowledgeWorker(agentId);
    db.insert(knowledgeConfigs)
      .values({ agentId, settings, status: EMPTY_INDEX_STATUS, dirty: true })
      .onConflictDoUpdate({
        target: knowledgeConfigs.agentId,
        set: { settings, status: EMPTY_INDEX_STATUS, dirty: true },
      })
      .run();
    return settings;
  });

export const addKnowledgeSource = (
  userId: string,
  agentId: string,
  input: unknown,
): Promise<KnowledgeSource> =>
  knowledgeLock(agentId, async () => {
    const agent = requireAgent(userId, agentId, true),
      data = knowledgeSourceInputSchema.parse(input);
    await sourceRoot(agent, data.path);
    if (sources(agentId).length >= 20)
      throw new HttpError("An agent can register up to 20 source directories.");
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

export async function previewKnowledgeSource(
  userId: string,
  agentId: string,
  input: KnowledgeSourcePreviewRequest,
): Promise<KnowledgeSourcePreview> {
  const agent = requireAgent(userId, agentId, true),
    data = knowledgeSourcePreviewRequestSchema.parse(input);
  return previewKnowledgeDirectory(await sourceRoot(agent, data.path), data.ignorePatterns);
}

export const deleteKnowledgeSource = (userId: string, agentId: string, sourceId: string) =>
  knowledgeLock(agentId, async () => {
    requireAgent(userId, agentId, true);
    db.delete(knowledgeSources)
      .where(and(eq(knowledgeSources.id, sourceId), eq(knowledgeSources.agentId, agentId)))
      .run();
    await purgeWorkerIndex(agentId, resolve(knowledgeDir(agentId), "index"), () =>
      setStatus(agentId, EMPTY_INDEX_STATUS, true),
    );
  });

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
  const actual = await realpath(resolve(root, path)).catch(() => {
    throw new HttpError("Document not found.", 404);
  });
  if (!inside(await realpath(root), actual))
    throw new HttpError("Document is outside its source.", 403);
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
  const lines = text.content.split(/\r?\n/),
    params = new URLSearchParams({ source: sourceId, path, line: String(fromLine) });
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
  const agent = requireAgent(userId, agentId),
    args = knowledgeReadSchema.parse(input);
  const result = await readCanonical(agent, args.sourceId, args.path);
  requireAgent(userId, agentId);
  return document(agentId, args.sourceId, args.path, result, args.fromLine, args.maxLines);
}

export const searchKnowledge = (
  userId: string,
  agentId: string,
  input: KnowledgeSearchInput,
  signal?: AbortSignal,
): Promise<KnowledgeSearchResult> =>
  knowledgeLock(agentId, async () => {
    const agent = requireAgent(userId, agentId),
      args = knowledgeSearchSchema.parse(input);
    const workerPlan = await plan(agent),
      ids = workerPlan.sources.map((s) => s.id);
    if (args.sourceId && !ids.includes(args.sourceId))
      throw new HttpError("Source not found.", 404);
    const request = {
      query: args.query,
      mode: args.mode,
      collections: args.sourceId ? [args.sourceId] : ids,
      limit: args.limit * 2,
    };
    let mode = args.mode;
    const warnings: string[] = [],
      reasons: KnowledgeSearchReason[] = [];
    const addWarning = (reason: KnowledgeSearchReason, msg: string) => {
      if (!reasons.includes(reason)) reasons.push(reason);
      if (!warnings.includes(msg)) warnings.push(msg);
    };
    let response;
    try {
      response = await executeWorkerSearch(workerPlan, request, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (mode === "fast")
        throw new HttpError(errorMessage(error, "Knowledge runner unavailable."), 503);
      mode = "fast";
      addWarning(
        "semantic_fallback",
        `Semantic retrieval unavailable; showing keyword results. ${errorMessage(error, "")}`.trim(),
      );
      try {
        response = await executeWorkerSearch(workerPlan, { ...request, mode }, signal);
      } catch {
        throw new HttpError(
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
    const currentAgent = requireAgent(userId, agentId),
      sourceById = new Map(sources(agentId).map((s) => [s.id, s]));
    const hits: KnowledgeSearchResult["hits"] = [],
      seen = new Set<string>();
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
        const { content: _unused, ...rest } = document(
          agentId,
          hit.sourceId,
          hit.path,
          text,
          extracted.fromLine,
          1,
        );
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

const runner = createIndexRunner({
  alreadyRunningMessage: "Knowledge maintenance is already running.",
  topics: ["knowledge"],
  sweepMs: 30_000,
  runOnStart: false,
  label: "Knowledge maintenance",
  onStart() {
    for (const row of db.select().from(knowledgeConfigs).all())
      if (row.settings.enabled) setStatus(row.agentId, { state: "idle" }, true);
  },
  async tick({ aborted, busy, retries }) {
    if (busy || aborted) return;
    const nowMs = Date.now();
    for (const row of db.select().from(knowledgeConfigs).all()) {
      if (
        !row.settings.enabled ||
        (!row.dirty && nowMs - (row.status.lastUpdatedAt ?? 0) < 5 * 60_000)
      )
        continue;
      const agent = db.select().from(agents).where(eq(agents.id, row.agentId)).get();
      if (
        !agent?.permissions.read ||
        (row.status.state === "error" && nowMs - (retries.get(agent.id) ?? 0) < 5 * 60_000)
      )
        continue;
      retries.set(agent.id, nowMs);
      await refreshKnowledge(agent.ownerUserId, agent.id, false).catch(() => {});
      break;
    }
  },
});

export async function refreshKnowledge(
  userId: string,
  agentId: string,
  embed: boolean,
  allowDownloads = false,
  deep = false,
) {
  requireAgent(userId, agentId, true);
  if (!knowledgeEnabled(agentId)) throw new HttpError("Enable knowledge first.", 409);
  runner.enqueue(agentId, async (signal) => {
    const agent = requireAgent(userId, agentId, true);
    try {
      setStatus(agentId, { state: "updating", error: null });
      const finalStatus = await runWorkerMaintenance(
        await plan(agent, allowDownloads),
        { embed, deep },
        {
          onUpdated: (u) =>
            setStatus(
              agentId,
              { ...u, lastUpdatedAt: Date.now(), state: "ready", error: null },
              false,
            ),
          onStage: (state) => setStatus(agentId, { state }),
        },
        signal,
      );
      if (deep || embed) setStatus(agentId, { ...finalStatus, state: "ready" });
    } catch (error) {
      setStatus(agentId, {
        state: "error",
        error: errorMessage(error, String(error)).slice(0, 2000),
      });
    }
  });
}

export const startKnowledgeScheduler = () => runner.start();
export const tickKnowledge = () => runner.tick();
export const stopKnowledgeScheduler = () => runner.stop();
export const waitKnowledgeJob = (agentId: string) => runner.wait(agentId);
