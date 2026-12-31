import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { CalendarClockIcon, ListPlusIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Link,
  Outlet,
  useLocation,
  useMatches,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { toast } from "sonner";
import type { SessionMetadata } from "@carmel-agent/shared";
import type { ApiSchemas } from "@carmel-agent/shared/api";
import { AgentRequestArea, BrowserRequestCard } from "@/components/chat/AgentRequestCard";
import { Button } from "@/components/ui/button";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { api } from "@/lib/api";
import { showError } from "@/lib/errors";
import { agentChangesPath, agentFilesPath } from "@/lib/file-links";
import { sortSessions } from "@/lib/session-groups";
import {
  agentHasHome,
  agentLandingPath,
  canOpenTerminal as canUserOpenTerminal,
  resolveShellRoute,
  type ContentView,
} from "@/lib/shell-route";
import { cn } from "@/lib/utils";
import { isWorkspaceView, workspaceChatPath, type WorkspaceView } from "@/lib/workspace-layout";
import { canUserSeeAgent, isListedSession } from "@/store/harness-state";
import { useHarnessStore } from "@/store/harness-store";
import { ResourceError } from "./ResourceFeedback";
import {
  HarnessShellContext,
  useSidebarLayout,
  type ShellRouteHandle,
} from "./shell/shell-context";
import {
  GlobalSearch,
  HarnessHeader,
  HarnessSidebar,
  ImportSessionsDialog,
  QuickSwitcher,
  WorkspaceLayout,
} from "./shell/ShellChrome";
import { ShellChatView } from "./shell/ShellViews";

const lastChatPathByAgent = new Map<string, string>();
const lastWorkspacePaths = new Map<string, Partial<Record<WorkspaceView, string>>>();
const EMPTY_HOME_SUMMARIES: ApiSchemas["HomeSummary"][] = [];

export function HarnessShell() {
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const location = useLocation();
  const matches = useMatches();
  const [searchParams, setSearchParams] = useSearchParams();
  const { agentId: routeAgentId, sessionId: pathSessionId, issueId: routeIssueId } = useParams();

  const routeHandle = [...matches]
    .reverse()
    .map((m) => m.handle as ShellRouteHandle | undefined)
    .find((h) => h?.view !== undefined || h?.homeView !== undefined);
  const view: ContentView = routeHandle?.view ?? "chat";
  const homeView = Boolean(routeHandle?.homeView);

  const userId = useHarnessStore((s) => s.activeUserId);
  const activeUser = useHarnessStore((s) => s.users.find((u) => u.id === s.activeUserId));
  const agents = useHarnessStore((s) => s.agents);
  const sessions = useHarnessStore((s) => s.sessions);
  const modelRefs = useHarnessStore((s) => s.modelRefs);
  const providerConfigs = useHarnessStore((s) => s.providerConfigs);
  const lastAgentId = useHarnessStore((s) => s.lastAgentId);
  const lastPathByAgent = useHarnessStore((s) => s.lastPathByAgent);
  const rememberAgent = useHarnessStore((s) => s.rememberAgent);
  const rememberAgentPath = useHarnessStore((s) => s.rememberAgentPath);
  const loadUnlistedSession = useHarnessStore((s) => s.loadUnlistedSession);

  const visibleAgents = useMemo(
    () => agents.filter((a) => canUserSeeAgent(a, userId)),
    [agents, userId],
  );
  const routeAgent = routeAgentId ? visibleAgents.find((a) => a.id === routeAgentId) : undefined;
  const homeAllowed = Boolean(routeAgent && agentHasHome(routeAgent));

  const homeResource = useRemoteResource({
    key: `home:${userId}:${routeAgentId}`,
    topics: ["homes"],
    enabled: Boolean(homeView && routeAgentId && homeAllowed),
    load: () => api.ensureHome(routeAgentId!),
  });
  const homeSummariesRes = useRemoteResource({
    key: `homes:${userId}`,
    enabled: Boolean(userId),
    load: (signal) => api.homeSummaries(signal),
    topics: ["homes", "sessions", "issues"],
  });
  const homeSummaries = homeSummariesRes.data ?? EMPTY_HOME_SUMMARIES;
  const homeSession = homeView && homeAllowed ? homeResource.data?.session : undefined;
  const workspaceKey = `${userId}:${routeAgentId}`;
  const rememberedWorkspaceChat =
    lastChatPathByAgent.get(workspaceKey) ?? lastPathByAgent[workspaceKey];
  const backgroundSessionId =
    searchParams.get("chat") ?? rememberedWorkspaceChat?.split("/sessions/")[1];
  const routeSessionId =
    view === "chat"
      ? homeView
        ? homeResource.data?.home.sessionId
        : pathSessionId
      : isWorkspaceView(view) && backgroundSessionId !== "new"
        ? backgroundSessionId
        : undefined;
  const sessionDetail = useHarnessStore((s) =>
    routeSessionId ? s.sessionDetails[routeSessionId] : undefined,
  );

  const sidebar = useSidebarLayout();
  const [searchOpen, setSearchOpen] = useState(false);
  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false);
  const [taskHeaderTarget, setTaskHeaderTarget] = useState<HTMLDivElement | null>(null);
  const [headerActionsTarget, setHeaderActionsTarget] = useState<HTMLDivElement | null>(null);
  const [issueTitle, setIssueTitle] = useState<string | undefined>();
  const [workspaceSplit, setWorkspaceSplit] = useState(false);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [lookedUpSessionId, setLookedUpSessionId] = useState<string>();
  const [serverRunningSessionIds, setServerRunningSessionIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [runOverrides, setRunOverrides] = useState<Record<string, boolean>>({});
  const runOverrideRevision = useRef(0);

  const routeSession = routeSessionId
    ? (sessions.find((s) => s.id === routeSessionId && s.userId === userId) ??
      (homeSession?.id === routeSessionId ? homeSession : undefined))
    : undefined;
  const route = resolveShellRoute({
    view,
    homeView,
    routeAgentId,
    routeSessionId,
    agents: visibleAgents,
    lastAgentId,
    lastPathByAgent,
    routeSession,
    routeSessionLookupDone: lookedUpSessionId === routeSessionId,
    userId,
  });
  const activeAgent = route.kind === "ready" ? route.agent : undefined;
  const activeSessionMetadata = route.kind === "ready" ? route.session : undefined;
  const activeSession = useMemo(
    () =>
      activeSessionMetadata
        ? (sessionDetail ??
          (homeSession?.id === activeSessionMetadata.id
            ? homeSession
            : { ...activeSessionMetadata, messages: [], messageEntryIds: [] }))
        : undefined,
    [activeSessionMetadata, homeSession, sessionDetail],
  );
  const activeModel = modelRefs.find((m) => m.id === activeSessionMetadata?.modelRefId);
  const workspaceRoute = isWorkspaceView(view);
  const onNewSessionPage =
    (view === "chat" || workspaceRoute) &&
    !homeView &&
    (!routeSessionId ||
      (workspaceRoute &&
        !activeSession &&
        (Boolean(routeSession) || lookedUpSessionId === routeSessionId)));
  const canOpenTerminal = Boolean(activeAgent && canUserOpenTerminal(activeAgent, userId));
  const visibleSessions = useMemo(
    () =>
      sessions
        .filter((s) => s.userId === userId && s.agentId === activeAgent?.id && isListedSession(s))
        .sort(sortSessions),
    [activeAgent?.id, sessions, userId],
  );
  const activeIssueId = view === "tasks" ? routeIssueId : undefined;
  const chatPath = activeSession?.home
    ? `/agents/${activeSession.agentId}/home`
    : activeAgent
      ? activeSession
        ? `/agents/${activeAgent.id}/sessions/${activeSession.id}`
        : workspaceRoute
          ? `/agents/${activeAgent.id}/sessions/new`
          : agentLandingPath(
              activeAgent,
              lastChatPathByAgent.get(workspaceKey) ?? lastPathByAgent[workspaceKey],
            )
      : "/";
  const runningSessionIds = useMemo(() => {
    const merged = new Set(serverRunningSessionIds);
    for (const summary of homeSummaries) {
      for (const id of summary.runningSessionIds ?? []) merged.add(id);
    }
    return merged;
  }, [homeSummaries, serverRunningSessionIds]);
  const attentionSessionIds = useMemo(() => {
    const set = new Set<string>();
    for (const summary of homeSummaries) {
      for (const id of summary.attentionSessionIds ?? []) set.add(id);
    }
    return set;
  }, [homeSummaries]);

  const redirectTo = route.kind === "redirect" ? route.to : undefined;
  useEffect(() => {
    if (redirectTo && redirectTo !== location.pathname) navigate(redirectTo, { replace: true });
  }, [location.pathname, navigate, redirectTo]);

  const activeAgentId = activeAgent?.id;
  const browserOpen = view === "browser" && Boolean(activeAgent?.permissions.bash);
  const legacyBrowser = searchParams.get("browser");
  const browserStatus = useRemoteResource({
    key: `browser:${activeAgentId}`,
    enabled: Boolean(activeAgentId && activeAgent?.permissions.bash),
    load: (signal) => api.browserStatus(activeAgentId!, signal),
    topics: ["browser"],
  });
  const browserNeedsHelp = Boolean(
    browserStatus.data && browserStatus.data.control.phase !== "agent",
  );
  const openChatSessionId = activeSession?.id;

  const activity = useRemoteResource({
    key: `activity:${activeAgentId}`,
    enabled: Boolean(activeAgentId),
    load: async (signal) => {
      const revision = runOverrideRevision.current;
      const { sessionIds } = await api.listActiveSessions(activeAgentId!, signal);
      return { sessionIds, revision };
    },
    topics: ["sessions"],
    refreshKey: openChatSessionId,
  });
  useEffect(() => {
    if (!activity.data) return;
    setServerRunningSessionIds(new Set(activity.data.sessionIds));
    if (runOverrideRevision.current === activity.data.revision) {
      setRunOverrides((c) =>
        Object.fromEntries(
          Object.entries(c).filter(([id, running]) => running && id === openChatSessionId),
        ),
      );
    }
  }, [activity.data, openChatSessionId]);

  const onActiveSessionStreamingChange = useCallback(
    (streaming: boolean, hasStreamed: boolean) => {
      const sessionId = activeSession?.id;
      if (!sessionId || !hasStreamed) return;
      runOverrideRevision.current += 1;
      setRunOverrides((c) => ({ ...c, [sessionId]: streaming }));
    },
    [activeSession?.id],
  );

  useEffect(() => {
    if (activeAgentId) rememberAgent(activeAgentId);
  }, [activeAgentId, rememberAgent]);

  useEffect(() => {
    if (activeAgentId && view === "chat") {
      lastChatPathByAgent.set(workspaceKey, location.pathname);
      rememberAgentPath(userId, activeAgentId, location.pathname);
    } else if (activeAgentId && workspaceRoute) {
      if (activeSessionMetadata) {
        const nextPath = activeSessionMetadata.home
          ? `/agents/${activeAgentId}/home`
          : `/agents/${activeAgentId}/sessions/${activeSessionMetadata.id}`;
        lastChatPathByAgent.set(workspaceKey, nextPath);
        rememberAgentPath(userId, activeAgentId, nextPath);
      } else if (!routeSessionId) {
        const nextPath = `/agents/${activeAgentId}/sessions/new`;
        lastChatPathByAgent.set(workspaceKey, nextPath);
        rememberAgentPath(userId, activeAgentId, nextPath);
      }
    }
  }, [
    activeAgentId,
    activeSessionMetadata,
    location.pathname,
    rememberAgentPath,
    routeSessionId,
    userId,
    view,
    workspaceKey,
    workspaceRoute,
  ]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      if (e.shiftKey && key === "o" && activeAgentId) {
        e.preventDefault();
        navigate(`/agents/${activeAgentId}/sessions/new`);
      } else if (!e.shiftKey && key === "p") {
        e.preventDefault();
        setQuickSwitcherOpen((open) => !open);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeAgentId, navigate]);

  useEffect(() => {
    if (!activeAgentId || !workspaceRoute) return;
    const paths = lastWorkspacePaths.get(workspaceKey) ?? {};
    const params = new URLSearchParams();
    if (view === "changes" && searchParams.has("area"))
      params.set("area", searchParams.get("area")!);
    paths[view] = `${location.pathname}${params.size ? `?${params}` : ""}`;
    lastWorkspacePaths.set(workspaceKey, paths);

    const invalidChat =
      routeSessionId &&
      !activeSession &&
      (Boolean(routeSession) || lookedUpSessionId === routeSessionId);
    if (!searchParams.has("chat") || invalidChat) {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("chat", invalidChat ? "new" : (routeSessionId ?? "new"));
          return next;
        },
        { replace: true },
      );
    }
  }, [
    activeAgentId,
    activeSession,
    location.pathname,
    lookedUpSessionId,
    routeSession,
    routeSessionId,
    searchParams,
    setSearchParams,
    view,
    workspaceKey,
    workspaceRoute,
  ]);

  useEffect(() => {
    if (activeAgentId && legacyBrowser && activeAgent?.permissions.bash) {
      navigate(workspaceChatPath(`/agents/${activeAgentId}/browser`, routeSessionId), {
        replace: true,
      });
    }
  }, [activeAgentId, activeAgent?.permissions.bash, legacyBrowser, navigate, routeSessionId]);

  useEffect(() => {
    if (!routeSessionId || routeSession || lookedUpSessionId === routeSessionId) return;
    let cancelled = false;
    void loadUnlistedSession(routeSessionId)
      .catch(() => undefined)
      .finally(() => !cancelled && setLookedUpSessionId(routeSessionId));
    return () => {
      cancelled = true;
    };
  }, [loadUnlistedSession, lookedUpSessionId, routeSession, routeSessionId]);

  const showContentView = (next: ContentView) => {
    if (!activeAgent || next === "chat") return void navigate(chatPath);
    const path = isWorkspaceView(next)
      ? (lastWorkspacePaths.get(workspaceKey)?.[next] ?? `/agents/${activeAgent.id}/${next}`)
      : `/agents/${activeAgent.id}/${next}`;
    navigate(isWorkspaceView(next) ? workspaceChatPath(path, activeSession?.id) : path);
  };

  const browserRequest =
    browserNeedsHelp && !browserOpen && browserStatus.data ? (
      <BrowserRequestCard
        control={browserStatus.data.control}
        onAction={() => showContentView("browser")}
      />
    ) : undefined;
  const chatPrimary = view === "chat" || workspaceRoute;
  const hasChatRequests =
    chatPrimary && (onNewSessionPage || Boolean(activeSession && activeAgent && activeModel));
  const openFile = (path: string) => {
    if (activeAgent)
      navigate(workspaceChatPath(agentFilesPath(activeAgent.id, path), activeSession?.id));
  };
  const openChange = (change?: { path: string; area: string }) => {
    if (activeAgent)
      navigate(workspaceChatPath(agentChangesPath(activeAgent.id, change), activeSession?.id));
  };

  const shellContext = {
    view,
    homeView,
    route,
    activeUser,
    activeAgent,
    activeSession,
    activeModel,
    visibleAgents,
    onNewSessionPage,
    canOpenTerminal,
    browserOpen,
    browserNeedsHelp,
    companionVisible: workspaceRoute && workspaceSplit,
    hasTaskHeader: Boolean(activeIssueId && activeIssueId !== "new"),
    issueTitle: view === "tasks" ? issueTitle : undefined,
    sidebar,
    modelRefs,
    providerConfigs,
    visibleSessions,
    homeSummaries,
    runningSessionIds,
    attentionSessionIds,
    runOverrides,
    browserRequest,
    headerActionsTarget,
    taskHeaderTarget,
    setHeaderActionsTarget,
    setTaskHeaderTarget,
    setIssueTitle,
    onActiveSessionStreamingChange,
    onOpenImport: () => setImportDialogOpen(true),
    openSearch: () => setSearchOpen(true),
    openQuickSwitcher: () => setQuickSwitcherOpen(true),
    showContentView,
    openFile,
    openChange,
  };

  return (
    <HarnessShellContext.Provider value={shellContext}>
      <main className="relative flex h-[var(--app-height)] min-h-0 overflow-hidden bg-background text-foreground">
        <button
          type="button"
          aria-label={i18n._("Close sidebar")}
          inert={!sidebar.sidebarOpen}
          className={cn(
            "fixed inset-0 z-20 bg-background/80 backdrop-blur-sm transition-[opacity,visibility] duration-200 motion-reduce:transition-none lg:hidden",
            sidebar.sidebarOpen ? "visible opacity-100" : "invisible opacity-0",
          )}
          onClick={() => sidebar.setSidebarOpen(false)}
        />
        <GlobalSearch
          key={userId}
          open={searchOpen}
          onOpenChange={setSearchOpen}
          agents={visibleAgents}
          onNavigate={sidebar.closeSidebarOnMobile}
        />
        <QuickSwitcher
          open={quickSwitcherOpen}
          onOpenChange={setQuickSwitcherOpen}
          onNavigate={sidebar.closeSidebarOnMobile}
        />
        <HarnessSidebar />
        <section className="flex min-w-0 flex-1 flex-col pr-[var(--safe-right)]">
          <HarnessHeader />
          {homeView && homeResource.error ? (
            <ResourceError
              error={homeResource.error}
              title={i18n._("Unable to open Home")}
              onRetry={homeResource.refresh}
            />
          ) : null}
          {chatPrimary && activity.error ? (
            <div className="p-3">
              <ResourceError
                error={activity.error}
                title={i18n._("Unable to refresh session status")}
                onRetry={activity.refresh}
              />
            </div>
          ) : null}
          {activeSessionMetadata?.taskId ? <TaskRunBanner session={activeSessionMetadata} /> : null}
          <WorkspaceLayout
            onSplitChange={setWorkspaceSplit}
            view={workspaceRoute && activeAgent ? view : undefined}
            legacyMode={legacyBrowser === "full" ? "full" : legacyBrowser ? "split" : undefined}
            onClose={() => showContentView("chat")}
            primary={chatPrimary ? <ShellChatView /> : <Outlet />}
          >
            {workspaceRoute ? <Outlet /> : null}
          </WorkspaceLayout>
          {!hasChatRequests ? <AgentRequestArea>{browserRequest}</AgentRequestArea> : null}
        </section>
        <ImportSessionsDialog
          open={importDialogOpen}
          activeAgent={activeAgent}
          modelRefs={modelRefs}
          onOpenChange={setImportDialogOpen}
          onAfterImport={sidebar.closeSidebarOnMobile}
        />
      </main>
    </HarnessShellContext.Provider>
  );
}

function TaskRunBanner({ session }: { session: SessionMetadata }) {
  const { i18n } = useLingui();
  const moveSessionToList = useHarnessStore((s) => s.moveSessionToList);
  const [moving, setMoving] = useState(false);

  const move = async () => {
    setMoving(true);
    try {
      await moveSessionToList(session.id);
      toast.success(i18n._("Moved to sessions"));
    } catch (error) {
      showError(i18n._("Unable to move session"), error);
    } finally {
      setMoving(false);
    }
  };

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b bg-muted/40 px-3 py-1.5 text-[13px]">
      <CalendarClockIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <p className="min-w-0 flex-1 truncate text-muted-foreground">
        <Trans>Scheduled run ·</Trans> <span className="text-foreground">{session.title}</span> ·{" "}
        {new Date(session.createdAt).toLocaleString(i18n.locale, {
          dateStyle: "medium",
          timeStyle: "short",
        })}
      </p>
      <div className="flex shrink-0 items-center gap-1">
        {session.taskId ? (
          <Button asChild size="xs" variant="ghost">
            <Link
              to={`/agents/${session.agentId}/schedules?task=${encodeURIComponent(session.taskId)}`}
            >
              <Trans>Run history</Trans>
            </Link>
          </Button>
        ) : null}
        <Button size="xs" variant="outline" disabled={moving} onClick={() => void move()}>
          <ListPlusIcon data-icon="inline-start" />
          <Trans>Move to sessions</Trans>
        </Button>
      </div>
    </div>
  );
}
