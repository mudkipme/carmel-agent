import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai";

export const OLLAMA_PROVIDER = "ollama";
export const DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434/v1";
export const OPENAI_COMPATIBLE_PROVIDER = "openai-compatible";
export const OPENAI_COMPATIBLE_APIS = ["openai-completions", "openai-responses"] as const;
export type OpenAICompatibleApi = (typeof OPENAI_COMPATIBLE_APIS)[number];

export const isCustomEndpointProvider = (provider: string) =>
  provider === OLLAMA_PROVIDER || provider === OPENAI_COMPATIBLE_PROVIDER;

export const DEFAULT_MODEL_API: Api = "openai-completions";
export const DEFAULT_MODEL_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MODEL_MAX_TOKENS = 8_192;

export const OLLAMA_COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  supportsUsageInStreaming: false,
  maxTokensField: "max_tokens" as const,
  supportsStrictMode: false,
};

export const OLLAMA_THINKING_LEVEL_MAP: ThinkingLevelMap = {
  off: "none",
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: null,
  max: "max",
};

export const OLLAMA_GPT_OSS_THINKING_LEVEL_MAP: ThinkingLevelMap = {
  ...OLLAMA_THINKING_LEVEL_MAP,
  off: null,
  max: null,
};

export function getOllamaThinkingLevelMap(modelId: string): ThinkingLevelMap {
  const normalized = modelId.toLowerCase();
  return normalized.startsWith("gpt-oss") || normalized.startsWith("gpt_oss")
    ? { ...OLLAMA_GPT_OSS_THINKING_LEVEL_MAP }
    : { ...OLLAMA_THINKING_LEVEL_MAP };
}

type ModelSpecFields = {
  api?: Api;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
  thinkingLevelMap?: ThinkingLevelMap;
};

export type ModelRef = ModelSpecFields & {
  id: string;
  ownerUserId: string;
  shared: boolean;
  label: string;
  provider: string;
  providerConfigId?: string;
  modelId: string;
  baseUrl?: string;
};

export type ProviderModelSummary = ModelSpecFields & { id: string; name: string };
export type ModelProviderSummary = {
  id: string;
  name: string;
  defaultBaseUrl?: string;
  authTypes: Array<"api_key" | "oauth">;
};
export type ModelCatalog = { providers: ModelProviderSummary[] };
export type ResolveModelRefOptions = { catalogModel?: Model<Api>; baseUrl?: string; api?: Api };

export const defaultBaseUrlForProvider = (provider: string) =>
  provider === OLLAMA_PROVIDER ? DEFAULT_OLLAMA_BASE_URL : "";

export function resolveModelRef(
  modelRef: ModelRef,
  options: ResolveModelRefOptions = {},
): Model<Api> {
  const baseUrl =
    options.baseUrl ?? modelRef.baseUrl ?? defaultBaseUrlForProvider(modelRef.provider);
  const ollama = modelRef.provider === OLLAMA_PROVIDER;
  const defaultMap = ollama ? getOllamaThinkingLevelMap(modelRef.modelId) : undefined;
  const mergeMap = (base?: ThinkingLevelMap, over?: ThinkingLevelMap) =>
    !base ? over : !over ? base : { ...base, ...over };
  if (options.catalogModel) {
    return {
      ...options.catalogModel,
      baseUrl: baseUrl || options.catalogModel.baseUrl,
      reasoning: options.catalogModel.reasoning || ollama || modelRef.reasoning || false,
      thinkingLevelMap: mergeMap(
        options.catalogModel.thinkingLevelMap ?? defaultMap,
        modelRef.thinkingLevelMap,
      ),
    };
  }
  return {
    id: modelRef.modelId,
    name: modelRef.label,
    api: options.api ?? modelRef.api ?? DEFAULT_MODEL_API,
    provider: modelRef.provider,
    baseUrl,
    reasoning: modelRef.reasoning || ollama,
    input: modelRef.input ?? ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: modelRef.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW,
    maxTokens: modelRef.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS,
    thinkingLevelMap: mergeMap(defaultMap, modelRef.thinkingLevelMap),
    compat: ollama ? OLLAMA_COMPAT : undefined,
  } as Model<Api>;
}
