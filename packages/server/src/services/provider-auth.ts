import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MODEL_API,
  DEFAULT_OLLAMA_BASE_URL,
  getOllamaThinkingLevelMap,
  isCustomEndpointProvider,
  OLLAMA_PROVIDER,
  type OpenAICompatibleApi,
  type ProviderModelSummary,
} from "@carmel-agent/shared";

/** Sent to endpoints configured without a key; most keyless servers ignore the header. */
const PLACEHOLDER_API_KEY = "carmel";

export async function hasProviderAuth(modelRuntime: ModelRuntime, provider: string) {
  return isCustomEndpointProvider(provider) || Boolean(await modelRuntime.checkAuth(provider));
}

/**
 * Pi's ModelRuntime requires a provider to be registered before it can prepare
 * a request. Ollama and OpenAI-compatible endpoints are Carmel providers rather
 * than Pi built-ins, so register them with the configured endpoint. A stored
 * API key still takes precedence over the placeholder.
 */
export async function ensureCustomEndpointProvider(
  modelRuntime: ModelRuntime,
  provider: string,
  endpoint: { baseUrl?: string; api?: OpenAICompatibleApi },
) {
  if (!isCustomEndpointProvider(provider)) return;
  const ollama = provider === OLLAMA_PROVIDER;
  const placeholderKey = ollama ? "ollama" : PLACEHOLDER_API_KEY;
  modelRuntime.registerProvider(provider, {
    name: ollama ? "Ollama" : "OpenAI-compatible",
    baseUrl: endpoint.baseUrl || (ollama ? DEFAULT_OLLAMA_BASE_URL : undefined),
    apiKey: placeholderKey,
    api: (ollama ? undefined : endpoint.api) ?? DEFAULT_MODEL_API,
  });

  if (!(await modelRuntime.checkAuth(provider))) {
    await modelRuntime.setRuntimeApiKey(provider, placeholderKey);
  }
}

export async function listOllamaModels(baseUrl: string): Promise<ProviderModelSummary[]> {
  const payload = (await fetchEndpointJson(resolveOllamaTagsUrl(baseUrl), "Ollama", 5000)) as {
    models?: Array<{ name?: unknown; model?: unknown }>;
  };
  const modelIds = (payload.models ?? [])
    .map((model) => {
      const modelId =
        typeof model.name === "string"
          ? model.name
          : typeof model.model === "string"
            ? model.model
            : "";
      return modelId.trim();
    })
    .filter(Boolean);

  return modelIds.map((modelId) => ({
    id: modelId,
    name: modelId,
    api: "openai-completions" as const,
    input: ["text" as const],
    reasoning: true,
    thinkingLevelMap: getOllamaThinkingLevelMap(modelId),
  }));
}

/** Lists models from an OpenAI-compatible `GET /models`. */
export async function listOpenAICompatibleModels(
  baseUrl: string,
  apiKey?: string,
): Promise<ProviderModelSummary[]> {
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}/models`);
  const payload = (await fetchEndpointJson(
    url,
    "the provider",
    10_000,
    apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
  )) as { data?: Array<Record<string, unknown>> };
  const models: ProviderModelSummary[] = [];
  for (const model of Array.isArray(payload.data) ? payload.data : []) {
    const id = typeof model.id === "string" ? model.id.trim() : "";
    if (!id) continue;
    // Not part of the OpenAI schema, but OpenRouter, vLLM and Groq report it.
    const contextWindow = [model.context_length, model.max_model_len, model.context_window].find(
      (value): value is number => typeof value === "number" && value > 0,
    );
    const name = typeof model.name === "string" && model.name ? model.name : id;
    models.push({ id, name, contextWindow });
  }
  return models.sort((a, b) => a.id.localeCompare(b.id));
}

async function fetchEndpointJson(
  url: URL,
  label: string,
  timeoutMs: number,
  headers?: Record<string, string>,
) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    if (!response.ok) {
      throw new Error(`${label[0]!.toUpperCase()}${label.slice(1)} returned ${response.status}.`);
    }
    return (await response.json()) as unknown;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(`Timed out connecting to ${label}.`, { cause: error });
    }
    // Node reports every network failure as a bare "fetch failed".
    if (error instanceof TypeError) {
      throw new Error(`Could not connect to ${url.origin}.`, { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function resolveOllamaTagsUrl(baseUrl: string) {
  const url = new URL(baseUrl || DEFAULT_OLLAMA_BASE_URL);
  const path = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  url.pathname = `${path}/api/tags`;
  url.search = "";
  url.hash = "";
  return url;
}
