import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai";

// The single ModelRef -> Pi `Model` mapping. Both the client (thinking-level
// clamping, model pickers) and the server (agent runs, title generation) go
// through `resolveModelRef`, so they can never disagree about what a stored
// model entry actually denotes.

export const OLLAMA_PROVIDER = "ollama";
export const DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434/v1";
export const OPENAI_COMPATIBLE_PROVIDER = "openai-compatible";
export const OPENAI_COMPATIBLE_APIS = ["openai-completions", "openai-responses"] as const;
export type OpenAICompatibleApi = (typeof OPENAI_COMPATIBLE_APIS)[number];

/** Providers Carmel registers with Pi itself, whose models come from the endpoint rather than Pi's catalog. */
export function isCustomEndpointProvider(provider: string) {
  return provider === OLLAMA_PROVIDER || provider === OPENAI_COMPATIBLE_PROVIDER;
}

/** Fallbacks for model entries the Pi catalog does not know (custom endpoints, Ollama tags). */
export const DEFAULT_MODEL_API: Api = "openai-completions";
export const DEFAULT_MODEL_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MODEL_MAX_TOKENS = 8_192;

/** Ollama's OpenAI-compatible endpoint omits several optional request/response fields. */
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
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: null,
  max: null,
};

export function getOllamaThinkingLevelMap(modelId: string): ThinkingLevelMap {
  const normalized = modelId.toLowerCase();
  return normalized.startsWith("gpt-oss") || normalized.startsWith("gpt_oss")
    ? { ...OLLAMA_GPT_OSS_THINKING_LEVEL_MAP }
    : { ...OLLAMA_THINKING_LEVEL_MAP };
}

export type ModelRef = {
  id: string;
  ownerUserId: string;
  shared: boolean;
  label: string;
  provider: string;
  providerConfigId?: string;
  modelId: string;
  api?: Api;
  baseUrl?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
  /**
   * Per-level provider values. Pi only offers `xhigh`/`max` when this map has an
   * entry for them (`getSupportedThinkingLevels`), so a model that omits it is
   * capped at `high` no matter how capable it is.
   */
  thinkingLevelMap?: ThinkingLevelMap;
};

export type ProviderModelSummary = {
  id: string;
  name: string;
  api?: Api;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
  thinkingLevelMap?: ThinkingLevelMap;
};

export type ModelProviderSummary = {
  id: string;
  name: string;
  /** Endpoint used when a provider config leaves its base URL empty. */
  defaultBaseUrl?: string;
  /** Empty when the provider needs no credential, such as a local Ollama server. */
  authTypes: Array<"api_key" | "oauth">;
};

export type ModelCatalog = {
  providers: ModelProviderSummary[];
};

export type ResolveModelRefOptions = {
  /**
   * The Pi catalog/builtin entry for this model, when the caller can look one up.
   * Only the server has a `ModelRuntime`; the client relies on the catalog fields
   * the server already backfilled into the serialized `ModelRef`.
   */
  catalogModel?: Model<Api>;
  /** Provider-config base URL, which overrides the one stored on the model entry. */
  baseUrl?: string;
  /** Provider-config API, which overrides the one stored on the model entry. */
  api?: Api;
};

export function resolveModelRef(
  modelRef: ModelRef,
  options: ResolveModelRefOptions = {},
): Model<Api> {
  const baseUrl =
    options.baseUrl ?? modelRef.baseUrl ?? defaultBaseUrlForProvider(modelRef.provider);
  const ollamaModel = modelRef.provider === OLLAMA_PROVIDER;
  const defaultThinkingLevelMap = ollamaModel
    ? getOllamaThinkingLevelMap(modelRef.modelId)
    : undefined;
  if (options.catalogModel) {
    return {
      ...options.catalogModel,
      baseUrl: baseUrl || options.catalogModel.baseUrl,
      reasoning: options.catalogModel.reasoning || ollamaModel || modelRef.reasoning || false,
      // The stored entry wins per level, matching how Pi's own model config
      // layers a model override onto a catalog entry.
      thinkingLevelMap: mergeThinkingLevelMaps(
        options.catalogModel.thinkingLevelMap ?? defaultThinkingLevelMap,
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
    reasoning: modelRef.reasoning || ollamaModel,
    input: modelRef.input ?? ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: modelRef.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW,
    maxTokens: modelRef.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS,
    thinkingLevelMap: mergeThinkingLevelMaps(defaultThinkingLevelMap, modelRef.thinkingLevelMap),
    compat: modelRef.provider === OLLAMA_PROVIDER ? OLLAMA_COMPAT : undefined,
  } as Model<Api>;
}

/** Undefined when neither side defines one, so Pi keeps its provider defaults. */
function mergeThinkingLevelMaps(
  catalog: ThinkingLevelMap | undefined,
  override: ThinkingLevelMap | undefined,
): ThinkingLevelMap | undefined {
  if (!catalog) return override;
  if (!override) return catalog;
  return { ...catalog, ...override };
}

export function defaultBaseUrlForProvider(provider: string) {
  return provider === OLLAMA_PROVIDER ? DEFAULT_OLLAMA_BASE_URL : "";
}
