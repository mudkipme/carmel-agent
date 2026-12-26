import { i18n as globalI18n } from "@lingui/core";
import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { CheckIcon, SearchIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_MAX_TOKENS,
  DEFAULT_OLLAMA_BASE_URL,
  isCustomEndpointProvider,
  OLLAMA_PROVIDER,
  OPENAI_COMPATIBLE_PROVIDER,
  type ModelRef,
  type ProviderModelSummary,
} from "@carmel-agent/shared";
import { SectionHeader, SelectField } from "@/components/harness/form-primitives";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useAsyncAction } from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { clientHost } from "@/lib/client-host";
import { errorMessage } from "@/lib/errors";
import { createClientId } from "@/lib/id";
import { cn } from "@/lib/utils";
import { useHarnessStore } from "@/store/harness-store";
import { confirmRun } from "./actions";
import { FieldList, ResourceListRow } from "./FieldList";

function makeModelRef(
  provider: string,
  modelId: string,
  providerConfigId: string | undefined,
  s: ProviderModelSummary,
): ModelRef {
  return {
    id: createClientId("model"),
    ownerUserId: "",
    shared: false,
    label: s.name || modelId,
    provider,
    providerConfigId,
    modelId,
    api: s.api ?? (provider === OLLAMA_PROVIDER ? "openai-completions" : undefined),
    baseUrl: provider === OLLAMA_PROVIDER ? DEFAULT_OLLAMA_BASE_URL : undefined,
    contextWindow: s.contextWindow,
    maxTokens: s.maxTokens,
    reasoning: s.reasoning,
    input: s.input,
    thinkingLevelMap: s.thinkingLevelMap,
  };
}

const emptyDetails = { contextWindow: "", maxTokens: "", reasoning: false, imageInput: false };
const posInt = (s: string) => {
  const n = Number(s.trim());
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

export function ModelSettings() {
  const { i18n } = useLingui();
  const modelRefs = useHarnessStore((s) => s.modelRefs);
  const providerConfigs = useHarnessStore((s) => s.providerConfigs);
  const activeUserId = useHarnessStore((s) => s.activeUserId);
  const activeUser = useHarnessStore((s) => s.users.find((u) => u.id === s.activeUserId));
  const catalogProviders = useHarnessStore((s) => s.modelCatalog.providers);
  const { upsertUser, upsertModelRef, deleteModelRef } = useHarnessStore.getState();
  const providerName = (id: string) => catalogProviders.find((p) => p.id === id)?.name ?? id;

  const [status, setStatus] = useState<{ tone: "muted" | "destructive"; message: string } | null>(
    null,
  );
  const updateAction = useAsyncAction();
  const [draft, setDraft] = useState({
    providerConfigId: providerConfigs[0]?.id ?? "",
    modelId: "",
    ...emptyDetails,
  });
  const patch = (next: Partial<typeof draft>) => setDraft((cur) => ({ ...cur, ...next }));
  const [modelsState, setModelsState] = useState<{
    items: ProviderModelSummary[];
    error: string;
    loading: boolean;
  }>({ items: [], error: "", loading: false });

  const selectedConfig = providerConfigs.find((c) => c.id === draft.providerConfigId);
  const selectedConfigId = selectedConfig?.id;
  const provider = selectedConfig?.provider ?? catalogProviders[0]?.id ?? "openai";
  const isOpenAICompat = provider === OPENAI_COMPATIBLE_PROVIDER;
  const existingModel = modelRefs.find(
    (m) => m.providerConfigId === selectedConfigId && m.modelId === draft.modelId,
  );

  const fetchModels = (configId: string, refresh: boolean, isCancelled = () => false) => {
    setModelsState((cur) => ({ ...cur, loading: true, error: "" }));
    return api.listProviderModels(configId, refresh ? { refresh: true } : undefined).then(
      (items) => {
        if (isCancelled()) return;
        setModelsState({ items, error: "", loading: false });
        setDraft((cur) => ({ ...cur, modelId: cur.modelId || (items[0]?.id ?? "") }));
      },
      (error: unknown) => {
        if (!isCancelled())
          setModelsState({
            items: [],
            error: errorMessage(error, globalI18n._("Unable to load provider models")),
            loading: false,
          });
      },
    );
  };

  useEffect(() => {
    if (!selectedConfigId) return;
    let cancelled = false;
    void fetchModels(selectedConfigId, false, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [selectedConfigId]);

  const runUpdate = (saving: string, saved: string, fail: string, op: () => Promise<unknown>) =>
    void updateAction.run(async () => {
      setStatus({ tone: "muted", message: saving });
      try {
        await op();
        setStatus({ tone: "muted", message: saved });
      } catch (error) {
        setStatus({ tone: "destructive", message: errorMessage(error, fail) });
      }
    });

  const addModel = async () => {
    const id = draft.modelId.trim();
    if (existingModel || !id || !selectedConfig) return;
    const found = modelsState.items.find((m) => m.id === id);
    const summary: ProviderModelSummary = isOpenAICompat
      ? {
          id,
          name: found?.name ?? id,
          contextWindow: posInt(draft.contextWindow) ?? found?.contextWindow,
          maxTokens: posInt(draft.maxTokens),
          reasoning: draft.reasoning,
          input: draft.imageInput ? ["text", "image"] : ["text"],
        }
      : (found ?? {
          id,
          name: id,
          api: provider === OLLAMA_PROVIDER ? "openai-completions" : undefined,
          input: ["text"],
        });
    await upsertModelRef({
      ...makeModelRef(provider, id, selectedConfig.id, summary),
      ownerUserId: activeUserId,
    });
    patch(emptyDetails);
  };

  const removeModel = (model: ModelRef) =>
    confirmRun(
      [
        i18n._("Delete {label}?", { label: model.label }),
        i18n._("Agents and sessions using it will fall back to another available model."),
        i18n._("Delete model"),
      ],
      () => deleteModelRef(model.id),
      i18n._("Unable to delete model"),
    );

  const ctxPlaceholder = String(
    modelsState.items.find((m) => m.id === draft.modelId.trim())?.contextWindow ??
      DEFAULT_MODEL_CONTEXT_WINDOW,
  );

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <section className="grid min-w-0 gap-4">
        <SectionHeader
          title={i18n._("Fast task model")}
          description={i18n._(
            "Used for lightweight background tasks such as session title generation.",
          )}
        />
        <SelectField
          id="fast-task-model"
          label={<Trans>Model</Trans>}
          value={activeUser?.fastTaskModelRefId || "__session_model__"}
          disabled={updateAction.busy}
          triggerClassName="w-full"
          onValueChange={(value) =>
            activeUser &&
            runUpdate(
              i18n._("Saving fast task model..."),
              i18n._("Fast task model saved."),
              i18n._("Unable to save fast task model"),
              () =>
                upsertUser({
                  ...activeUser,
                  fastTaskModelRefId: value === "__session_model__" ? undefined : value,
                }),
            )
          }
          options={[
            { value: "__session_model__", label: <Trans>Use current session model</Trans> },
            ...modelRefs.map((m) => ({
              value: m.id,
              label: `${m.label}${m.shared ? " · shared" : ""}`,
            })),
          ]}
        />
      </section>

      <section className="grid min-w-0 gap-4 border-t pt-6">
        <SectionHeader title={i18n._("Model management")} />
        <div className="grid gap-2">
          {modelRefs.map((m) => {
            const config = providerConfigs.find((c) => c.id === m.providerConfigId);
            const owned = m.ownerUserId === activeUserId;
            return (
              <ResourceListRow
                key={m.id}
                className="flex-col gap-3 rounded-xl bg-card p-4 sm:flex-row"
                title={
                  <span className="flex items-center gap-2 truncate">
                    <span className="truncate font-medium">{m.label}</span>
                    {m.shared ? (
                      <Badge variant="secondary">
                        <Trans>shared</Trans>
                      </Badge>
                    ) : null}
                  </span>
                }
                subtitle={`${config?.label ?? (owned ? m.provider : i18n._("Shared provider"))} · ${m.modelId}`}
                actions={
                  owned && !clientHost.singleUser ? (
                    <Button
                      type="button"
                      variant={m.shared ? "secondary" : "outline"}
                      size="sm"
                      disabled={updateAction.busy}
                      onClick={() =>
                        runUpdate(
                          i18n._("Saving model sharing..."),
                          i18n._("Model sharing saved."),
                          i18n._("Unable to save model sharing"),
                          () => upsertModelRef({ ...m, shared: !m.shared }),
                        )
                      }
                    >
                      {m.shared ? i18n._("Shared") : i18n._("Share")}
                    </Button>
                  ) : null
                }
                onDelete={owned ? () => void removeModel(m) : undefined}
                deleteTitle={i18n._("Delete model")}
              />
            );
          })}
        </div>
        {status ? (
          <p
            className={cn(
              "text-sm",
              status.tone === "destructive" ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {status.message}
          </p>
        ) : null}
      </section>

      <section className="grid min-w-0 gap-4 border-t pt-6">
        <SectionHeader title={i18n._("Add model")} />
        {providerConfigs.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {activeUser?.role === "admin" ? (
              <Trans>
                Add a provider in{" "}
                <Link to="/settings/providers" className="text-foreground underline">
                  Providers
                </Link>{" "}
                first.
              </Trans>
            ) : (
              <Trans>No providers are set up yet. Ask an administrator to add one.</Trans>
            )}
          </p>
        ) : (
          <div className="grid gap-3">
            <Select
              value={draft.providerConfigId}
              onValueChange={(providerConfigId) => {
                setModelsState({ items: [], error: "", loading: false });
                setDraft({ providerConfigId, modelId: "", ...emptyDetails });
              }}
            >
              <SelectTrigger aria-label={i18n._("Model provider")} className="w-full">
                <SelectValue placeholder={i18n._("Choose a provider")} />
              </SelectTrigger>
              <SelectContent className="max-w-[calc(100vw-2rem)]">
                <SelectGroup>
                  {providerConfigs.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.label === providerName(c.provider)
                        ? c.label
                        : `${c.label} · ${providerName(c.provider)}`}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <ModelPicker
              key={draft.providerConfigId}
              models={modelsState.items}
              value={draft.modelId}
              onValueChange={(modelId) => patch({ modelId })}
            />
            {isCustomEndpointProvider(provider) ? (
              <FieldList
                bare
                state={[draft, patch]}
                fields={[
                  {
                    id: "custom-model-id",
                    name: "modelId",
                    label: <Trans>Model ID</Trans>,
                    placeholder: isOpenAICompat ? undefined : "llama3.2:latest",
                  },
                ]}
              />
            ) : null}
            {isOpenAICompat ? (
              <div className="grid gap-3">
                <FieldList
                  className="grid gap-3 sm:grid-cols-2"
                  state={[draft, patch]}
                  fields={[
                    {
                      id: "custom-model-context-window",
                      name: "contextWindow",
                      label: <Trans>Context window</Trans>,
                      type: "number",
                      min: 1,
                      inputMode: "numeric",
                      placeholder: ctxPlaceholder,
                    },
                    {
                      id: "custom-model-max-tokens",
                      name: "maxTokens",
                      label: <Trans>Max output tokens</Trans>,
                      type: "number",
                      min: 1,
                      inputMode: "numeric",
                      placeholder: String(DEFAULT_MODEL_MAX_TOKENS),
                    },
                  ]}
                />
                <div className="flex flex-wrap gap-x-6 gap-y-3">
                  {(
                    [
                      ["custom-model-reasoning", "reasoning", <Trans key="r">Reasoning</Trans>],
                      [
                        "custom-model-image-input",
                        "imageInput",
                        <Trans key="i">Image input</Trans>,
                      ],
                    ] as const
                  ).map(([id, key, label]) => (
                    <Field key={id} orientation="horizontal" className="w-auto">
                      <Checkbox
                        id={id}
                        checked={draft[key]}
                        onCheckedChange={(checked) => patch({ [key]: checked === true })}
                      />
                      <FieldLabel htmlFor={id} className="font-normal">
                        {label}
                      </FieldLabel>
                    </Field>
                  ))}
                </div>
              </div>
            ) : null}
            <Button
              type="button"
              variant="outline"
              className="justify-self-start"
              onClick={() => selectedConfig && void fetchModels(selectedConfig.id, true)}
              disabled={modelsState.loading || !selectedConfig}
            >
              {modelsState.loading ? i18n._("Refreshing...") : i18n._("Refresh models")}
            </Button>
            {modelsState.error ? (
              <p className="text-xs text-destructive">{modelsState.error}</p>
            ) : null}
            <Button
              className="justify-self-start"
              onClick={() => void addModel()}
              disabled={!draft.modelId.trim() || !selectedConfig}
            >
              {existingModel ? i18n._("Already configured") : i18n._("Add model")}
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}

function ModelPicker({
  models,
  value,
  onValueChange,
}: {
  models: ProviderModelSummary[];
  value: string;
  onValueChange: (value: string) => void;
}) {
  const { i18n } = useLingui();
  const [query, setQuery] = useState("");
  const selected = models.find((m) => m.id === value);
  const q = query.trim().toLowerCase();
  const visible = q
    ? models.filter((m) => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q))
    : models;

  return (
    <div className="grid min-w-0 gap-2">
      <div className="rounded-md border bg-background">
        <div className="flex h-9 min-w-0 items-center gap-2 border-b px-3">
          <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={i18n._("Search models")}
            placeholder={i18n._("Search {length} models...", { length: models.length })}
            className="h-8 border-0 px-0 shadow-none focus-visible:ring-0"
          />
        </div>
        <div className="max-h-56 overflow-y-auto p-1">
          {visible.length ? (
            visible.map((m) => (
              <button
                key={m.id}
                type="button"
                aria-pressed={m.id === value}
                className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                onClick={() => onValueChange(m.id)}
              >
                <CheckIcon className={m.id === value ? "size-4 opacity-100" : "size-4 opacity-0"} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{m.name}</span>
                  <span className="block truncate text-xs text-muted-foreground">{m.id}</span>
                </span>
              </button>
            ))
          ) : (
            <div className="px-2 py-6 text-center text-sm text-muted-foreground">
              <Trans>No models found.</Trans>
            </div>
          )}
        </div>
      </div>
      {selected ? (
        <p className="truncate text-xs text-muted-foreground">
          <Trans>
            Selected: {selected.name} · {selected.id}
          </Trans>
        </p>
      ) : null}
    </div>
  );
}
