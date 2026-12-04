import { useLingui } from "@lingui/react";
import { useState } from "react";
import {
  defaultBaseUrlForProvider,
  OPENAI_COMPATIBLE_PROVIDER,
  type ModelRef,
  type OpenAICompatibleApi,
  type ProviderConfig,
} from "@carmel-agent/shared";
import { confirmAction } from "@/lib/action-dialogs";
import { createClientId } from "@/lib/id";
import { showError } from "@/lib/errors";
import { useHarnessStore } from "@/store/harness-store";
import { useProviderOAuth } from "./use-provider-oauth";

export type ProviderAuthType = "api_key" | "oauth";

export function useProviderConfigEditor(providerConfigs: ProviderConfig[], modelRefs: ModelRef[]) {
  const { i18n } = useLingui();
  const activeUserId = useHarnessStore((state) => state.activeUserId);
  const modelCatalog = useHarnessStore((state) => state.modelCatalog);
  const upsertProviderConfig = useHarnessStore((state) => state.upsertProviderConfig);
  const deleteProviderConfig = useHarnessStore((state) => state.deleteProviderConfig);
  const providers = [...modelCatalog.providers].sort((a, b) => a.name.localeCompare(b.name));
  // The id is chosen when the dialog opens, so a new config that is saved
  // before an OAuth sign-in keeps editing the same record.
  const [configId, setConfigId] = useState<string>();
  const [provider, setProvider] = useState("");
  const [authType, setAuthType] = useState<ProviderAuthType>("api_key");
  const [label, setLabel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [api, setApi] = useState<OpenAICompatibleApi>("openai-completions");
  const [saving, setSaving] = useState(false);
  const selectedConfig = providerConfigs.find((item) => item.id === configId);
  const providerInfo = providers.find((item) => item.id === provider);
  const authTypes = providerInfo?.authTypes ?? (["api_key"] as ProviderAuthType[]);
  const isOpenAICompatible = provider === OPENAI_COMPATIBLE_PROVIDER;
  const canSave = Boolean(provider) && (!isOpenAICompatible || Boolean(baseUrl.trim()));
  const oauth = useProviderOAuth();

  const providerName = (id: string) => providers.find((item) => item.id === id)?.name ?? id;

  const open = (config?: ProviderConfig) => {
    setConfigId(config?.id ?? createClientId("provider"));
    setProvider(config?.provider ?? "");
    setAuthType(config?.authType ?? "api_key");
    setLabel(config?.label ?? "");
    setBaseUrl(config?.baseUrl ?? "");
    setApiKey("");
    setApi(config?.api ?? "openai-completions");
    oauth.reset();
  };

  const close = () => {
    setConfigId(undefined);
    oauth.reset();
  };

  const selectProvider = (nextProvider: string) => {
    const next = providers.find((item) => item.id === nextProvider);
    setProvider(nextProvider);
    setAuthType(next?.authTypes[0] ?? "api_key");
    setBaseUrl(defaultBaseUrlForProvider(nextProvider));
    oauth.reset();
  };

  const save = async ({ signIn = false } = {}) => {
    if (saving || !configId || !canSave) return;
    setSaving(true);
    try {
      await upsertProviderConfig({
        id: configId,
        userId: activeUserId,
        label: label.trim() || providerName(provider),
        provider,
        authType: authTypes.includes(authType) ? authType : "api_key",
        apiKey: authType === "api_key" && apiKey ? apiKey : undefined,
        baseUrl: baseUrl.trim() || defaultBaseUrlForProvider(provider) || undefined,
        api: isOpenAICompatible ? api : undefined,
        createdAt: selectedConfig?.createdAt ?? Date.now(),
        updatedAt: Date.now(),
      });
      setApiKey("");
      if (signIn) await oauth.start(configId);
      else close();
    } catch (error) {
      showError(i18n._("Unable to save provider"), error);
    } finally {
      setSaving(false);
    }
  };

  const remove = async (config: ProviderConfig) => {
    const relatedModels = modelRefs.filter((model) => model.providerConfigId === config.id);
    const confirmed = await confirmAction({
      title: i18n._("Delete {label}?", { label: config.label }),
      description: i18n._(
        "This also removes {length} model entries. Affected agents and sessions will fall back automatically.",
        { length: relatedModels.length },
      ),
      actionLabel: i18n._("Delete provider"),
    });
    if (!confirmed) return;
    try {
      await deleteProviderConfig(config.id);
      if (configId === config.id) close();
    } catch (error) {
      showError(i18n._("Unable to delete provider"), error);
    }
  };

  return {
    isOpen: configId !== undefined,
    configId,
    providers,
    providerName,
    selectedConfig,
    provider,
    providerInfo,
    authTypes,
    authType,
    setAuthType,
    label,
    setLabel,
    baseUrl,
    setBaseUrl,
    apiKey,
    setApiKey,
    api,
    setApi,
    isOpenAICompatible,
    canSave,
    saving,
    oauth,
    open,
    close,
    selectProvider,
    save,
    remove,
  };
}
