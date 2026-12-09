import type { AgentThinkingLevel } from "@carmel-agent/shared";
import { clampThinkingLevel, type Models } from "@earendil-works/pi-ai";
import { withClientIdentity } from "@earendil-works/pi-ai/utils/identity";
import { and, eq } from "drizzle-orm";
import { modelRefs, providerConfigs, providerKeys } from "../db/schema.ts";
import { createProviderConfigCredentialStore } from "../runtime/auth-storage.ts";
import { resolveServerModelRef } from "../runtime/model.ts";
import {
  bindResolvedModel,
  createCarmelModelRuntime,
  piClientIdentity,
} from "../runtime/model-runtime.ts";
import { revealSecret } from "../security.ts";
import { serializeModelRef } from "../serializers.ts";
import { readUsableModelRef } from "./agent-access.ts";
import { byId, findOne } from "./db-helpers.ts";
import { ensureCustomEndpointProvider, hasProviderAuth } from "./provider-auth.ts";

export type ResolvedModelContext = {
  modelRef: typeof modelRefs.$inferSelect;
  providerConfig?: typeof providerConfigs.$inferSelect;
  modelRuntime: Models;
  model: ReturnType<typeof resolveServerModelRef>;
};
export type ModelContextResult =
  | { ok: true; value: ResolvedModelContext }
  | { ok: false; reason: "not_found" | "no_auth" };
export type RunModelResult =
  | { ok: true; value: ResolvedModelContext & { thinkingLevel: AgentThinkingLevel } }
  | { ok: false; reason: "not_found" | "no_auth" };

export const NO_PROVIDER_AUTH_MESSAGE =
  "No API key or OAuth login configured for this model provider.";

export async function resolveModelContext(
  userId: string,
  modelRefId: string,
): Promise<ModelContextResult> {
  const modelRef = readUsableModelRef(userId, modelRefId);
  if (!modelRef) return { ok: false, reason: "not_found" };
  const providerConfig = modelRef.providerConfigId
    ? byId(providerConfigs, modelRef.providerConfigId)
    : undefined;
  const modelRuntime = await createCarmelModelRuntime(
    providerConfig
      ? createProviderConfigCredentialStore(providerConfig, modelRef.provider)
      : undefined,
    { personalizedCatalogScope: providerConfig?.baseUrl ?? undefined },
  );
  if (!providerConfig) {
    const key = findOne(
      providerKeys,
      and(eq(providerKeys.userId, userId), eq(providerKeys.provider, modelRef.provider)),
    );
    if (key?.apiKey)
      await modelRuntime.setRuntimeApiKey(modelRef.provider, revealSecret(key.apiKey) ?? "");
  }
  await ensureCustomEndpointProvider(modelRuntime, modelRef.provider, {
    baseUrl: providerConfig?.baseUrl ?? modelRef.baseUrl ?? undefined,
    api: providerConfig?.api ?? undefined,
  });
  if (!(await hasProviderAuth(modelRuntime, modelRef.provider)))
    return { ok: false, reason: "no_auth" };
  const model = resolveServerModelRef(serializeModelRef(modelRef), providerConfig, modelRuntime);
  return {
    ok: true,
    value: {
      modelRef,
      providerConfig,
      modelRuntime: withClientIdentity(bindResolvedModel(modelRuntime, model), piClientIdentity()),
      model,
    },
  };
}

export async function resolveRunModel(
  userId: string,
  modelRefId: string,
  thinkingLevel: AgentThinkingLevel,
): Promise<RunModelResult> {
  const context = await resolveModelContext(userId, modelRefId);
  if (!context.ok) return context;
  return {
    ok: true,
    value: {
      ...context.value,
      thinkingLevel: clampThinkingLevel(context.value.model, thinkingLevel) as AgentThinkingLevel,
    },
  };
}
