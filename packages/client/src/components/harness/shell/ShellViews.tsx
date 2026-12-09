import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type { GitChangeArea } from "@carmel-agent/shared";
import { lazy, Suspense, useEffect, type ComponentType, type ReactNode } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { PiChat } from "@/components/PiChat";
import { AgentKnowledgePage } from "@/components/harness/AgentKnowledgePage";
import { AgentSchedulesPage } from "@/components/harness/AgentSchedulesPage";
import { AgentSessionsPage } from "@/components/harness/AgentSessionsPage";
import { NewSessionView } from "@/components/harness/NewSessionView";
import { NewTaskView } from "@/components/harness/tasks/NewTaskView";
import { TaskView } from "@/components/harness/tasks/TaskView";
import { TasksOverview } from "@/components/harness/tasks/TasksOverview";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { isWorkspaceView, workspaceChatPath } from "@/lib/workspace-layout";
import { useHarnessShell } from "./shell-context";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const lazyNamed = <T extends Record<string, ComponentType<any>>, K extends keyof T>(
  load: () => Promise<T>,
  name: K,
) => lazy(() => load().then((mod) => ({ default: mod[name] })));

const FileEditorView = lazyNamed(
  () => import("@/components/harness/files/FileEditorView"),
  "FileEditorView",
);
const FileManagerView = lazyNamed(
  () => import("@/components/harness/files/FileManagerView"),
  "FileManagerView",
);
const ChangesView = lazyNamed(
  () => import("@/components/harness/changes/ChangesView"),
  "ChangesView",
);
const TerminalPanel = lazyNamed(
  () => import("@/components/harness/TerminalPanel"),
  "TerminalPanel",
);
const BrowserPanel = lazyNamed(() => import("@/components/harness/BrowserPanel"), "BrowserPanel");
const CHANGE_AREAS = new Set<GitChangeArea>(["staged", "unstaged", "untracked", "conflicted"]);

function WorkspaceSuspense({ view, children }: { view: string; children: ReactNode }) {
  return (
    <Suspense
      fallback={
        <div className="p-6 text-sm text-muted-foreground">
          <Trans>Loading {view}…</Trans>
        </div>
      }
    >
      {children}
    </Suspense>
  );
}

export function ShellChatView() {
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const location = useLocation();
  const {
    view,
    route,
    activeAgent,
    activeSession,
    activeModel,
    onNewSessionPage,
    modelRefs,
    providerConfigs,
    browserRequest,
    headerActionsTarget,
    onActiveSessionStreamingChange,
  } = useHarnessShell();

  if (onNewSessionPage && activeAgent) {
    return (
      <NewSessionView
        key={activeAgent.id}
        agent={activeAgent}
        browserRequest={browserRequest}
        modelRefs={modelRefs}
        providerConfigs={providerConfigs}
        onOpenSession={(sessionId) =>
          navigate(
            isWorkspaceView(view)
              ? workspaceChatPath(`${location.pathname}${location.search}`, sessionId)
              : `/agents/${activeAgent.id}/sessions/${sessionId}`,
          )
        }
      />
    );
  }
  if (activeSession && activeAgent && activeModel) {
    return (
      <PiChat
        key={activeSession.id}
        agentConfig={activeAgent}
        browserRequest={browserRequest}
        headerActionsTarget={headerActionsTarget}
        session={activeSession}
        modelRef={activeModel}
        modelRefs={modelRefs}
        providerConfigs={providerConfigs}
        onStreamingChange={onActiveSessionStreamingChange}
      />
    );
  }
  return (
    <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
      {route.kind === "empty"
        ? i18n._("Create an agent to start chatting.")
        : i18n._("Loading session...")}
    </div>
  );
}

export function ShellSessionsView() {
  const navigate = useNavigate();
  const {
    activeAgent,
    modelRefs,
    providerConfigs,
    visibleSessions,
    runningSessionIds,
    runOverrides,
    onOpenImport,
  } = useHarnessShell();
  return activeAgent ? (
    <AgentSessionsPage
      key={activeAgent.id}
      agent={activeAgent}
      modelRefs={modelRefs}
      providerConfigs={providerConfigs}
      sessions={visibleSessions}
      runningSessionIds={runningSessionIds}
      runOverrides={runOverrides}
      onSelectSession={(s) => navigate(`/agents/${s.agentId}/sessions/${s.id}`)}
      onOpenImport={onOpenImport}
    />
  ) : null;
}

export function ShellKnowledgeView() {
  const { activeAgent } = useHarnessShell();
  return activeAgent ? <AgentKnowledgePage key={activeAgent.id} agent={activeAgent} /> : null;
}

export function ShellSchedulesView() {
  const { activeAgent } = useHarnessShell();
  return activeAgent ? <AgentSchedulesPage key={activeAgent.id} agent={activeAgent} /> : null;
}

export function ShellTasksView() {
  const { i18n } = useLingui();
  const { issueId } = useParams();
  const { activeAgent, taskHeaderTarget, setIssueTitle } = useHarnessShell();
  const issueList = useRemoteResource({
    key: `issues:${activeAgent?.id}`,
    enabled: Boolean(activeAgent?.id),
    load: (signal) => api.listIssues(activeAgent!.id, signal),
    topics: ["issues"],
  });
  const issues = issueList.data ?? [];
  const title =
    issueId === "new" ? i18n._("New task") : issues.find((i) => i.id === issueId)?.title;

  useEffect(() => {
    setIssueTitle(title);
    return () => setIssueTitle(undefined);
  }, [setIssueTitle, title]);

  if (!activeAgent) return null;
  if (issueId === "new") return <NewTaskView key={activeAgent.id} agent={activeAgent} />;
  if (issueId)
    return (
      <TaskView
        key={issueId}
        agent={activeAgent}
        issueId={issueId}
        headerTarget={taskHeaderTarget}
        onIssuesChanged={issueList.refresh}
      />
    );
  return (
    <TasksOverview
      key={activeAgent.id}
      agent={activeAgent}
      issues={issues}
      loading={issueList.loading}
      error={issueList.error}
      onRefresh={issueList.refresh}
    />
  );
}

export function ShellFilesView() {
  const { "*": selectedFilePath = "" } = useParams();
  const { activeAgent, openFile } = useHarnessShell();
  if (!activeAgent) return null;
  return (
    <WorkspaceSuspense view="files">
      <div className={cn("h-full", selectedFilePath && "hidden")}>
        <FileManagerView key={activeAgent.id} agent={activeAgent} onOpenFile={openFile} />
      </div>
      {selectedFilePath ? (
        <FileEditorView
          key={`${activeAgent.id}:${selectedFilePath}`}
          agent={activeAgent}
          filePath={selectedFilePath}
          onClose={() => openFile("")}
        />
      ) : null}
    </WorkspaceSuspense>
  );
}

export function ShellChangesView() {
  const { "*": routeFilePath } = useParams();
  const [searchParams] = useSearchParams();
  const { activeAgent, openChange, openFile } = useHarnessShell();
  const rawArea = searchParams.get("area") as GitChangeArea | null;
  if (!activeAgent) return null;
  return (
    <WorkspaceSuspense view="changes">
      <ChangesView
        key={activeAgent.id}
        agent={activeAgent}
        changePath={routeFilePath || undefined}
        area={rawArea && CHANGE_AREAS.has(rawArea) ? rawArea : undefined}
        onOpenChange={openChange}
        onOpenFile={openFile}
      />
    </WorkspaceSuspense>
  );
}

export function ShellTerminalView() {
  const { activeAgent, canOpenTerminal } = useHarnessShell();
  return activeAgent && canOpenTerminal ? (
    <WorkspaceSuspense view="terminal">
      <TerminalPanel key={activeAgent.id} agent={activeAgent} />
    </WorkspaceSuspense>
  ) : null;
}

export function ShellBrowserView() {
  const { activeAgent, browserOpen } = useHarnessShell();
  return activeAgent && browserOpen ? (
    <WorkspaceSuspense view="browser">
      <BrowserPanel key={activeAgent.id} agent={activeAgent} />
    </WorkspaceSuspense>
  ) : null;
}
