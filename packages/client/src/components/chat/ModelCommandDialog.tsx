import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { CheckIcon } from "lucide-react";
import type { ModelRef, ProviderConfig } from "@carmel-agent/shared";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";

export function ModelCommandDialog({
  open,
  onOpenChange,
  modelRefs,
  providerConfigs,
  selectedModelRefId,
  onSelect,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  modelRefs: ModelRef[];
  providerConfigs: ProviderConfig[];
  selectedModelRefId: string;
  onSelect: (modelRef: ModelRef) => void;
}) {
  const { i18n } = useLingui();
  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title={i18n._("Select model")}
      description={i18n._("Select one of the models configured in settings.")}
      className="w-[calc(100vw-1.5rem)] max-w-md sm:max-w-lg"
    >
      <CommandInput placeholder={i18n._("Search configured models...")} />
      <CommandList>
        <CommandEmpty>
          <Trans>No configured models found.</Trans>
        </CommandEmpty>
        <CommandGroup heading={i18n._("Models")}>
          {modelRefs.map((m) => {
            const providerLabel =
              providerConfigs.find((p) => p.id === m.providerConfigId)?.label ?? m.provider;
            return (
              <CommandItem
                key={m.id}
                value={`${m.label} ${providerLabel} ${m.modelId}`}
                className="min-w-0"
                onSelect={() => onSelect(m)}
              >
                <CheckIcon className={m.id === selectedModelRefId ? "opacity-100" : "opacity-0"} />
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{m.label}</span>
                  <span className="truncate text-xs text-muted-foreground">
                    {providerLabel} · {m.modelId}
                  </span>
                </div>
              </CommandItem>
            );
          })}
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
