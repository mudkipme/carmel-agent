import { i18n as globalI18n } from "@lingui/core";
import { useLingui } from "@lingui/react";
import { useEffect, useState } from "react";
import {
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_MAX_TOKENS,
  isCustomEndpointProvider,
  OLLAMA_PROVIDER,
  OPENAI_COMPATIBLE_PROVIDER,
  type ModelRef,
  type ProviderConfig,
  type ProviderModelSummary,
} from "@carmel-agent/shared";
import { api } from "@/lib/api";
import { confirmAction } from "@/lib/action-dialogs";
import { errorMessage, showError } from "@/lib/errors";
import { useHarnessStore } from "@/store/harness-store";
import { makeModelRef } from "@/store/model-utils";

export function useModelManagement(modelRefs: ModelRef[], providerConfigs: ProviderConfig[]) {
  const { i18n } = useLingui();
  const activeUserId = useHarnessStore((state) => state.activeUserId);
  const modelCatalog = useHarnessStore((state) => state.modelCatalog);
  const upsertModelRef = useHarnessStore((state) => state.upsertModelRef);
  const deleteModelRef = useHarnessStore((state) => state.deleteModelRef);
  const [providerConfigId, setProviderConfigId] = useState(providerConfigs[0]?.id ?? "");
  const [providerModels, setProviderModels] = useState<ProviderModelSummary[]>([]);
  const [providerModelsError, setProviderModelsError] = useState("");
  const [loadingProviderModels, setLoadingProviderModels] = useState(false);
  const [modelId, setModelId] = useState("");
  const [contextWindow, setContextWindow] = useState("");
  const [maxTokens, setMaxTokens] = useState("");
  const [reasoning, setReasoning] = useState(false);
  const [imageInput, setImageInput] = useState(false);
  const selectedProviderConfig = providerConfigs.find((item) => item.id === providerConfigId);
  const provider = selectedProviderConfig?.provider ?? modelCatalog.providers[0]?.id ?? "openai";
  const selectedProviderConfigRecordId = selectedProviderConfig?.id;
  const isOllamaProvider = provider === OLLAMA_PROVIDER;
  const isOpenAICompatible = provider === OPENAI_COMPATIBLE_PROVIDER;
  const acceptsAnyModelId = isCustomEndpointProvider(provider);
  const existingModel = modelRefs.find(
    (model) => model.providerConfigId === selectedProviderConfig?.id && model.modelId === modelId,
  );

  const loadProviderModels = async (providerConfig = selectedProviderConfig) => {
    if (!providerConfig) return;
    setLoadingProviderModels(true);
    setProviderModelsError("");
    try {
      // The picker is served from the cached catalog, so an explicit refresh is
      // the only way to pull a provider's newest models on demand.
      const models = await api.listProviderModels(providerConfig.id, { refresh: true });
      setProviderModels(models);
      setModelId((current) => current || (models[0]?.id ?? ""));
    } catch (error) {
      setProviderModels([]);
      setProviderModelsError(errorMessage(error, i18n._("Unable to load provider models")));
    } finally {
      setLoadingProviderModels(false);
    }
  };

  // The provider follows the selected config; i18n only formats an error
  // string and must not trigger a refetch when the language changes.
  useEffect(() => {
    if (!selectedProviderConfigRecordId) return;
    let cancelled = false;
    setLoadingProviderModels(true);
    setProviderModelsError("");
    void api.listProviderModels(selectedProviderConfigRecordId).then(
      (models) => {
        if (cancelled) return;
        setProviderModels(models);
        setModelId((current) => current || (models[0]?.id ?? ""));
        setLoadingProviderModels(false);
      },
      (error: unknown) => {
        if (cancelled) return;
        setProviderModels([]);
        setProviderModelsError(errorMessage(error, globalI18n._("Unable to load provider models")));
        setLoadingProviderModels(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [selectedProviderConfigRecordId]);

  const selectProviderConfig = (id: string) => {
    setProviderConfigId(id);
    setProviderModels([]);
    setProviderModelsError("");
    setModelId("");
    resetModelDetails();
  };

  const resetModelDetails = () => {
    setContextWindow("");
    setMaxTokens("");
    setReasoning(false);
    setImageInput(false);
  };

  const addModel = async () => {
    const trimmedModelId = modelId.trim();
    if (existingModel || !trimmedModelId || !selectedProviderConfig) return;
    const selectedModel = providerModels.find((model) => model.id === trimmedModelId);
    const summary: ProviderModelSummary = isOpenAICompatible
      ? {
          id: trimmedModelId,
          name: selectedModel?.name ?? trimmedModelId,
          contextWindow: positiveInteger(contextWindow) ?? selectedModel?.contextWindow,
          maxTokens: positiveInteger(maxTokens),
          reasoning,
          input: imageInput ? ["text", "image"] : ["text"],
        }
      : (selectedModel ?? {
          id: trimmedModelId,
          name: trimmedModelId,
          api: isOllamaProvider ? "openai-completions" : undefined,
          input: ["text"],
        });
    await upsertModelRef({
      ...makeModelRef(provider, trimmedModelId, selectedProviderConfig.id, summary),
      ownerUserId: activeUserId,
    });
    resetModelDetails();
  };

  const removeModel = async (model: ModelRef) => {
    const confirmed = await confirmAction({
      title: i18n._("Delete {label}?", { label: model.label }),
      description: i18n._(
        "Agents and sessions using it will fall back to another available model.",
      ),
      actionLabel: i18n._("Delete model"),
    });
    if (!confirmed) return;
    try {
      await deleteModelRef(model.id);
    } catch (error) {
      showError(i18n._("Unable to delete model"), error);
    }
  };

  return {
    providerConfigId,
    providerModels,
    providerModelsError,
    loadingProviderModels,
    modelId,
    setModelId,
    selectedProviderConfig,
    acceptsAnyModelId,
    isOpenAICompatible,
    modelDetails: {
      contextWindow,
      setContextWindow,
      contextWindowPlaceholder: String(
        providerModels.find((model) => model.id === modelId.trim())?.contextWindow ??
          DEFAULT_MODEL_CONTEXT_WINDOW,
      ),
      maxTokens,
      setMaxTokens,
      maxTokensPlaceholder: String(DEFAULT_MODEL_MAX_TOKENS),
      reasoning,
      setReasoning,
      imageInput,
      setImageInput,
    },
    existingModel,
    selectProviderConfig,
    loadProviderModels,
    addModel,
    removeModel,
  };
}

function positiveInteger(value: string) {
  const parsed = Number(value.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}
