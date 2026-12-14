import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model, ModelThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  getOllamaThinkingLevelMap,
  OLLAMA_PROVIDER,
  resolveModelRef,
  type ModelRef,
} from "@carmel-agent/shared";
import type { providerConfigs } from "../db/schema.ts";
import { classifyTurnFailure, formatTurnFailure } from "../effectors/failure-classifier.ts";
import { errorMessage } from "../errors.ts";
import { getCachedCatalogModel } from "./model-store.ts";
import { isOverflowMessage } from "./run-events.ts";

export function modelInstruction({
  id,
  name,
  provider,
}: Pick<Model<Api>, "id" | "name" | "provider">) {
  const details = name === id ? `provider: ${provider}` : `id: ${id}, provider: ${provider}`;
  return `You are powered by the model ${name} (${details}).`;
}

export function resolveServerModelRef(
  modelRef: ModelRef,
  providerConfig?: typeof providerConfigs.$inferSelect,
  modelRuntime?: Pick<ModelRuntime, "getModel">,
): Model<Api> {
  return resolveModelRef(modelRef, {
    catalogModel:
      modelRuntime?.getModel(modelRef.provider, modelRef.modelId) ??
      getCachedCatalogModel(modelRef.provider, modelRef.modelId) ??
      getBuiltinModel(modelRef.provider as never, modelRef.modelId as never),
    baseUrl: providerConfig?.baseUrl ?? undefined,
    api: providerConfig?.api ?? undefined,
  });
}

export function thinkingLevelOverrides(
  modelRef: Pick<ModelRef, "provider" | "modelId" | "thinkingLevelMap">,
): ThinkingLevelMap | null {
  if (!modelRef.thinkingLevelMap) return null;
  const catalog =
    getCachedCatalogModel(modelRef.provider, modelRef.modelId)?.thinkingLevelMap ??
    (modelRef.provider === OLLAMA_PROVIDER ? getOllamaThinkingLevelMap(modelRef.modelId) : {});
  const overrides: ThinkingLevelMap = {};
  for (const [level, value] of Object.entries(modelRef.thinkingLevelMap) as Array<
    [ModelThinkingLevel, string | null | undefined]
  >) {
    if (value !== undefined && catalog[level] !== value) overrides[level] = value;
  }
  return Object.keys(overrides).length > 0 ? overrides : null;
}

export function createAgentError(error: unknown, model: Model<Api>) {
  const text = errorMessage(error);
  const failure = classifyTurnFailure({
    message: text,
    aborted:
      (error as { name?: unknown } | null)?.name === "AbortError" || /\baborted\b/i.test(text),
    overflowHint: isOverflowMessage(text),
  });
  const message: AgentMessage = {
    role: "assistant",
    content: [{ type: "text", text: "" }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: formatTurnFailure(failure),
    timestamp: Date.now(),
  };
  return { type: "agent_end", messages: [message], failure };
}
