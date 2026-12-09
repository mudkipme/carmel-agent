import {
  DEFAULT_OLLAMA_BASE_URL,
  isCustomEndpointProvider,
  OLLAMA_PROVIDER,
  OPENAI_COMPATIBLE_PROVIDER,
  type ModelCatalog,
  type ProviderModelSummary,
} from "@carmel-agent/shared";
import type { ModelsRefreshResult, ModelsStore } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { providerConfigs } from "../db/schema.ts";
import { createProviderConfigCredentialStore } from "../runtime/auth-storage.ts";
import { createCarmelModelRuntime } from "../runtime/model-runtime.ts";
import { findAll } from "./db-helpers.ts";

type ProviderConfigRecord = typeof providerConfigs.$inferSelect;
type CatalogReadOptions = {
  allowNetwork?: boolean;
  catalogBaseUrl?: string;
  force?: boolean;
  modelsStore?: ModelsStore;
  timeoutMs?: number;
};

const backgroundRefreshes = new Map<string, Promise<unknown>>();
const catalogRefreshKey = (c: ProviderConfigRecord) =>
  c.provider === "openrouter" ? `openrouter:${c.id}` : c.provider;

export const readModelCatalog = (): ModelCatalog => ({
  providers: [
    ...builtinProviders()
      .filter((p) => p.id !== OLLAMA_PROVIDER)
      .map((p) => ({
        id: p.id,
        name: p.name,
        defaultBaseUrl: p.baseUrl || undefined,
        authTypes: [
          ...(p.auth.apiKey ? (["api_key"] as const) : []),
          ...(p.auth.oauth ? (["oauth"] as const) : []),
        ],
      })),
    { id: OLLAMA_PROVIDER, name: "Ollama", defaultBaseUrl: DEFAULT_OLLAMA_BASE_URL, authTypes: [] },
    { id: OPENAI_COMPATIBLE_PROVIDER, name: "OpenAI-compatible", authTypes: ["api_key"] },
  ],
});

export async function readProviderModels(
  providerConfig: ProviderConfigRecord,
  options: CatalogReadOptions = {},
): Promise<ProviderModelSummary[]> {
  if (options.allowNetwork ?? options.force ?? false)
    return (await refreshProviderModelCatalog(providerConfig, { ...options, allowNetwork: true }))
      .models;
  const { models } = await refreshProviderModelCatalog(providerConfig, {
    ...options,
    allowNetwork: false,
  });
  if (options.allowNetwork === undefined) {
    const key = catalogRefreshKey(providerConfig);
    if (!backgroundRefreshes.has(key)) {
      backgroundRefreshes.set(
        key,
        refreshProviderModelCatalog(providerConfig, {
          ...options,
          allowNetwork: true,
          force: false,
        })
          .catch(() => undefined)
          .finally(() => backgroundRefreshes.delete(key)),
      );
    }
  }
  return models;
}

export async function refreshConfiguredModelCatalogs(): Promise<Map<string, Error>> {
  const errors = new Map<string, Error>();
  const configByKey = new Map<string, ProviderConfigRecord>();
  for (const config of findAll(providerConfigs)) {
    if (isCustomEndpointProvider(config.provider)) continue;
    const key = catalogRefreshKey(config);
    const existing = configByKey.get(key);
    if (
      !existing ||
      (!existing.apiKey && !existing.oauthCredential && (config.apiKey || config.oauthCredential))
    )
      configByKey.set(key, config);
  }
  for (const config of configByKey.values()) {
    try {
      const { refresh } = await refreshProviderModelCatalog(config, { allowNetwork: true });
      const err = refresh.errors.get(config.provider);
      if (err) errors.set(config.provider, err);
    } catch (error) {
      errors.set(config.provider, error instanceof Error ? error : new Error(String(error)));
    }
  }
  return errors;
}

async function refreshProviderModelCatalog(
  providerConfig: ProviderConfigRecord,
  options: CatalogReadOptions,
): Promise<{ models: ProviderModelSummary[]; refresh: ModelsRefreshResult }> {
  const runtime = await createCarmelModelRuntime(
    createProviderConfigCredentialStore(providerConfig, providerConfig.provider),
    {
      allowModelNetwork: false,
      catalogBaseUrl: options.catalogBaseUrl,
      modelsStore: options.modelsStore,
      personalizedCatalogScope: providerConfig.baseUrl ?? undefined,
    },
  );
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
  const refresh = await runtime
    .refresh({
      allowNetwork: options.allowNetwork ?? true,
      force: options.force,
      signal: controller.signal,
    })
    .finally(() => clearTimeout(timeout));
  return {
    models: runtime
      .getModels(providerConfig.provider)
      .map(({ id, name, api, contextWindow, maxTokens, reasoning, input, thinkingLevelMap }) => ({
        id,
        name,
        api,
        contextWindow,
        maxTokens,
        reasoning,
        input,
        thinkingLevelMap,
      })),
    refresh,
  };
}
