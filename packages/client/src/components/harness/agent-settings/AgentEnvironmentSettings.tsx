import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { FileInputIcon, KeyRoundIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import {
  agentSecretNameError,
  type AgentConfig,
  type AgentMount,
  type Environment,
  type EnvironmentCommand,
} from "@carmel-agent/shared";
import { ActionBtn, IconBtn } from "@/components/chat/ui-kit";
import { FormField, SectionHeader, ToggleRow } from "@/components/harness/form-primitives";
import { confirmRun, useRefreshAction } from "@/components/harness/settings/actions";
import {
  FieldList,
  FormActions,
  ResourceListRow,
  ResourceListSection,
} from "@/components/harness/settings/FieldList";
import { Button } from "@/components/ui/button";
import { FieldGroup, FieldLegend, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useAsyncAction } from "@/hooks/use-ui-helpers";
import { confirmAction } from "@/lib/action-dialogs";
import { api } from "@/lib/api";
import { errorMessage, showError } from "@/lib/errors";
import { useHarnessStore } from "@/store/harness-store";

const newEnvironment = "__new__";

export function AgentEnvironmentSettings({
  agent,
  canConfigureHostPaths,
  onMove,
}: {
  agent: AgentConfig;
  canConfigureHostPaths: boolean;
  onMove: (environmentId: string) => Promise<void>;
}) {
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const activeUserId = useHarnessStore((s) => s.activeUserId);
  const agents = useHarnessStore((s) => s.agents);
  const modelRefs = useHarnessStore((s) => s.modelRefs);
  const { createAgent } = useHarnessStore.getState();
  const environments = useRemoteResource({
    key: `environments:${activeUserId}`,
    load: (s) => api.listEnvironments(s),
    topics: ["workspace"],
  });
  const moveAction = useAsyncAction();
  const environment = environments.data?.find((e) => e.id === agent.environmentId);
  const others = environment?.agents.filter((a) => a.id !== agent.id) ?? [];
  const shared = agents.some((a) => a.environmentId === agent.environmentId && a.shared);

  const move = async (target: string) => {
    if (target === agent.environmentId || !environment) return;
    const dest = environments.data?.find((e) => e.id === target);
    if (
      !(await confirmAction({
        title: dest
          ? i18n._("Move {agent} to {environment}?", { agent: agent.name, environment: dest.name })
          : i18n._("Give {agent} a new environment?", { agent: agent.name }),
        description:
          others.length === 0
            ? i18n._(
                "No other agent uses {environment}, so it is deleted with its secrets. Its workspace files stay on the server.",
                { environment: environment.name },
              )
            : i18n._(
                "Conversations keep their history, but the agent's files stay in this environment.",
              ),
        actionLabel: dest ? i18n._("Move agent") : i18n._("Create environment"),
      }))
    )
      return;
    await moveAction.run(async () => {
      let created: Environment | undefined;
      try {
        if (!dest)
          created = await api.createEnvironment({ name: agent.name, mounts: [], network: false });
        await onMove(created?.id ?? target);
        await environments.refresh();
      } catch (error) {
        if (created) await api.deleteEnvironment(created.id).catch(() => undefined);
        showError(i18n._("Unable to move agent"), error);
      }
    });
  };

  const createSibling = async () => {
    try {
      const sibling = await createAgent({
        name: i18n._("Agent {number}", { number: agents.length + 1 }),
        defaultModelRefId: agent.defaultModelRefId ?? modelRefs[0]?.id,
        environmentId: agent.environmentId,
      });
      navigate(`/agents/${sibling.id}/settings/general`);
    } catch (error) {
      showError(i18n._("Unable to create agent"), error);
    }
  };

  if (environments.error) return <p className="text-sm text-destructive">{environments.error}</p>;
  if (!environment)
    return (
      <p className="text-sm text-muted-foreground">
        <Trans>Loading environment...</Trans>
      </p>
    );

  return (
    <div className="grid gap-6">
      <section className="grid gap-3">
        <FormField htmlFor="agent-environment" label={<Trans>Environment</Trans>}>
          <Select value={agent.environmentId} onValueChange={(v) => void move(v)}>
            <SelectTrigger id="agent-environment" className="w-full" disabled={moveAction.busy}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {environments.data!.map((e) => (
                  <SelectItem key={e.id} value={e.id}>
                    {e.name}
                  </SelectItem>
                ))}
              </SelectGroup>
              <SelectSeparator />
              <SelectGroup>
                <SelectItem value={newEnvironment}>
                  <Trans>New environment</Trans>
                </SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
        </FormField>
        {others.length > 0 ? (
          <p className="text-sm text-muted-foreground">
            <Trans>
              Shared with {others.map((a) => a.name).join(", ")}. Changes here apply to them too.
            </Trans>
          </p>
        ) : null}
        <div>
          <ActionBtn
            variant="outline"
            icon={PlusIcon}
            label={<Trans>New agent in this environment</Trans>}
            onClick={() => void createSibling()}
          />
        </div>
      </section>
      <EnvironmentForm
        key={`${environment.id}:${environment.updatedAt}`}
        environment={environment}
        canConfigureHostPaths={canConfigureHostPaths}
        onSaved={() => void environments.refresh()}
      />
      <section className="grid gap-4 border-t pt-6">
        <SectionHeader title={i18n._("Secrets")} />
        <EnvironmentSecretsSettings
          key={environment.id}
          environmentId={environment.id}
          agentId={agent.id}
          shared={shared}
        />
      </section>
    </div>
  );
}

function EnvironmentForm({
  environment,
  canConfigureHostPaths,
  onSaved,
}: {
  environment: Environment;
  canConfigureHostPaths: boolean;
  onSaved: () => void;
}) {
  const { i18n } = useLingui();
  const fieldId = useId();
  const initial: EnvironmentCommand = {
    name: environment.name,
    mounts: environment.mounts,
    network: environment.network,
  };
  const [draft, setDraft] = useState(initial);
  const patch = (next: Partial<EnvironmentCommand>) => setDraft((cur) => ({ ...cur, ...next }));
  const [message, setMessage] = useState<string>();
  const saveAction = useAsyncAction();
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  useEffect(() => {
    if (dirty) setMessage(undefined);
  }, [dirty]);
  const updateMount = (index: number, next: Partial<AgentMount>) =>
    patch({ mounts: draft.mounts.map((m, i) => (i === index ? { ...m, ...next } : m)) });

  const save = () =>
    void saveAction.run(async () => {
      try {
        await api.updateEnvironment(environment.id, draft);
        setMessage(i18n._("Environment saved."));
        onSaved();
      } catch (err) {
        throw new Error(errorMessage(err, i18n._("Unable to save environment")));
      }
    });

  return (
    <section className="grid gap-4 border-t pt-6">
      <FieldList
        className="gap-4"
        state={[draft, patch]}
        fields={[
          { id: `${fieldId}-name`, name: "name", label: <Trans>Name</Trans> },
          canConfigureHostPaths && (
            <FieldSet key="mounts">
              <FieldLegend variant="label">
                <Trans>Extra runner mounts</Trans>
              </FieldLegend>
              <div className="grid gap-2">
                <p className="text-xs text-muted-foreground">
                  <Trans>
                    Host directories mounted into the bash sandbox in addition to the workspace.
                    Source is a path on the host.
                  </Trans>
                </p>
                {draft.mounts.map((mount, i) => (
                  <FieldSet key={i} className="rounded-md border p-2">
                    <FieldLegend variant="label">
                      <Trans>Mount {i + 1}</Trans>
                    </FieldLegend>
                    <FieldGroup>
                      <FormField
                        htmlFor={`${fieldId}-mount-${i}-source`}
                        label={<Trans>Host path</Trans>}
                      >
                        <div className="flex items-center gap-2">
                          <Input
                            id={`${fieldId}-mount-${i}-source`}
                            value={mount.source}
                            placeholder="/host/path"
                            onChange={(e) => updateMount(i, { source: e.target.value })}
                          />
                          <IconBtn
                            icon={Trash2Icon}
                            iconClass="size-4"
                            size="icon"
                            label={i18n._("Remove mount")}
                            onClick={() =>
                              patch({ mounts: draft.mounts.filter((_, at) => at !== i) })
                            }
                          />
                        </div>
                      </FormField>
                      <FormField
                        htmlFor={`${fieldId}-mount-${i}-target`}
                        label={<Trans>Container path</Trans>}
                      >
                        <Input
                          id={`${fieldId}-mount-${i}-target`}
                          value={mount.target ?? ""}
                          placeholder={i18n._("Container path (defaults to source)")}
                          onChange={(e) => updateMount(i, { target: e.target.value })}
                        />
                      </FormField>
                      <ToggleRow
                        label={i18n._("Read only")}
                        checked={mount.readOnly ?? false}
                        onCheckedChange={(readOnly) => updateMount(i, { readOnly })}
                      />
                    </FieldGroup>
                  </FieldSet>
                ))}
                <ActionBtn
                  variant="outline"
                  className="justify-self-start"
                  icon={PlusIcon}
                  label={<Trans>Add mount</Trans>}
                  onClick={() =>
                    patch({
                      mounts: [...draft.mounts, { source: "", target: "", readOnly: false }],
                    })
                  }
                />
              </div>
            </FieldSet>
          ),
          { as: "toggle", name: "network", label: i18n._("Sandbox network access") },
        ]}
      />
      <div className="flex flex-wrap items-center justify-end gap-3">
        {saveAction.error ? <p className="text-sm text-destructive">{saveAction.error}</p> : null}
        {message ? <p className="text-sm text-muted-foreground">{message}</p> : null}
        <Button onClick={save} disabled={saveAction.busy || !dirty}>
          {saveAction.busy ? i18n._("Saving...") : i18n._("Save environment")}
        </Button>
      </div>
    </section>
  );
}

function EnvironmentSecretsSettings({
  environmentId,
  agentId,
  shared,
}: {
  environmentId: string;
  agentId: string;
  shared: boolean;
}) {
  const { i18n } = useLingui();
  const resource = useRemoteResource({
    key: `env-secrets:${environmentId}:${agentId}`,
    load: async () => {
      const [secrets, dotEnv] = await Promise.all([
        api.listEnvironmentSecrets(environmentId),
        api.environmentWorkspaceDotEnvStatus(environmentId, agentId),
      ]);
      return { secrets, canImportEnv: dotEnv.available };
    },
  });
  const { busy, error, setError, act } = useRefreshAction(resource.refresh);
  const [draft, setDraft] = useState<{ name: string; value: string }>();

  const saveDraft = async () => {
    if (!draft) return;
    const name = draft.name.trim();
    const nameError = agentSecretNameError(name);
    if (nameError) return setError(nameError);
    if (!draft.value) return setError(i18n._("A secret value is required."));
    if (
      resource.data?.secrets.some((s) => s.name === name) &&
      !(await confirmAction({
        title: i18n._("Replace {name}?", { name }),
        description: i18n._("The current value is overwritten and cannot be recovered."),
        actionLabel: i18n._("Replace secret"),
      }))
    )
      return;
    if (
      await act(async () => {
        await api.writeEnvironmentSecret(environmentId, name, draft.value);
        return true;
      }, i18n._("Unable to save secret"))
    )
      setDraft(undefined);
  };

  const importEnv = async () => {
    const res = await act(
      () => api.importEnvironmentWorkspaceDotEnv(environmentId, agentId),
      i18n._("Unable to import .env"),
    );
    if (!res) return;
    toast.success(
      i18n._(
        "{count, plural, one {Imported # secret from .env} other {Imported # secrets from .env}}",
        { count: res.imported },
      ),
      {
        description:
          [
            res.skippedExisting &&
              i18n._("{skippedExisting} already stored", { skippedExisting: res.skippedExisting }),
            res.skippedInvalid &&
              i18n._("{skippedInvalid} invalid or empty", { skippedInvalid: res.skippedInvalid }),
          ]
            .filter(Boolean)
            .join(" · ") || undefined,
      },
    );
  };

  return (
    <ResourceListSection
      description={
        <Trans>
          Secrets become environment variables in the shell of every agent here. Saved values can be
          replaced but cannot be viewed.
        </Trans>
      }
      beforeList={
        shared ? (
          <p className="rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground">
            <Trans>
              A shared agent runs here. Anyone who can run it runs commands with these secrets in
              their environment.
            </Trans>
          </p>
        ) : null
      }
      items={resource.data?.secrets}
      loading={resource.loading}
      empty={<Trans>No secrets yet.</Trans>}
      itemKey={(s) => s.name}
      renderItem={(s) => (
        <ResourceListRow
          icon={<KeyRoundIcon className="size-4 shrink-0 text-muted-foreground" />}
          title={<span className="font-mono">{s.name}</span>}
          subtitle={
            <span className="block truncate">
              <Trans>Set {new Date(s.updatedAt).toLocaleString(i18n.locale)}</Trans>
            </span>
          }
          onDelete={() =>
            void confirmRun(
              [
                i18n._("Delete {name}?", { name: s.name }),
                i18n._("Commands in this environment will no longer see this variable."),
                i18n._("Delete secret"),
              ],
              () =>
                act(
                  () => api.deleteEnvironmentSecret(environmentId, s.name),
                  i18n._("Unable to delete secret"),
                ),
            )
          }
          deleteTitle={i18n._("Delete secret")}
          deleteDisabled={busy}
        />
      )}
      afterList={
        draft ? (
          <FieldGroup className="gap-3 rounded-md border p-3">
            <FieldList
              bare
              state={[draft, (next) => setDraft((cur) => (cur ? { ...cur, ...next } : cur))]}
              fields={[
                {
                  id: "environment-secret-name",
                  name: "name",
                  label: <Trans>Name</Trans>,
                  autoFocus: true,
                  className: "font-mono",
                  placeholder: "GITHUB_TOKEN",
                },
                {
                  as: "textarea",
                  id: "environment-secret-value",
                  name: "value",
                  label: <Trans>Value</Trans>,
                  className: "max-h-48 font-mono",
                  autoComplete: "off",
                  autoCapitalize: "off",
                  spellCheck: false,
                  maxLength: 8192,
                },
              ]}
            />
            <FormActions
              busy={busy}
              onCancel={() => setDraft(undefined)}
              onSubmit={() => void saveDraft()}
              submitLabel={<Trans>Save secret</Trans>}
            />
          </FieldGroup>
        ) : (
          <div className="flex flex-wrap gap-2">
            <ActionBtn
              variant="outline"
              icon={PlusIcon}
              label={<Trans>Add secret</Trans>}
              disabled={busy}
              onClick={() => setDraft({ name: "", value: "" })}
            />
            {resource.data?.canImportEnv ? (
              <ActionBtn
                variant="outline"
                icon={FileInputIcon}
                label={<Trans>Import .env</Trans>}
                disabled={busy}
                onClick={() => void importEnv()}
              />
            ) : null}
          </div>
        )
      }
      error={error ?? resource.error}
    />
  );
}
