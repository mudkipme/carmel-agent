import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { CheckIcon, Trash2Icon } from "lucide-react";
import { useId, type ReactNode } from "react";
import type {
  AgentConfig,
  AgentConversationMode,
  AgentMount,
  AgentThinkingLevel,
  ModelRef,
  ProviderConfig,
} from "@carmel-agent/shared";
import { ActionBtn } from "@/components/chat/ui-kit";
import { FormField, SectionHeader, SelectField } from "@/components/harness/form-primitives";
import { FieldList } from "@/components/harness/settings/FieldList";
import { FieldGroup, FieldLegend, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { agentColor, agentColorOptions, agentIconOptions } from "@/lib/agent-appearance";
import { api } from "@/lib/api";
import { thinkingLevelLabel } from "@/lib/labels";
import { useHarnessStore } from "@/store/harness-store";
import { AgentAvatar } from "../shell/AgentAvatar";

const defaultFolder = "__default__";
const mountTarget = (m: AgentMount) =>
  (m.target?.trim() || m.source.trim()).replace(/\/+$/, "") || "/";

export function AgentGeneralSettings({
  draft,
  modelRefs,
  providerConfigs,
  thinkingLevels,
  selectedThinkingLevel,
  onChange,
  onSelectModel,
  onDelete,
}: {
  draft: AgentConfig;
  modelRefs: ModelRef[];
  providerConfigs: ProviderConfig[];
  thinkingLevels: AgentThinkingLevel[];
  selectedThinkingLevel: AgentThinkingLevel;
  onChange: (patch: Partial<AgentConfig>) => void;
  onSelectModel: (modelRefId: string) => void;
  onDelete: () => void;
}) {
  const { i18n } = useLingui();
  const id = useId();
  const pickers: Array<{
    key: string;
    legend: ReactNode;
    aria: string;
    value: string;
    options: readonly { value: string; label: string }[];
    onPick: (v: string) => void;
    render: (v: string) => ReactNode;
  }> = [
    {
      key: "icon",
      legend: <Trans>Icon</Trans>,
      aria: i18n._("Agent icon"),
      value: draft.icon ?? "bot",
      options: agentIconOptions,
      onPick: (icon) => onChange({ icon: icon as AgentConfig["icon"] }),
      render: (icon) => (
        <AgentAvatar agent={{ ...draft, icon: icon as AgentConfig["icon"] }} className="size-7" />
      ),
    },
    {
      key: "color",
      legend: <Trans>Color</Trans>,
      aria: i18n._("Agent color"),
      value: agentColor(draft),
      options: agentColorOptions,
      onPick: (color) => onChange({ color: color as AgentConfig["color"] }),
      render: (color) => (
        <span
          aria-hidden
          className="flex size-6 items-center justify-center rounded-full"
          style={{ backgroundColor: `var(--color-${color})`, color: "var(--background)" }}
        >
          {agentColor(draft) === color ? <CheckIcon /> : null}
        </span>
      ),
    },
  ];

  return (
    <div className="grid gap-6">
      <section className="grid gap-4">
        <FieldList
          className="gap-4"
          state={[draft, onChange]}
          fields={[
            <div key="name-row" className="flex items-end gap-3">
              <AgentAvatar agent={draft} className="size-12 rounded-xl" />
              <FormField htmlFor={`${id}-name`} label={<Trans>Name</Trans>}>
                <Input
                  id={`${id}-name`}
                  value={draft.name}
                  onChange={(e) => onChange({ name: e.target.value })}
                />
              </FormField>
            </div>,
            <FieldGroup key="appearance" className="flex-row flex-wrap gap-4 sm:gap-6">
              {pickers.map((p) => (
                <FieldSet key={p.key} className="w-auto gap-2">
                  <FieldLegend variant="label">{p.legend}</FieldLegend>
                  <ToggleGroup
                    type="single"
                    spacing={1}
                    value={p.value}
                    aria-label={p.aria}
                    className="grid grid-cols-6"
                    onValueChange={(v) => {
                      const m = p.options.find((o) => o.value === v);
                      if (m) p.onPick(m.value);
                    }}
                  >
                    {p.options.map((o) => (
                      <ToggleGroupItem
                        key={o.value}
                        value={o.value}
                        aria-label={i18n._(o.label)}
                        title={i18n._(o.label)}
                        className="size-10 p-0"
                      >
                        {p.render(o.value)}
                      </ToggleGroupItem>
                    ))}
                  </ToggleGroup>
                </FieldSet>
              ))}
            </FieldGroup>,
            { id: `${id}-description`, name: "description", label: <Trans>Description</Trans> },
            <WorkingFolderField
              key="folder"
              id={`${id}-working-folder`}
              environmentId={draft.environmentId}
              workingDir={draft.workingDir}
              onChange={(workingDir) => onChange({ workingDir })}
            />,
            {
              as: "select",
              id: `${id}-default-model`,
              name: "defaultModelRefId",
              label: <Trans>Default model</Trans>,
              triggerClassName: "w-full",
              onChange: onSelectModel as (v: never) => void,
              options: modelRefs.map((m) => ({
                value: m.id,
                label: `${m.label} · ${providerConfigs.find((p) => p.id === m.providerConfigId)?.label ?? m.provider}`,
              })),
            },
            {
              as: "select",
              id: `${id}-default-thinking`,
              label: <Trans>Default thinking</Trans>,
              value: selectedThinkingLevel,
              triggerClassName: "w-full",
              onChange: ((l: string) =>
                onChange({ defaultThinkingLevel: l as AgentThinkingLevel })) as (v: never) => void,
              options: thinkingLevels.map((l) => ({ value: l, label: thinkingLevelLabel(l) })),
            },
            {
              as: "select",
              id: `${id}-conversation-mode`,
              label: <Trans>Conversation mode</Trans>,
              value: draft.conversationMode ?? "home",
              triggerClassName: "w-full",
              onChange: ((mode: string) =>
                onChange({ conversationMode: mode as AgentConversationMode })) as (
                v: never,
              ) => void,
              options: [
                { value: "home", label: i18n._("Home first") },
                { value: "sessions", label: i18n._("Sessions first") },
                { value: "sessions_only", label: i18n._("Sessions only") },
              ],
            },
            {
              as: "textarea",
              id: `${id}-system-prompt`,
              name: "systemPrompt",
              label: <Trans>System prompt</Trans>,
            },
            { as: "toggle", name: "shared", label: i18n._("Shared") },
          ]}
        />
      </section>
      <section className="grid gap-4 border-t pt-6">
        <SectionHeader
          title={i18n._("Danger zone")}
          description={i18n._("Deleting an agent also deletes sessions that belong to it.")}
        />
        <div>
          <ActionBtn
            variant="destructive"
            size="default"
            icon={Trash2Icon}
            label={<Trans>Delete agent</Trans>}
            onClick={onDelete}
          />
        </div>
      </section>
    </div>
  );
}

function WorkingFolderField({
  id,
  environmentId,
  workingDir,
  onChange,
}: {
  id: string;
  environmentId: string;
  workingDir: string;
  onChange: (v: string) => void;
}) {
  const { i18n } = useLingui();
  const activeUserId = useHarnessStore((s) => s.activeUserId);
  const environments = useRemoteResource({
    key: `environments:${activeUserId}`,
    load: (s) => api.listEnvironments(s),
    topics: ["workspace"],
  });
  const targets = (environments.data?.find((e) => e.id === environmentId)?.mounts ?? [])
    .map(mountTarget)
    .filter((t) => t !== "/");
  if (!targets.length && !workingDir) return null;
  const mount = [...targets]
    .sort((a, b) => b.length - a.length)
    .find((t) => workingDir === t || workingDir.startsWith(`${t}/`));
  return (
    <FormField htmlFor={id} label={<Trans>Working folder</Trans>}>
      <div className="grid gap-2">
        <SelectField
          id={id}
          value={mount ?? defaultFolder}
          triggerClassName="w-full"
          onValueChange={(v) => onChange(v === defaultFolder ? "" : v)}
          options={[
            { value: defaultFolder, label: <Trans>Default folder</Trans> },
            ...targets.map((t) => ({ value: t, label: t })),
          ]}
        />
        {mount ? (
          <Input
            aria-label={i18n._("Subfolder")}
            value={workingDir.slice(mount.length + 1)}
            placeholder={i18n._("Subfolder")}
            onChange={(e) => {
              const p = e.target.value.replace(/^\/+/, "");
              onChange(p ? `${mount}/${p}` : mount);
            }}
          />
        ) : null}
      </div>
    </FormField>
  );
}
