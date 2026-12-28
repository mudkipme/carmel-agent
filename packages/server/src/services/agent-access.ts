import type { AgentThinkingLevel, UserRole } from "@carmel-agent/shared";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import { asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "../db/index.ts";
import { agentTasks, agents, modelRefs, providerConfigs, sessions, users } from "../db/schema.ts";
import { now } from "../db/seed.ts";
import { isDesktop } from "../desktop.ts";
import { resolveServerModelRef } from "../runtime/model.ts";
import { serializeModelRef } from "../serializers.ts";
import { byId, columnValues, findAll, findOne, updateRows } from "./db-helpers.ts";

export type AgentRecord = typeof agents.$inferSelect;
export type ModelRefRecord = typeof modelRefs.$inferSelect;

// Older desktop databases need these rows for foreign keys until the user adds a model.
export function hasDesktopPlaceholder() {
  if (!isDesktop()) return false;
  const provider = byId(providerConfigs, "provider_default");
  if (
    !provider ||
    provider.apiKey ||
    provider.oauthCredential ||
    provider.baseUrl ||
    provider.updatedAt !== provider.createdAt ||
    provider.label !== `${provider.provider} default`
  )
    return false;
  const model = byId(modelRefs, "model_default");
  return (
    model?.providerConfigId === provider.id &&
    model.createdAt === provider.createdAt &&
    model.updatedAt === model.createdAt &&
    !findOne(modelRefs, ne(modelRefs.id, model.id))
  );
}

export const readProviderConfigs = () =>
  findAll(
    providerConfigs,
    hasDesktopPlaceholder() ? ne(providerConfigs.id, "provider_default") : undefined,
    asc(providerConfigs.createdAt),
  );

export const readVisibleAgents = (userId: string) =>
  findAll(agents, or(eq(agents.ownerUserId, userId), eq(agents.shared, true)));

export function readVisibleAgent(userId: string, agentId: string) {
  const agent = byId(agents, agentId);
  return agent && (agent.ownerUserId === userId || agent.shared) ? agent : undefined;
}

export const readTaskAgent = (user: { id: string; role: UserRole }, agentId: string) =>
  user.role === "admin" ? byId(agents, agentId) : readVisibleAgent(user.id, agentId);

export const readVisibleModelRefs = (userId: string) =>
  hasDesktopPlaceholder()
    ? []
    : findAll(
        modelRefs,
        or(
          eq(modelRefs.ownerUserId, userId),
          eq(modelRefs.shared, true),
          isNull(modelRefs.providerConfigId),
        ),
      );

export function readUsableModelRef(userId: string, modelRefId: string): ModelRefRecord | undefined {
  if (modelRefId === "model_default" && hasDesktopPlaceholder()) return undefined;
  const modelRef = byId(modelRefs, modelRefId);
  return modelRef &&
    (modelRef.ownerUserId === userId || modelRef.shared || !modelRef.providerConfigId)
    ? modelRef
    : undefined;
}

export function resolveConfiguredModel(modelRef: ModelRefRecord) {
  const providerConfig = modelRef.providerConfigId
    ? byId(providerConfigs, modelRef.providerConfigId)
    : undefined;
  return resolveServerModelRef(serializeModelRef(modelRef), providerConfig);
}

export function resolveSupportedThinkingLevel(
  modelRef: ModelRefRecord,
  thinkingLevel: AgentThinkingLevel,
) {
  return clampThinkingLevel(resolveConfiguredModel(modelRef), thinkingLevel) as AgentThinkingLevel;
}

export function reassignModelReferences(deletedModelIds: Set<string>) {
  const ids = [...deletedModelIds];
  if (!ids.length) return;
  const ts = now();
  updateRows(
    users,
    { fastTaskModelRefId: null, updatedAt: ts },
    inArray(users.fastTaskModelRefId, ids),
  );
  updateRows(agentTasks, { modelRefId: null, updatedAt: ts }, inArray(agentTasks.modelRefId, ids));

  for (const agent of findAll(agents, inArray(agents.defaultModelRefId, ids))) {
    const fallback = readFallbackModelForUser(agent.ownerUserId, deletedModelIds);
    if (fallback)
      updateRows(
        agents,
        { defaultModelRefId: fallback.id, updatedAt: ts },
        eq(agents.id, agent.id),
      );
  }

  const affectedSessions = findAll(sessions, inArray(sessions.modelRefId, ids));
  const agentIds = [...new Set(affectedSessions.map((s) => s.agentId))];
  const agentDefault = new Map(
    agentIds.length
      ? db
          .select({ id: agents.id, defaultModelRefId: agents.defaultModelRefId })
          .from(agents)
          .where(inArray(agents.id, agentIds))
          .all()
          .map((a) => [a.id, a.defaultModelRefId] as const)
      : [],
  );
  for (const session of affectedSessions) {
    const def = agentDefault.get(session.agentId);
    const fallback = readFallbackModelForUser(session.userId, deletedModelIds);
    if (!fallback) continue;
    updateRows(
      sessions,
      {
        modelRefId: def && !deletedModelIds.has(def) ? def : fallback.id,
        revision: sql`${sessions.revision} + 1`,
        updatedAt: session.updatedAt,
      },
      eq(sessions.id, session.id),
    );
  }
}

export function readAffectedModelUserIds(deletedModelIds: Set<string>) {
  const ids = [...deletedModelIds];
  if (!ids.length) return [];
  return [
    ...new Set([
      ...columnValues(agents, agents.ownerUserId, inArray(agents.defaultModelRefId, ids)),
      ...columnValues(users, users.id, inArray(users.fastTaskModelRefId, ids)),
      ...columnValues(sessions, sessions.userId, inArray(sessions.modelRefId, ids)),
    ]),
  ];
}

export const readFallbackModelForUser = (userId: string, deletedModelIds: Set<string>) =>
  readVisibleModelRefs(userId).find((m) => !deletedModelIds.has(m.id));
