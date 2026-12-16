import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { ArchiveRestoreIcon, PlusIcon } from "lucide-react";
import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import type {
  AgentPermissions,
  CollaborationConnection,
  CollaborationGrant,
  KnowledgeSettings,
  PromptTemplate,
  SessionMetadata,
} from "@carmel-agent/shared";
import { ActionBtn } from "@/components/chat/ui-kit";
import { ToggleRow } from "@/components/harness/form-primitives";
import { ResourceError, ResourceLoading } from "@/components/harness/ResourceFeedback";
import { confirmRun, useRefreshAction } from "@/components/harness/settings/actions";
import {
  FieldList,
  ResourceListRow,
  ResourceListSection,
} from "@/components/harness/settings/FieldList";
import { Button } from "@/components/ui/button";
import { FieldGroup, FieldLegend, FieldSet } from "@/components/ui/field";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useAsyncAction } from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { showError } from "@/lib/errors";
import { createClientId } from "@/lib/id";
import { setResourceData } from "@/lib/resource-cache";
import { updateConnection } from "@/lib/update-connection";
import { formatRelativeTime } from "@/lib/utils";
import { useHarnessStore } from "@/store/harness-store";

const permDefs: Array<[keyof AgentPermissions, string]> = [
  ["read", /*i18n*/ "Read files"],
  ["write", /*i18n*/ "Write files"],
  ["edit", /*i18n*/ "Edit files"],
  ["bash", /*i18n*/ "Run commands"],
  ["network", /*i18n*/ "Web access"],
];

export function AgentPermissionsSettings({
  permissions,
  onChange,
}: {
  permissions: AgentPermissions;
  onChange: (p: AgentPermissions) => void;
}) {
  const { i18n } = useLingui();
  return (
    <section className="grid gap-4">
      <div className="grid gap-2">
        {permDefs.map(([k, label]) => (
          <ToggleRow
            key={k}
            label={i18n._(label)}
            checked={permissions[k]}
            onCheckedChange={(v) => onChange({ ...permissions, [k]: v })}
          />
        ))}
      </div>
    </section>
  );
}

export function AgentCodemodeSettings({
  enabled,
  onChange,
}: {
  enabled: boolean;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-4">
      <FieldList
        fields={[
          {
            as: "switch",
            id: "agent-codemode",
            label: <Trans>Enable codemode</Trans>,
            desc: (
              <Trans>
                Uses this agent's permitted workspace, shell, network, MCP, and session tools.
                Existing permissions and MCP tool allowlists still apply.
              </Trans>
            ),
            checked: enabled,
            onChange: onChange as (v: never) => void,
          },
        ]}
      />
    </section>
  );
}

export function AgentGenerativeUiSettings({
  enabled,
  onChange,
}: {
  enabled: boolean;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-4">
      <FieldList
        fields={[
          {
            as: "switch",
            id: "agent-generative-ui",
            label: <Trans>Enable generative UI</Trans>,
            desc: (
              <Trans>
                Lets this agent show interactive views in its replies. Views run in an isolated
                frame without network access.
              </Trans>
            ),
            checked: enabled,
            onChange: onChange as (v: never) => void,
          },
        ]}
      />
    </section>
  );
}

export function AgentTemplatesSettings({
  templates,
  onChange,
}: {
  templates: PromptTemplate[];
  onChange: (t: PromptTemplate[]) => void;
}) {
  const { i18n } = useLingui();
  const id = useId();
  const [draft, setDraft] = useState({ name: "", body: "" });
  const patch = (next: Partial<typeof draft>) => setDraft((cur) => ({ ...cur, ...next }));
  const add = () => {
    const name = draft.name.trim();
    const body = draft.body.trim();
    if (!name || !body) return;
    onChange([...templates, { id: createClientId("template"), name, body }]);
    setDraft({ name: "", body: "" });
  };
  return (
    <ResourceListSection
      description={<Trans>Templates appear in this agent's chat command palette.</Trans>}
      items={templates}
      itemKey={(t) => t.id}
      renderItem={(t) => (
        <ResourceListRow
          align="start"
          title={<span className="font-medium">{t.name}</span>}
          subtitle={<span className="mt-1 line-clamp-2">{t.body}</span>}
          onDelete={() => onChange(templates.filter((item) => item.id !== t.id))}
          deleteTitle={i18n._("Delete template")}
        />
      )}
      afterList={
        <div className="grid gap-3 rounded-md border p-3">
          <FieldList
            bare
            state={[draft, patch]}
            fields={[
              { id: `${id}-template-name`, name: "name", label: <Trans>Template name</Trans> },
              {
                as: "textarea",
                id: `${id}-template-body`,
                name: "body",
                label: <Trans>Template text</Trans>,
              },
            ]}
          />
          <div>
            <ActionBtn
              variant="secondary"
              size="default"
              icon={PlusIcon}
              label={<Trans>Add template</Trans>}
              onClick={add}
            />
          </div>
        </div>
      }
    />
  );
}

export function AgentArchivedSessionsSettings({ agentId }: { agentId: string }) {
  const { i18n } = useLingui();
  const { restoreSession, deleteSession } = useHarnessStore.getState();
  const sessions = useRemoteResource({
    key: `archived-sessions:${agentId}`,
    load: () => api.listArchivedSessions(agentId),
  });
  const { busy, error, act } = useRefreshAction(sessions.refresh);

  const removeSession = (s: SessionMetadata) =>
    confirmRun(
      [
        i18n._("Delete “{title}”?", { title: s.title }),
        i18n._("This session and its message history will be permanently deleted."),
        i18n._("Delete session"),
      ],
      () => act(() => deleteSession(s.id), i18n._("Unable to delete session")),
    );

  return (
    <ResourceListSection
      items={sessions.data}
      loading={sessions.loading}
      empty={<Trans>No archived sessions.</Trans>}
      itemKey={(s) => s.id}
      renderItem={(s) => (
        <ResourceListRow
          className="p-3"
          title={<span className="font-medium">{s.title}</span>}
          subtitle={
            <span className="block truncate">
              {s.archivedAt
                ? i18n._("Archived {value} ago", { value: formatRelativeTime(s.archivedAt) })
                : i18n._("Archived")}
            </span>
          }
          actions={
            <ActionBtn
              icon={ArchiveRestoreIcon}
              label={<Trans>Restore</Trans>}
              disabled={busy}
              onClick={() =>
                void act(() => restoreSession(s.id), i18n._("Unable to restore session"))
              }
            />
          }
          onDelete={() => void removeSession(s)}
          deleteTitle={i18n._("Delete session")}
          deleteDisabled={busy}
        />
      )}
      error={error ?? sessions.error}
    />
  );
}

const collabDefs: Array<[keyof CollaborationGrant, string]> = [
  ["consult", /*i18n*/ "Consultations"],
  ["createTask", /*i18n*/ "Create tasks"],
  ["queueTask", /*i18n*/ "Run tasks with this agent's permissions"],
];

export function AgentCollaborationSettings({ agentId }: { agentId: string }) {
  const { i18n } = useLingui();
  const agents = useHarnessStore((s) => s.agents);
  const key = `collaboration:${agentId}`;
  const res = useRemoteResource({ key, load: () => api.getCollaborationConnections(agentId) });
  const saveAction = useAsyncAction();
  const error = saveAction.error ?? res.error;

  const save = (peerAgentId: string, capabilities: CollaborationGrant) =>
    saveAction.run(async () => {
      const updated = await api.saveCollaborationConnection(agentId, {
        peerAgentId,
        direction: "outgoing",
        capabilities,
      });
      setResourceData<CollaborationConnection[]>(key, () => updated);
    });

  return (
    <FieldGroup>
      <p className="text-sm text-muted-foreground">
        {i18n._(
          "Allow this agent to contact the agents below. Configure calls back on the other agent. Consultations are read-only; tasks use the receiving agent's permissions and credentials.",
        )}
      </p>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {res.loading ? <p>{i18n._("Loading...")}</p> : null}
      {res.data
        ? agents
            .filter((a) => a.id !== agentId)
            .map((a) => {
              const grant = res.data!.find((c) => c.peerAgentId === a.id)?.capabilities ?? {
                consult: false,
                createTask: false,
                queueTask: false,
              };
              return (
                <FieldSet key={a.id} disabled={saveAction.busy}>
                  <FieldLegend>{a.name}</FieldLegend>
                  <FieldGroup>
                    {collabDefs.map(([cap, label]) => (
                      <ToggleRow
                        key={cap}
                        label={i18n._(label)}
                        checked={grant[cap]}
                        onCheckedChange={(checked) =>
                          !saveAction.busy && void save(a.id, { ...grant, [cap]: checked })
                        }
                      />
                    ))}
                  </FieldGroup>
                </FieldSet>
              );
            })
        : null}
    </FieldGroup>
  );
}

export function AgentKnowledgeSettings({ agentId }: { agentId: string }) {
  const { i18n } = useLingui();
  const overview = useRemoteResource({
    key: `knowledge:${agentId}`,
    topics: ["knowledge"],
    load: (s) => api.knowledge(agentId, s),
  });
  const saveAction = useAsyncAction();
  const save = (settings: KnowledgeSettings) =>
    void saveAction.run(async () => {
      try {
        await api.saveKnowledgeSettings(agentId, settings);
        updateConnection.refreshState(["knowledge"]);
        await overview.refresh();
        toast.success(i18n._("Knowledge settings saved."));
      } catch (error) {
        showError(i18n._("Unable to save knowledge settings"), error);
      }
    });

  return (
    <>
      {overview.error ? <ResourceError error={overview.error} onRetry={overview.refresh} /> : null}
      {overview.loading ? <ResourceLoading label={i18n._("Loading knowledge settings")} /> : null}
      {overview.data ? (
        <KnowledgeSettingsForm
          key={agentId}
          agentId={agentId}
          initial={overview.data.settings}
          embeddingModel={overview.data.embeddingModel}
          busy={saveAction.busy}
          onSave={save}
        />
      ) : null}
    </>
  );
}

function KnowledgeSettingsForm({
  agentId,
  initial,
  embeddingModel,
  busy,
  onSave,
}: {
  agentId: string;
  initial: KnowledgeSettings;
  embeddingModel: string;
  busy: boolean;
  onSave: (v: KnowledgeSettings) => void;
}) {
  const { i18n } = useLingui();
  const [draft, setDraft] = useState(initial);
  const patch = (next: Partial<KnowledgeSettings>) => setDraft((cur) => ({ ...cur, ...next }));
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(draft);
      }}
    >
      <FieldList
        state={[draft, patch]}
        fields={[
          {
            as: "select",
            id: "knowledge-enabled",
            label: <Trans>Knowledge</Trans>,
            value: draft.enabled ? "on" : "off",
            onChange: ((v: string) => patch({ enabled: v === "on" })) as (v: never) => void,
            options: [
              { value: "off", label: <Trans>Off</Trans> },
              { value: "on", label: <Trans>On</Trans> },
            ],
          },
          {
            as: "select",
            id: "knowledge-acceleration",
            name: "acceleration",
            label: <Trans>Acceleration</Trans>,
            options: ["auto", "cpu", "vulkan", "cuda"].map((v) => ({
              value: v,
              label: v === "auto" ? i18n._("Automatic") : v.toUpperCase(),
            })),
            desc: (
              <Trans>
                Uses GPUs exposed to the runner. Vulkan works with compatible NVIDIA and AMD
                drivers.
              </Trans>
            ),
          },
          {
            id: "knowledge-model",
            label: <Trans>Embedding model</Trans>,
            value: embeddingModel,
            readOnly: true,
            desc: (
              <Trans>Shared by all agents. The server administrator configures this model.</Trans>
            ),
          },
        ]}
      />
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} type="submit">
          {busy ? i18n._("Saving…") : i18n._("Save settings")}
        </Button>
        <Button asChild variant="outline">
          <Link to={`/agents/${agentId}/knowledge`}>
            <Trans>Open knowledge</Trans>
          </Link>
        </Button>
      </div>
    </form>
  );
}
