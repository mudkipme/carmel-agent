import {
  DEFAULT_MODEL_API,
  DEFAULT_OLLAMA_BASE_URL,
  getOllamaThinkingLevelMap,
  isCustomEndpointProvider,
  OLLAMA_PROVIDER,
  type OpenAICompatibleApi,
  type ProviderModelSummary,
} from "@carmel-agent/shared";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export const hasProviderAuth = async (modelRuntime: ModelRuntime, provider: string) =>
  isCustomEndpointProvider(provider) || Boolean(await modelRuntime.checkAuth(provider));

export async function ensureCustomEndpointProvider(
  modelRuntime: ModelRuntime,
  provider: string,
  endpoint: { baseUrl?: string; api?: OpenAICompatibleApi },
) {
  if (!isCustomEndpointProvider(provider)) return;
  const ollama = provider === OLLAMA_PROVIDER;
  const apiKey = ollama ? "ollama" : "carmel";
  modelRuntime.registerProvider(provider, {
    name: ollama ? "Ollama" : "OpenAI-compatible",
    baseUrl: endpoint.baseUrl || (ollama ? DEFAULT_OLLAMA_BASE_URL : undefined),
    apiKey,
    api: (ollama ? undefined : endpoint.api) ?? DEFAULT_MODEL_API,
  });
  if (!(await modelRuntime.checkAuth(provider)))
    await modelRuntime.setRuntimeApiKey(provider, apiKey);
}

export async function listOllamaModels(baseUrl: string): Promise<ProviderModelSummary[]> {
  const url = new URL(baseUrl || DEFAULT_OLLAMA_BASE_URL);
  url.pathname = `${url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")}/api/tags`;
  url.search = "";
  url.hash = "";
  const payload = (await fetchEndpointJson(url, "Ollama", 5000)) as {
    models?: Array<{ name?: unknown; model?: unknown }>;
  };
  return (payload.models ?? [])
    .map((m) =>
      (typeof m.name === "string" ? m.name : typeof m.model === "string" ? m.model : "").trim(),
    )
    .filter(Boolean)
    .map((id) => ({
      id,
      name: id,
      api: "openai-completions" as const,
      input: ["text" as const],
      reasoning: true,
      thinkingLevelMap: getOllamaThinkingLevelMap(id),
    }));
}

export async function listOpenAICompatibleModels(
  baseUrl: string,
  apiKey?: string,
): Promise<ProviderModelSummary[]> {
  const payload = (await fetchEndpointJson(
    new URL(`${baseUrl.replace(/\/+$/, "")}/models`),
    "the provider",
    10_000,
    apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
  )) as { data?: Array<Record<string, unknown>> };
  return (Array.isArray(payload.data) ? payload.data : [])
    .flatMap((m) => {
      const id = typeof m.id === "string" ? m.id.trim() : "";
      if (!id) return [];
      const contextWindow = [m.context_length, m.max_model_len, m.context_window].find(
        (v): v is number => typeof v === "number" && v > 0,
      );
      return [{ id, name: typeof m.name === "string" && m.name ? m.name : id, contextWindow }];
    })
    .sort((a, b) => a.id.localeCompare(b.id));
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
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok)
      throw new Error(`${label[0]!.toUpperCase()}${label.slice(1)} returned ${res.status}.`);
    return (await res.json()) as unknown;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError")
      throw new Error(`Timed out connecting to ${label}.`, { cause: error });
    if (error instanceof TypeError)
      throw new Error(`Could not connect to ${url.origin}.`, { cause: error });
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
