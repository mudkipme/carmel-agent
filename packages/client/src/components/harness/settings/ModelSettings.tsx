import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { CheckIcon, SearchIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { SectionHeader } from "@/components/harness/form-primitives";
import { Field, FieldLabel } from "@/components/ui/field";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useModelManagement } from "@/hooks/use-model-management";
import { cn } from "@/lib/utils";
import { useHarnessStore } from "@/store/harness-store";
import type { ModelRef, ProviderConfig, ProviderModelSummary } from "@carmel-agent/shared";

export function ModelSettings({
  modelRefs,
  providerConfigs,
  fastTaskModelRefId,
  onFastTaskModelChange,
  onModelChange,
  updating,
  status,
}: {
  modelRefs: ModelRef[];
  providerConfigs: ProviderConfig[];
  fastTaskModelRefId: string;
  onFastTaskModelChange: (modelRefId: string) => void;
  onModelChange: (model: ModelRef) => void;
  updating: boolean;
  status: { tone: "muted" | "destructive"; message: string } | null;
}) {
  const { i18n } = useLingui();
  const activeUserId = useHarnessStore((state) => state.activeUserId);
  const isAdmin = useHarnessStore(
    (state) => state.users.find((item) => item.id === state.activeUserId)?.role === "admin",
  );
  const catalogProviders = useHarnessStore((state) => state.modelCatalog.providers);
  const providerName = (id: string) => catalogProviders.find((item) => item.id === id)?.name ?? id;
  const management = useModelManagement(modelRefs, providerConfigs);

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <section className="grid min-w-0 gap-4">
        <SectionHeader
          title={i18n._("Fast task model")}
          description={i18n._(
            "Used for lightweight background tasks such as session title generation.",
          )}
        />
        <Field>
          <FieldLabel htmlFor="fast-task-model">
            <Trans>Model</Trans>
          </FieldLabel>
          <Select
            value={fastTaskModelRefId || "__session_model__"}
            disabled={updating}
            onValueChange={(value) =>
              onFastTaskModelChange(value === "__session_model__" ? "" : value)
            }
          >
            <SelectTrigger id="fast-task-model" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="max-w-[calc(100vw-2rem)]">
              <SelectGroup>
                <SelectItem value="__session_model__">
                  <Trans>Use current session model</Trans>
                </SelectItem>
                {modelRefs.map((model) => (
                  <SelectItem key={model.id} value={model.id}>
                    {model.label}
                    {model.shared ? " · shared" : ""}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
      </section>

      <section className="grid min-w-0 gap-4 border-t pt-6">
        <SectionHeader title={i18n._("Model management")} />
        <div className="grid gap-2">
          {modelRefs.map((model) => {
            const providerConfig = providerConfigs.find(
              (item) => item.id === model.providerConfigId,
            );
            const owned = model.ownerUserId === activeUserId;
            return (
              <div
                key={model.id}
                className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 truncate">
                    <span className="truncate text-sm font-medium">{model.label}</span>
                    {model.shared ? (
                      <Badge variant="secondary">
                        <Trans>shared</Trans>
                      </Badge>
                    ) : null}
                  </div>
                  <p className="mt-1 truncate text-xs text-muted-foreground">
                    {providerConfig?.label ?? (owned ? model.provider : i18n._("Shared provider"))}{" "}
                    · {model.modelId}
                  </p>
                </div>
                {owned ? (
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                    <Button
                      type="button"
                      variant={model.shared ? "secondary" : "outline"}
                      size="sm"
                      disabled={updating}
                      onClick={() => onModelChange({ ...model, shared: !model.shared })}
                    >
                      {model.shared ? i18n._("Shared") : i18n._("Share")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => void management.removeModel(model)}
                      title={i18n._("Delete model")}
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                ) : null}
              </div>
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
            {isAdmin ? (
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
              value={management.providerConfigId}
              disabled={providerConfigs.length === 0}
              onValueChange={management.selectProviderConfig}
            >
              <SelectTrigger aria-label={i18n._("Model provider")} className="w-full">
                <SelectValue placeholder={i18n._("Choose a provider")} />
              </SelectTrigger>
              <SelectContent className="max-w-[calc(100vw-2rem)]">
                <SelectGroup>
                  {providerConfigs.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {item.label === providerName(item.provider)
                        ? item.label
                        : `${item.label} · ${providerName(item.provider)}`}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <ModelPicker
              key={management.providerConfigId}
              models={management.providerModels}
              value={management.modelId}
              onValueChange={management.setModelId}
            />
            {management.acceptsAnyModelId ? (
              <Field>
                <FieldLabel htmlFor="custom-model-id">
                  <Trans>Model ID</Trans>
                </FieldLabel>
                <Input
                  id="custom-model-id"
                  value={management.modelId}
                  placeholder={management.isOpenAICompatible ? undefined : "llama3.2:latest"}
                  onChange={(event) => management.setModelId(event.target.value)}
                />
              </Field>
            ) : null}
            {management.isOpenAICompatible ? (
              <CustomModelDetails details={management.modelDetails} />
            ) : null}
            <Button
              type="button"
              variant="outline"
              className="justify-self-start"
              onClick={() => void management.loadProviderModels()}
              disabled={management.loadingProviderModels || !management.selectedProviderConfig}
            >
              {management.loadingProviderModels
                ? i18n._("Refreshing...")
                : i18n._("Refresh models")}
            </Button>
            {management.providerModelsError ? (
              <p className="text-xs text-destructive">{management.providerModelsError}</p>
            ) : null}
            <Button
              className="justify-self-start"
              onClick={() => void management.addModel()}
              disabled={!management.modelId.trim() || !management.selectedProviderConfig}
            >
              {management.existingModel ? i18n._("Already configured") : i18n._("Add model")}
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}

function CustomModelDetails({
  details,
}: {
  details: ReturnType<typeof useModelManagement>["modelDetails"];
}) {
  return (
    <div className="grid gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="custom-model-context-window">
            <Trans>Context window</Trans>
          </FieldLabel>
          <Input
            id="custom-model-context-window"
            type="number"
            min={1}
            inputMode="numeric"
            value={details.contextWindow}
            placeholder={details.contextWindowPlaceholder}
            onChange={(event) => details.setContextWindow(event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="custom-model-max-tokens">
            <Trans>Max output tokens</Trans>
          </FieldLabel>
          <Input
            id="custom-model-max-tokens"
            type="number"
            min={1}
            inputMode="numeric"
            value={details.maxTokens}
            placeholder={details.maxTokensPlaceholder}
            onChange={(event) => details.setMaxTokens(event.target.value)}
          />
        </Field>
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-3">
        <Field orientation="horizontal" className="w-auto">
          <Checkbox
            id="custom-model-reasoning"
            checked={details.reasoning}
            onCheckedChange={(checked) => details.setReasoning(checked === true)}
          />
          <FieldLabel htmlFor="custom-model-reasoning" className="font-normal">
            <Trans>Reasoning</Trans>
          </FieldLabel>
        </Field>
        <Field orientation="horizontal" className="w-auto">
          <Checkbox
            id="custom-model-image-input"
            checked={details.imageInput}
            onCheckedChange={(checked) => details.setImageInput(checked === true)}
          />
          <FieldLabel htmlFor="custom-model-image-input" className="font-normal">
            <Trans>Image input</Trans>
          </FieldLabel>
        </Field>
      </div>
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
  const selectedModel = models.find((model) => model.id === value);
  const normalizedQuery = query.trim().toLowerCase();
  const visibleModels = normalizedQuery
    ? models.filter(
        (model) =>
          model.name.toLowerCase().includes(normalizedQuery) ||
          model.id.toLowerCase().includes(normalizedQuery),
      )
    : models;

  return (
    <div className="grid min-w-0 gap-2">
      <div className="rounded-md border bg-background">
        <div className="flex h-9 min-w-0 items-center gap-2 border-b px-3">
          <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label={i18n._("Search models")}
            placeholder={i18n._("Search {length} models...", { length: models.length })}
            className="h-8 border-0 px-0 shadow-none focus-visible:ring-0"
          />
        </div>
        <div className="max-h-56 overflow-y-auto p-1">
          {visibleModels.length > 0 ? (
            visibleModels.map((model) => (
              <button
                key={model.id}
                type="button"
                aria-pressed={model.id === value}
                className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                onClick={() => onValueChange(model.id)}
              >
                <CheckIcon
                  className={model.id === value ? "size-4 opacity-100" : "size-4 opacity-0"}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{model.name}</span>
                  <span className="block truncate text-xs text-muted-foreground">{model.id}</span>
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
      {selectedModel ? (
        <p className="truncate text-xs text-muted-foreground">
          <Trans>
            Selected: {selectedModel.name} · {selectedModel.id}
          </Trans>
        </p>
      ) : null}
    </div>
  );
}
