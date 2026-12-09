import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type { AgentConfig, ModelRef, SessionMetadata } from "@carmel-agent/shared";
import {
  ArrowLeftIcon,
  BookOpenIcon,
  CalendarClockIcon,
  CircleAlertIcon,
  Columns2Icon,
  FolderIcon,
  GitCompareIcon,
  GlobeIcon,
  HomeIcon,
  ListTodoIcon,
  Maximize2Icon,
  MessageSquarePlusIcon,
  MessagesSquareIcon,
  PanelLeftCloseIcon,
  PanelLeftIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SquareTerminalIcon,
  XIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { ActionBtn, IconBtn } from "@/components/chat/ui-kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Separator } from "@/components/ui/separator";
import { useElementWidth } from "@/hooks/use-element-width";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { api } from "@/lib/api";
import { errorMessage, showError } from "@/lib/errors";
import type { ContentView } from "@/lib/shell-route";
import { cn } from "@/lib/utils";
import {
  DEFAULT_WORKSPACE_RATIO,
  MIN_PANE_WIDTH,
  MIN_SPLIT_WIDTH,
  WORKSPACE_MODE_KEY,
  WORKSPACE_RATIO_KEY,
  readWorkspacePreference,
  workspaceChatPath,
  workspaceWidth,
  writeWorkspacePreference,
  type WorkspaceMode,
  type WorkspaceView,
} from "@/lib/workspace-layout";
import { useHarnessStore } from "@/store/harness-store";
import { ResourceError } from "../ResourceFeedback";
import { AgentAvatar } from "./AgentAvatar";
import { SessionList } from "./SessionList";
import { MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, useHarnessShell } from "./shell-context";

const WORKSPACE_LABELS: Record<WorkspaceView, string> = {
  files: /*i18n*/ "Files",
  changes: /*i18n*/ "Changes",
  terminal: /*i18n*/ "Terminal",
  browser: /*i18n*/ "Browser",
};

export function HarnessSidebar() {
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const {
    activeUser,
    activeAgent,
    activeSession,
    view: contentView,
    homeView: routeHomeView,
    visibleAgents,
    sidebar,
    openSearch,
  } = useHarnessShell();
  const homeView = Boolean(routeHomeView || activeSession?.home);
  const createAgent = useHarnessStore((s) => s.createAgent);
  const modelRefs = useHarnessStore((s) => s.modelRefs);
  const activeUserId = useHarnessStore((s) => s.activeUserId);
  const homes = useRemoteResource({
    key: `homes:${activeUserId}`,
    enabled: Boolean(activeUserId),
    load: (signal) => api.homeSummaries(signal),
    topics: ["homes"],
  });
  const knowledge = useRemoteResource({
    key: `knowledge-settings:${activeUserId}:${activeAgent?.id}`,
    enabled: Boolean(activeAgent?.permissions.read),
    load: (signal) => api.knowledgeSettings(activeAgent!.id, signal),
    topics: ["knowledge", "workspace"],
  });

  return (
    <aside
      inert={!sidebar.sidebarOpen}
      className={cn(
        "fixed inset-y-0 left-0 z-30 flex min-h-0 w-[var(--sidebar-width)] max-w-[85vw] flex-col overflow-hidden border-r bg-sidebar shadow-lg lg:static lg:z-auto lg:max-w-none lg:shrink-0 lg:shadow-none",
        sidebar.sidebarResizing
          ? "transition-none"
          : "transition-[transform,width] duration-200 ease-out motion-reduce:transition-none",
        sidebar.sidebarOpen
          ? "translate-x-0"
          : "-translate-x-full lg:w-0 lg:translate-x-0 lg:border-r-0",
      )}
      style={{ "--sidebar-width": `${sidebar.sidebarWidth}px` } as CSSProperties}
    >
      <div className="flex min-h-0 w-full flex-1 flex-col pt-[var(--safe-top)] pb-[var(--safe-bottom)] pl-[var(--safe-left)] lg:w-[var(--sidebar-width)] lg:pl-0">
        <div className="flex h-[var(--header-height)] shrink-0 items-center gap-2 px-3">
          <img
            src="/apple-touch-icon.png"
            alt="Carmel Agent"
            className="size-7 rounded-lg"
            draggable={false}
          />
          <div className="ml-auto flex items-center gap-1">
            <IconBtn
              icon={PanelLeftCloseIcon}
              label={i18n._("Collapse sidebar")}
              onClick={() => sidebar.setSidebarOpen(false)}
            />
            <IconBtn
              icon={SearchIcon}
              label={i18n._("Search")}
              aria-keyshortcuts="Control+Shift+F Meta+Shift+F"
              onClick={openSearch}
            />
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
          <nav
            aria-label={i18n._("Agents")}
            className="flex min-h-0 flex-1 flex-col gap-1 overflow-auto"
          >
            {visibleAgents.map((agent) => {
              const selected = agent.id === activeAgent?.id;
              const home = homes.data?.find((item) => item.agentId === agent.id);
              const subNav = [
                {
                  label: i18n._("Home"),
                  path: "home",
                  icon: HomeIcon,
                  active: contentView === "chat" && homeView,
                },
                {
                  label: i18n._("Sessions"),
                  path: "sessions",
                  icon: MessagesSquareIcon,
                  active: contentView === "sessions" || (contentView === "chat" && !homeView),
                },
                {
                  label: i18n._("Tasks"),
                  path: "tasks",
                  icon: ListTodoIcon,
                  active: contentView === "tasks",
                },
                {
                  label: i18n._("Schedules"),
                  path: "schedules",
                  icon: CalendarClockIcon,
                  active: contentView === "schedules",
                },
                ...(agent.permissions.read && knowledge.data?.enabled
                  ? [
                      {
                        label: i18n._("Knowledge"),
                        path: "knowledge",
                        icon: BookOpenIcon,
                        active: contentView === "knowledge",
                      },
                    ]
                  : []),
              ];
              return (
                <div key={agent.id} className="flex flex-col gap-1">
                  <Button
                    asChild
                    variant={selected ? "secondary" : "ghost"}
                    className="justify-start"
                  >
                    <Link to={`/agents/${agent.id}/home`} onClick={sidebar.closeSidebarOnMobile}>
                      <AgentAvatar agent={agent} />
                      <span className="min-w-0 flex-1 truncate">{agent.name}</span>
                      {home?.needsAttention && (
                        <CircleAlertIcon
                          role="img"
                          aria-label={i18n._("Needs your attention")}
                          className="size-4 shrink-0 text-[var(--color-orange)]"
                        >
                          <title>{i18n._("Needs your attention")}</title>
                        </CircleAlertIcon>
                      )}
                      {home?.working && (
                        <span className="text-muted-foreground" role="status">
                          <Trans>Working</Trans>
                        </span>
                      )}
                      {home?.unread && (
                        <span
                          className="size-2 shrink-0 rounded-full bg-primary"
                          aria-label={i18n._("Unread messages")}
                        />
                      )}
                    </Link>
                  </Button>
                  {selected && (
                    <nav
                      aria-label={i18n._("Agent work")}
                      className="ml-4 flex flex-col gap-1 border-l pb-2 pl-2"
                    >
                      {subNav.map(({ label, path, icon: Icon, active }) => (
                        <Button
                          key={path}
                          asChild
                          variant={active ? "secondary" : "ghost"}
                          className="justify-start"
                        >
                          <Link
                            to={`/agents/${agent.id}/${path}`}
                            aria-current={active ? "page" : undefined}
                            onClick={sidebar.closeSidebarOnMobile}
                          >
                            <Icon data-icon="inline-start" />
                            {label}
                          </Link>
                        </Button>
                      ))}
                    </nav>
                  )}
                </div>
              );
            })}
          </nav>
          <ActionBtn
            size="default"
            icon={PlusIcon}
            className="shrink-0 justify-start"
            label={<Trans>New agent</Trans>}
            onClick={() =>
              void createAgent({
                name: i18n._("Agent {number}", { number: visibleAgents.length + 1 }),
                defaultModelRefId: modelRefs[0]?.id,
              })
                .then((agent) => {
                  navigate(`/agents/${agent.id}/settings/general`);
                  sidebar.closeSidebarOnMobile();
                })
                .catch((e) => showError(i18n._("Unable to create agent"), e))
            }
          />
        </div>
        <Separator />
        <footer className="flex shrink-0 items-center gap-2 px-3 py-2">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold tracking-tight">{activeUser?.name}</p>
            <p className="text-ui-smaller truncate text-muted-foreground" title={activeUser?.email}>
              {activeUser?.email}
            </p>
          </div>
          <IconBtn
            icon={SettingsIcon}
            label={i18n._("Settings")}
            onClick={() => navigate("/settings/models")}
          />
        </footer>
      </div>
      <button
        type="button"
        role="separator"
        aria-label={i18n._("Resize sidebar")}
        aria-orientation="vertical"
        aria-valuemin={MIN_SIDEBAR_WIDTH}
        aria-valuemax={MAX_SIDEBAR_WIDTH}
        aria-valuenow={sidebar.sidebarWidth}
        className={cn(
          "absolute inset-y-0 right-0 w-2 cursor-col-resize touch-none bg-transparent transition-colors hover:bg-[var(--ui2)] focus-visible:bg-[var(--ui2)] focus-visible:outline-none",
          sidebar.sidebarOpen ? "hidden lg:block" : "hidden",
        )}
        onPointerDown={sidebar.startSidebarResize}
        onDoubleClick={sidebar.onResetWidth}
        onKeyDown={(e) => {
          const delta = e.key === "ArrowLeft" ? -16 : e.key === "ArrowRight" ? 16 : 0;
          const edge =
            e.key === "Home" ? MIN_SIDEBAR_WIDTH : e.key === "End" ? MAX_SIDEBAR_WIDTH : undefined;
          if (!delta && edge === undefined) return;
          e.preventDefault();
          sidebar.onResizeWidth(
            Math.max(
              MIN_SIDEBAR_WIDTH,
              Math.min(MAX_SIDEBAR_WIDTH, edge ?? sidebar.sidebarWidth + delta),
            ),
          );
        }}
      />
    </aside>
  );
}

export function HarnessHeader() {
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const location = useLocation();
  const {
    view,
    homeView,
    activeUser,
    activeAgent,
    activeSession,
    issueTitle,
    hasTaskHeader,
    setTaskHeaderTarget,
    setHeaderActionsTarget,
    companionVisible,
    visibleSessions,
    runningSessionIds,
    runOverrides,
    canOpenTerminal,
    browserOpen,
    browserNeedsHelp,
    sidebar,
    openSearch,
    showContentView,
  } = useHarnessShell();

  const navBtns = (
    <div
      className={cn(
        "flex shrink-0 items-center gap-1",
        hasTaskHeader && "mt-3",
        sidebar.sidebarOpen && "hidden",
      )}
    >
      <IconBtn
        icon={PanelLeftIcon}
        label={i18n._("Show sidebar")}
        onClick={() => sidebar.setSidebarOpen((o) => !o)}
      />
      <IconBtn
        icon={SearchIcon}
        label={i18n._("Search")}
        aria-keyshortcuts="Control+Shift+F Meta+Shift+F"
        onClick={openSearch}
      />
    </div>
  );

  if (hasTaskHeader) {
    return (
      <header className="flex shrink-0 items-start gap-2 border-b bg-background px-2 pt-[var(--safe-top)] sm:px-5">
        {navBtns}
        <div ref={setTaskHeaderTarget} className="min-w-0 flex-1" />
      </header>
    );
  }

  const sessionTitle = activeSession?.home
    ? i18n._("Home")
    : (activeSession?.title ?? i18n._("New session"));
  const viewTitles: Partial<Record<ContentView, string>> = {
    sessions: i18n._("Sessions"),
    knowledge: i18n._("Knowledge"),
    schedules: i18n._("Schedules"),
    files: i18n._("Files"),
    changes: i18n._("Changes"),
    browser: i18n._("Browser"),
    terminal: i18n._("Terminal"),
    tasks: issueTitle ?? i18n._("Tasks"),
  };
  const title = companionVisible
    ? sessionTitle
    : (viewTitles[view] ?? (homeView ? i18n._("Home") : sessionTitle));
  const toggles = [
    {
      target: "files" as const,
      visible: Boolean(activeAgent),
      active: view === "files",
      icon: FolderIcon,
      label: view === "files" ? i18n._("Close files") : i18n._("Browse files"),
      badge: false,
    },
    {
      target: "changes" as const,
      visible: Boolean(activeAgent?.permissions.read),
      active: view === "changes",
      icon: GitCompareIcon,
      label: view === "changes" ? i18n._("Close changes") : i18n._("Uncommitted changes"),
      badge: false,
    },
    {
      target: "terminal" as const,
      visible: canOpenTerminal,
      active: view === "terminal",
      icon: SquareTerminalIcon,
      label: view === "terminal" ? i18n._("Close terminal") : i18n._("Open terminal"),
      badge: false,
    },
    {
      target: "browser" as const,
      visible: Boolean(activeAgent?.permissions.bash),
      active: browserOpen,
      icon: GlobeIcon,
      label: browserOpen ? i18n._("Close browser") : i18n._("Open browser"),
      badge: browserNeedsHelp,
    },
  ];

  return (
    <header className="flex h-[calc(var(--header-height)+var(--safe-top))] shrink-0 items-center justify-between gap-2 border-b bg-background px-2 pt-[var(--safe-top)] max-[360px]:h-auto max-[360px]:min-h-[calc(var(--header-height)+var(--safe-top))] max-[360px]:flex-wrap max-[360px]:pt-[calc(0.25rem+var(--safe-top))] max-[360px]:pb-1 sm:gap-3 sm:px-5">
      <div className="flex min-w-0 items-center gap-2">
        {navBtns}
        {companionVisible && activeAgent && (
          <ConversationSwitcher
            sessions={visibleSessions}
            activeSessionId={activeSession?.id}
            runningSessionIds={runningSessionIds}
            runOverrides={runOverrides}
            onSelect={(sel) => {
              const cur = `${location.pathname}${location.search}`;
              if (sel === "home") {
                void api
                  .ensureHome(activeAgent.id)
                  .then(({ home }) => navigate(workspaceChatPath(cur, home.sessionId)))
                  .catch((e) => showError(i18n._("Unable to open Home"), e));
              } else navigate(workspaceChatPath(cur, sel === "new" ? undefined : sel.id));
            }}
          />
        )}
        <div className="min-w-0">
          <h2 className="truncate text-sm font-medium">{title}</h2>
          {activeAgent && view === "chat" && !homeView && !activeSession?.home ? (
            <Link
              to={`/agents/${activeAgent.id}/sessions`}
              aria-label={i18n._("Back to sessions")}
              className="text-ui-smaller flex min-w-0 items-center gap-1 text-muted-foreground hover:text-foreground"
            >
              <ArrowLeftIcon className="size-3 shrink-0" />
              <span className="truncate">
                <Trans>Sessions · {activeAgent.name}</Trans>
              </span>
            </Link>
          ) : (
            <p className="text-ui-smaller truncate text-muted-foreground">
              {activeAgent?.name ?? i18n._("No agent")}
            </p>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-0 max-[360px]:ml-auto sm:gap-2">
        <div
          ref={setHeaderActionsTarget}
          className="hidden items-center gap-1 border-r pr-2 md:flex md:empty:hidden"
        />
        {toggles
          .filter((t) => t.visible)
          .map(({ target, active, icon, label, badge }) => (
            <IconBtn
              key={target}
              icon={icon}
              variant={active ? "secondary" : "ghost"}
              className={badge ? "relative" : undefined}
              label={label}
              aria-pressed={active}
              onClick={() => showContentView(active ? "chat" : target)}
            >
              {badge && (
                <Badge variant="secondary" className="absolute top-0 right-0">
                  !
                </Badge>
              )}
            </IconBtn>
          ))}
        {activeAgent && (
          <IconBtn
            icon={SettingsIcon}
            label={i18n._("Agent settings")}
            onClick={() =>
              navigate(
                `/agents/${activeAgent.id}/settings/${activeAgent.ownerUserId === activeUser?.id ? "general" : "archived"}`,
              )
            }
          />
        )}
      </div>
    </header>
  );
}

function ConversationSwitcher({
  sessions,
  activeSessionId,
  runningSessionIds,
  runOverrides,
  onSelect,
}: {
  sessions: SessionMetadata[];
  activeSessionId?: string;
  runningSessionIds: Set<string>;
  runOverrides: Record<string, boolean>;
  onSelect: (session: SessionMetadata | "home" | "new") => void;
}) {
  const { i18n } = useLingui();
  const [open, setOpen] = useState(false);
  const select = (s: SessionMetadata | "home" | "new") => {
    onSelect(s);
    setOpen(false);
  };
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <IconBtn icon={MessagesSquareIcon} label={i18n._("Switch conversation")} />
      </DialogTrigger>
      <DialogContent className="flex max-h-[80dvh] flex-col" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>
            <Trans>Switch conversation</Trans>
          </DialogTitle>
        </DialogHeader>
        <div className="flex shrink-0 gap-2">
          <ActionBtn
            size="default"
            variant="outline"
            icon={HomeIcon}
            label={<Trans>Home</Trans>}
            onClick={() => select("home")}
          />
          <ActionBtn
            size="default"
            variant="outline"
            icon={MessageSquarePlusIcon}
            label={<Trans>New session</Trans>}
            onClick={() => select("new")}
          />
        </div>
        <SessionList
          sessions={sessions}
          activeSessionId={activeSessionId}
          runningSessionIds={runningSessionIds}
          runOverrides={runOverrides}
          onSelectSession={select}
        />
      </DialogContent>
    </Dialog>
  );
}

export function WorkspaceLayout({
  view,
  primary,
  children,
  onClose,
  legacyMode,
  onSplitChange,
}: {
  view?: WorkspaceView;
  primary: ReactNode;
  children: ReactNode;
  onClose: () => void;
  legacyMode?: WorkspaceMode;
  onSplitChange: (split: boolean) => void;
}) {
  const { i18n } = useLingui();
  const [host, available] = useElementWidth<HTMLDivElement>();
  const [mode, setMode] = useState<WorkspaceMode>(() =>
    readWorkspacePreference(WORKSPACE_MODE_KEY) === "full" ? "full" : "split",
  );
  const [ratio, setRatio] = useState(() => {
    const stored = Number(readWorkspacePreference(WORKSPACE_RATIO_KEY));
    return stored > 0 && stored < 1 ? stored : DEFAULT_WORKSPACE_RATIO;
  });
  const ratioRef = useRef(ratio);
  const drag = useRef<{ startX: number; width: number; cursor: string; userSelect: string }>(null);
  const [resizing, setResizing] = useState(false);
  const canSplit = available >= MIN_SPLIT_WIDTH;
  const split = Boolean(view && canSplit && mode === "split");
  const width = workspaceWidth(available, ratio);

  useEffect(() => onSplitChange(split), [onSplitChange, split]);
  useEffect(() => {
    if (!legacyMode) return;
    setMode(legacyMode);
    writeWorkspacePreference(WORKSPACE_MODE_KEY, legacyMode);
  }, [legacyMode]);

  const finishResize = useCallback(() => {
    if (!drag.current) return;
    document.body.style.cursor = drag.current.cursor;
    document.body.style.userSelect = drag.current.userSelect;
    drag.current = null;
    setResizing(false);
    writeWorkspacePreference(WORKSPACE_RATIO_KEY, String(ratioRef.current));
  }, []);
  useEffect(() => finishResize, [finishResize]);
  useEffect(() => {
    if (!split) finishResize();
  }, [finishResize, split]);

  const chooseRatio = (next: number, persist = true) => {
    ratioRef.current = next;
    setRatio(next);
    if (persist) writeWorkspacePreference(WORKSPACE_RATIO_KEY, String(next));
  };

  const viewLabel = view ? i18n._(WORKSPACE_LABELS[view]) : i18n._("Workspace");

  return (
    <div
      ref={host}
      className="flex min-h-0 min-w-0 flex-1"
      data-workspace-layout={view ? (split ? "split" : "full") : "closed"}
    >
      <section
        id="workspace-conversation"
        className={cn("min-h-0 min-w-0 flex-1", view && !split && "hidden")}
        aria-label={i18n._("Conversation")}
      >
        {primary}
      </section>
      <div className={cn("relative z-10 w-px shrink-0 bg-border", !split && "hidden")}>
        <button
          type="button"
          role="separator"
          aria-label={i18n._("Resize workspace pane")}
          aria-orientation="vertical"
          aria-controls="workspace-conversation workspace-pane"
          aria-valuemin={MIN_PANE_WIDTH}
          aria-valuemax={Math.max(MIN_PANE_WIDTH, available - MIN_PANE_WIDTH - 1)}
          aria-valuenow={width}
          aria-valuetext={i18n._("{width} pixels", { width })}
          className={cn(
            "absolute inset-y-0 -left-1 w-[9px] touch-none cursor-col-resize focus-visible:bg-ring/20 focus-visible:outline-none hover:bg-border/70",
            resizing && "bg-ring/20",
          )}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = {
              startX: e.clientX,
              width,
              cursor: document.body.style.cursor,
              userSelect: document.body.style.userSelect,
            };
            document.body.style.cursor = "col-resize";
            document.body.style.userSelect = "none";
            setResizing(true);
          }}
          onPointerMove={(e) =>
            drag.current &&
            chooseRatio(
              workspaceWidth(
                available,
                (drag.current.width + drag.current.startX - e.clientX) / available,
              ) / available,
              false,
            )
          }
          onPointerUp={finishResize}
          onPointerCancel={finishResize}
          onLostPointerCapture={finishResize}
          onDoubleClick={() => chooseRatio(DEFAULT_WORKSPACE_RATIO)}
          onKeyDown={(e) => {
            const step = e.shiftKey ? 50 : 20;
            const next =
              e.key === "ArrowLeft"
                ? width + step
                : e.key === "ArrowRight"
                  ? width - step
                  : e.key === "Home"
                    ? MIN_PANE_WIDTH
                    : e.key === "End"
                      ? available - MIN_PANE_WIDTH - 1
                      : e.key === "Enter"
                        ? available * DEFAULT_WORKSPACE_RATIO
                        : null;
            if (next === null) return;
            e.preventDefault();
            chooseRatio(workspaceWidth(available, next / available) / available);
          }}
        />
      </div>
      <section
        id="workspace-pane"
        aria-label={view ? i18n._("{view} workspace", { view: viewLabel }) : i18n._("Workspace")}
        className={cn("flex min-h-0 min-w-0 flex-col", !view && "hidden", !split && "flex-1")}
        style={split ? { width } : undefined}
      >
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b px-3">
          <span className="truncate text-sm font-medium">{viewLabel}</span>
          <div className="flex shrink-0 items-center gap-1">
            {canSplit && (
              <IconBtn
                icon={split ? Maximize2Icon : Columns2Icon}
                label={
                  split
                    ? i18n._("Expand {view}", { view: view ? viewLabel.toLowerCase() : "" })
                    : i18n._("Show beside chat")
                }
                title={split ? i18n._("Use full main area") : i18n._("Show beside chat")}
                onClick={() => {
                  const next = split ? "full" : "split";
                  setMode(next);
                  writeWorkspacePreference(WORKSPACE_MODE_KEY, next);
                }}
              />
            )}
            <IconBtn
              icon={XIcon}
              label={i18n._("Close workspace")}
              title={i18n._("Back to chat")}
              onClick={onClose}
            />
          </div>
        </div>
        <div className="min-h-0 min-w-0 flex-1">{children}</div>
      </section>
    </div>
  );
}

export function GlobalSearch({
  open,
  onOpenChange,
  agents,
  onNavigate,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  agents: AgentConfig[];
  onNavigate: () => void;
}) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        !e.defaultPrevented &&
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "f"
      ) {
        e.preventDefault();
        onOpenChange(!open);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onOpenChange]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="overflow-hidden p-0 sm:max-w-2xl" aria-describedby={undefined}>
        <DialogTitle className="sr-only">
          <Trans>Search</Trans>
        </DialogTitle>
        {open && (
          <SearchResults
            agents={agents}
            onSelect={() => {
              onOpenChange(false);
              onNavigate();
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function SearchResults({ agents, onSelect }: { agents: AgentConfig[]; onSelect: () => void }) {
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);
  const search = useRemoteResource({
    key: `session-search:${debounced}`,
    enabled: Boolean(debounced),
    load: (signal) => api.searchSessions(debounced, signal),
  });
  const loading = Boolean(query.trim()) && (query.trim() !== debounced || search.loading);
  const results = !loading && query.trim() ? (search.data ?? []) : [];

  return (
    <Command shouldFilter={false}>
      <CommandInput
        aria-label={i18n._("Search titles and messages")}
        placeholder={i18n._("Search titles and messages")}
        value={query}
        maxLength={500}
        onValueChange={setQuery}
        className="pr-10"
      />
      <CommandList className="max-h-[60dvh]" aria-busy={loading}>
        {loading ? (
          <div role="status" className="p-6 text-center text-sm text-muted-foreground">
            <Trans>Searching…</Trans>
          </div>
        ) : search.error && query.trim() ? (
          <div className="p-3">
            <ResourceError
              error={search.error}
              onRetry={search.refresh}
              title={i18n._("Unable to search")}
            />
          </div>
        ) : (
          <>
            <CommandEmpty>
              {query.trim() ? i18n._("No sessions found.") : i18n._("Search titles and messages")}
            </CommandEmpty>
            {agents.map((agent) => {
              const matches = results.filter((r) => r.agentId === agent.id);
              if (!matches.length) return null;
              return (
                <CommandGroup key={agent.id} heading={agent.name}>
                  {matches.map((r) => {
                    const start = r.excerpt
                      ? r.excerpt.toLowerCase().indexOf(debounced.toLowerCase())
                      : -1;
                    return (
                      <CommandItem
                        key={r.link}
                        value={r.link}
                        onSelect={() => {
                          onSelect();
                          navigate(r.link);
                        }}
                      >
                        <div className="flex min-w-0 flex-col gap-1 py-1">
                          <span className="truncate">{r.title}</span>
                          {r.excerpt && (
                            <span className="whitespace-normal break-words text-xs text-muted-foreground">
                              {start < 0 ? (
                                r.excerpt
                              ) : (
                                <>
                                  {r.excerpt.slice(0, start)}
                                  <mark className="bg-transparent font-semibold text-inherit">
                                    {r.excerpt.slice(start, start + debounced.length)}
                                  </mark>
                                  {r.excerpt.slice(start + debounced.length)}
                                </>
                              )}
                            </span>
                          )}
                        </div>
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              );
            })}
          </>
        )}
      </CommandList>
    </Command>
  );
}

export function ImportSessionsDialog({
  open,
  activeAgent,
  modelRefs,
  onOpenChange,
  onAfterImport,
}: {
  open: boolean;
  activeAgent?: AgentConfig;
  modelRefs: ModelRef[];
  onOpenChange: (open: boolean) => void;
  onAfterImport: () => void;
}) {
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const importOpenWebuiSessions = useHarnessStore((s) => s.importOpenWebuiSessions);
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState("");
  const [importing, setImporting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const reset = () => {
    setError("");
    setFile(null);
    if (inputRef.current) inputRef.current.value = "";
  };
  const runImport = async () => {
    if (!activeAgent || !file) return;
    setImporting(true);
    setError("");
    try {
      const imported = await importOpenWebuiSessions({
        agentId: activeAgent.id,
        modelRefId: activeAgent.defaultModelRefId,
        thinkingLevel: activeAgent.defaultThinkingLevel ?? "off",
        source: JSON.parse(await file.text()) as unknown,
      });
      if (imported[0]) {
        navigate(`/agents/${imported[0].agentId}/sessions/${imported[0].id}`);
        onAfterImport();
      }
      onOpenChange(false);
      reset();
    } catch (err) {
      setError(errorMessage(err, i18n._("Unable to import sessions")));
    } finally {
      setImporting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next && !importing) reset();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>Import sessions</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>Import Open WebUI JSON exports into the selected agent.</Trans>
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          <input
            ref={inputRef}
            type="file"
            accept="application/json,.json"
            disabled={importing}
            onChange={(e) => {
              setError("");
              setFile(e.target.files?.[0] ?? null);
            }}
            className="h-9 rounded-md border bg-background px-3 py-1.5 text-sm file:mr-3 file:border-0 file:bg-transparent file:text-sm file:font-medium"
          />
          <p className="text-xs text-muted-foreground">
            <Trans>
              Target: {activeAgent?.name ?? i18n._("No agent")} ·{" "}
              {modelRefs.find((model) => model.id === activeAgent?.defaultModelRefId)?.label ??
                i18n._("No model")}
            </Trans>
          </p>
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={importing} onClick={() => onOpenChange(false)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button disabled={!file || importing} onClick={() => void runImport()}>
            {importing ? i18n._("Importing...") : i18n._("Import")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
