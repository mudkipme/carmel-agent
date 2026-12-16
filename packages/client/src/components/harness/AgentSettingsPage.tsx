import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@carmel-agent/shared/pi";
import {
  AppWindowIcon,
  ArchiveIcon,
  BookOpenIcon,
  CodeIcon,
  ContainerIcon,
  FileTextIcon,
  HandshakeIcon,
  MessageCircleIcon,
  PlugIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { resolveModelRef, type AgentConfig, type AgentThinkingLevel } from "@carmel-agent/shared";
import { AgentEnvironmentSettings } from "@/components/harness/agent-settings/AgentEnvironmentSettings";
import { AgentGeneralSettings } from "@/components/harness/agent-settings/AgentGeneralSettings";
import { AgentIntegrationsSettings } from "@/components/harness/agent-settings/AgentIntegrationsSettings";
import { AgentMcpSettings } from "@/components/harness/agent-settings/AgentMcpSettings";
import {
  AgentArchivedSessionsSettings,
  AgentCodemodeSettings,
  AgentGenerativeUiSettings,
  AgentCollaborationSettings,
  AgentKnowledgeSettings,
  AgentPermissionsSettings,
  AgentTemplatesSettings,
} from "@/components/harness/agent-settings/AgentMinorSettings";
import { confirmRun } from "@/components/harness/settings/actions";
import { Button } from "@/components/ui/button";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useAsyncAction } from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { setResourceData } from "@/lib/resource-cache";
import { useHarnessStore } from "@/store/harness-store";
import { SettingsLayout } from "./SettingsLayout";
import { UnsavedChangesDialog } from "./UnsavedChangesDialog";

const allSections = [
  ["general", /*i18n*/ "General", SlidersHorizontalIcon],
  ["environment", /*i18n*/ "Environment", ContainerIcon],
  ["knowledge", /*i18n*/ "Knowledge", BookOpenIcon],
  ["templates", /*i18n*/ "Templates", FileTextIcon],
  ["collaboration", /*i18n*/ "Collaboration", HandshakeIcon],
  ["permissions", /*i18n*/ "Permissions", ShieldIcon],
  ["codemode", /*i18n*/ "Codemode", CodeIcon],
  ["generative-ui", /*i18n*/ "Generative UI", AppWindowIcon],
  ["mcp", "MCP", PlugIcon],
  ["integrations", /*i18n*/ "Integrations", MessageCircleIcon],
  ["archived", /*i18n*/ "Archived", ArchiveIcon],
] as const;
type Section = (typeof allSections)[number][0];

const sharedSections = allSections.filter(([id]) => id === "archived" || id === "integrations");
const selfSaving = new Set<Section>([
  "archived",
  "integrations",
  "environment",
  "knowledge",
  "collaboration",
]);

export function AgentSettingsPage() {
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const { agentId = "", section } = useParams();
  const modelRefs = useHarnessStore((s) => s.modelRefs);
  const providerConfigs = useHarnessStore((s) => s.providerConfigs);
  const agent = useHarnessStore((s) => s.agents.find((a) => a.id === agentId));
  const activeUserId = useHarnessStore((s) => s.activeUserId);
  const canConfigureHostPaths = useHarnessStore(
    (s) => s.users.find((u) => u.id === s.activeUserId)?.role === "admin",
  );
  const { upsertAgent, deleteAgent } = useHarnessStore.getState();
  const owned = agent?.ownerUserId === activeUserId;
  const sections = owned ? allSections : sharedSections;
  const activeSection: Section = sections.some(([id]) => id === section)
    ? (section as Section)
    : owned
      ? "general"
      : "archived";
  const callerSection = activeSection === "archived" || activeSection === "integrations";
  const settingsKey = `agent-settings:${agentId}`;
  const settingsRes = useRemoteResource({
    key: settingsKey,
    load: () => api.getAgentSettings(agentId),
    enabled: Boolean(agentId && owned),
  });
  const [draft, setDraft] = useState<AgentConfig | null>(null);
  const [savedDraft, setSavedDraft] = useState<AgentConfig | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const saveAction = useAsyncAction();

  useEffect(() => {
    if (!owned) {
      setDraft(null);
      setSavedDraft(null);
    } else if (settingsRes.data && savedDraft?.id !== settingsRes.data.id) {
      setDraft(settingsRes.data);
      setSavedDraft(settingsRes.data);
    }
  }, [owned, settingsRes.data, savedDraft?.id]);

  useEffect(() => {
    if (!agent) navigate("/", { replace: true });
    else if (section !== activeSection)
      navigate(`/agents/${agentId}/settings/${activeSection}`, { replace: true });
  }, [activeSection, agent, agentId, navigate, section]);

  const activeDraft = owned && draft?.id === agentId ? draft : null;
  const activeSaved = owned && savedDraft?.id === agentId ? savedDraft : null;
  const defaultModelRef = modelRefs.find((m) => m.id === activeDraft?.defaultModelRefId);
  const thinkingLevels = useMemo<AgentThinkingLevel[]>(
    () =>
      defaultModelRef
        ? (getSupportedThinkingLevels(resolveModelRef(defaultModelRef)) as AgentThinkingLevel[])
        : ["off"],
    [defaultModelRef],
  );
  const selectedThinkingLevel =
    activeDraft && thinkingLevels.includes(activeDraft.defaultThinkingLevel)
      ? activeDraft.defaultThinkingLevel
      : (thinkingLevels[0] ?? "off");

  const updateDraft = (patch: Partial<AgentConfig>) => {
    setSaveMessage(null);
    setDraft((cur) => (cur ? { ...cur, ...patch } : cur));
  };

  const selectModel = (defaultModelRefId: string) => {
    const next = modelRefs.find((m) => m.id === defaultModelRefId);
    updateDraft({
      defaultModelRefId,
      defaultThinkingLevel:
        next && activeDraft
          ? (clampThinkingLevel(
              resolveModelRef(next),
              activeDraft.defaultThinkingLevel,
            ) as AgentThinkingLevel)
          : "off",
    });
  };

  const saveAgent = async () => {
    if (!activeDraft || saveAction.busy) return false;
    setSaveMessage(null);
    return (
      (await saveAction.run(async () => {
        try {
          const next: AgentConfig = {
            ...activeDraft,
            defaultThinkingLevel: selectedThinkingLevel,
            updatedAt: Date.now(),
          };
          await upsertAgent(next);
          setSavedDraft(activeDraft);
          setResourceData<AgentConfig>(settingsKey, () => next);
          setSaveMessage(i18n._("Agent saved."));
          return true;
        } catch (error) {
          throw new Error(errorMessage(error, i18n._("Unable to save agent")));
        }
      })) === true
    );
  };

  const moveAgent = async (environmentId: string) => {
    if (!activeSaved) return;
    const moved = { environmentId, workingDir: "" };
    const next: AgentConfig = { ...activeSaved, ...moved, updatedAt: Date.now() };
    await upsertAgent(next);
    setResourceData<AgentConfig>(settingsKey, () => next);
    setSavedDraft((cur) => (cur ? { ...cur, ...moved } : cur));
    setDraft((cur) => (cur ? { ...cur, ...moved } : cur));
  };

  const removeAgent = () =>
    agent &&
    confirmRun(
      [
        i18n._("Delete {name}?", { name: agent.name }),
        i18n._("This permanently deletes the agent and all of its sessions."),
        i18n._("Delete agent"),
      ],
      async () => {
        await deleteAgent(agent.id);
        navigate("/", { replace: true });
      },
      i18n._("Unable to delete agent"),
    );

  if (!agent) return null;

  const ownerContent =
    activeDraft &&
    {
      general: (
        <AgentGeneralSettings
          draft={activeDraft}
          modelRefs={modelRefs}
          providerConfigs={providerConfigs}
          thinkingLevels={thinkingLevels}
          selectedThinkingLevel={selectedThinkingLevel}
          onChange={updateDraft}
          onSelectModel={selectModel}
          onDelete={() => void removeAgent()}
        />
      ),
      templates: (
        <AgentTemplatesSettings
          key={agent.id}
          templates={activeDraft.promptTemplates}
          onChange={(promptTemplates) => updateDraft({ promptTemplates })}
        />
      ),
      collaboration: <AgentCollaborationSettings key={agent.id} agentId={agent.id} />,
      permissions: (
        <AgentPermissionsSettings
          permissions={activeDraft.permissions}
          onChange={(permissions) => updateDraft({ permissions })}
        />
      ),
      environment: activeSaved ? (
        <AgentEnvironmentSettings
          key={agent.id}
          agent={activeSaved}
          canConfigureHostPaths={canConfigureHostPaths}
          onMove={moveAgent}
        />
      ) : null,
      knowledge: <AgentKnowledgeSettings key={agent.id} agentId={agent.id} />,
      codemode: (
        <AgentCodemodeSettings
          enabled={activeDraft.codemodeEnabled ?? false}
          onChange={(codemodeEnabled) => updateDraft({ codemodeEnabled })}
        />
      ),
      "generative-ui": (
        <AgentGenerativeUiSettings
          enabled={activeDraft.generativeUiEnabled ?? false}
          onChange={(generativeUiEnabled) => updateDraft({ generativeUiEnabled })}
        />
      ),
      mcp: (
        <AgentMcpSettings
          key={agent.id}
          agentId={agent.id}
          servers={activeDraft.mcpServers ?? []}
          permissions={activeDraft.permissions}
          onChange={(mcpServers) => updateDraft({ mcpServers })}
        />
      ),
    }[activeSection as Exclude<Section, "archived" | "integrations">];

  return (
    <SettingsLayout
      title={i18n._("Agent settings")}
      subtitle={agent.name}
      backLabel={i18n._("Back to agent")}
      onBack={() => navigate(`/agents/${agent.id}`)}
      activeSection={activeSection}
      sections={sections.map(([id, label, icon]) => ({
        id,
        label: i18n._(label),
        icon,
        to: `/agents/${agent.id}/settings/${id}`,
      }))}
      footer={
        activeDraft && !selfSaving.has(activeSection) ? (
          <footer className="flex shrink-0 flex-wrap items-center justify-end gap-3 border-t bg-muted/30 px-4 py-3 pb-[calc(0.75rem+var(--safe-bottom))] sm:px-8">
            {saveAction.error ? (
              <p className="text-sm text-destructive">{saveAction.error}</p>
            ) : null}
            {saveMessage ? <p className="text-sm text-muted-foreground">{saveMessage}</p> : null}
            <Button type="button" onClick={() => void saveAgent()} disabled={saveAction.busy}>
              {saveAction.busy ? i18n._("Saving...") : i18n._("Save")}
            </Button>
          </footer>
        ) : null
      }
    >
      <UnsavedChangesDialog
        dirty={Boolean(
          activeDraft && activeSaved && JSON.stringify(activeDraft) !== JSON.stringify(activeSaved),
        )}
        saving={saveAction.busy}
        shouldBlock={({ nextLocation }) =>
          !nextLocation.pathname.startsWith(`/agents/${agentId}/settings/`)
        }
        onSave={saveAgent}
      />
      {activeSection === "archived" ? <AgentArchivedSessionsSettings agentId={agent.id} /> : null}
      {activeSection === "integrations" ? (
        <AgentIntegrationsSettings key={`${agent.id}:${activeUserId}`} agentId={agent.id} />
      ) : null}
      {owned && !callerSection && settingsRes.error ? (
        <p className="text-sm text-destructive">{settingsRes.error}</p>
      ) : null}
      {owned && !callerSection && !activeDraft && !settingsRes.error ? (
        <p className="text-sm text-muted-foreground">
          <Trans>Loading agent settings...</Trans>
        </p>
      ) : null}
      {ownerContent}
    </SettingsLayout>
  );
}
