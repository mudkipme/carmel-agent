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
  type KeyboardEvent as ReactKeyboardEvent,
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
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useAsyncAction, useElementWidth } from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { errorMessage, showError } from "@/lib/errors";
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

type IconComp = typeof FolderIcon;

const WORKSPACE_META: Record<WorkspaceView, readonly [string, IconComp, string, string]> = {
  files: [/*i18n*/ "Files", FolderIcon, /*i18n*/ "Browse files", /*i18n*/ "Close files"],
  changes: [
    /*i18n*/ "Changes",
    GitCompareIcon,
    /*i18n*/ "Uncommitted changes",
    /*i18n*/ "Close changes",
  ],
  terminal: [
    /*i18n*/ "Terminal",
    SquareTerminalIcon,
    /*i18n*/ "Open terminal",
    /*i18n*/ "Close terminal",
  ],
  browser: [/*i18n*/ "Browser", GlobeIcon, /*i18n*/ "Open browser", /*i18n*/ "Close browser"],
};

const SUB_NAV = [
  ["home", /*i18n*/ "Home", HomeIcon],
  ["sessions", /*i18n*/ "Sessions", MessagesSquareIcon],
  ["tasks", /*i18n*/ "Tasks", ListTodoIcon],
  ["schedules", /*i18n*/ "Schedules", CalendarClockIcon],
  ["knowledge", /*i18n*/ "Knowledge", BookOpenIcon],
] as const;

function onResizeKey(
  e: ReactKeyboardEvent,
  value: number,
  min: number,
  max: number,
  delta: number,
  apply: (next: number) => void,
) {
  const next = { ArrowLeft: value - delta, ArrowRight: value + delta, Home: min, End: max }[e.key];
  if (next === undefined) return;
  e.preventDefault();
  apply(Math.max(min, Math.min(max, next)));
}

function highlightMatch(text: string, query: string) {
  const start = text.toLowerCase().indexOf(query.toLowerCase());
  if (start < 0) return text;
  const end = start + query.length;
  return (
    <>
      {text.slice(0, start)}
      <mark className="bg-transparent font-semibold text-inherit">{text.slice(start, end)}</mark>
      {text.slice(end)}
    </>
  );
}

function NavControls({ collapse, className }: { collapse?: boolean; className?: string }) {
  const { i18n } = useLingui();
  const { sidebar, openSearch } = useHarnessShell();
  return (
    <div className={cn("flex shrink-0 items-center gap-1", className)}>
      <IconBtn
        icon={collapse ? PanelLeftCloseIcon : PanelLeftIcon}
        label={collapse ? i18n._("Collapse sidebar") : i18n._("Show sidebar")}
        onClick={() => sidebar.setSidebarOpen((o) => (collapse ? false : !o))}
      />
      <IconBtn
        icon={SearchIcon}
        label={i18n._("Search")}
        aria-keyshortcuts="Control+Shift+F Meta+Shift+F"
        onClick={openSearch}
      />
    </div>
  );
}

export function HarnessSidebar() {
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const shell = useHarnessShell();
  const { activeUser, activeAgent, activeSession, view, visibleAgents, sidebar } = shell;
  const homeView = Boolean(shell.homeView || activeSession?.home);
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
  const activeSubNav = view === "chat" ? (homeView ? "home" : "sessions") : view;
  const subItems = SUB_NAV.filter(
    ([path]) =>
      path !== "knowledge" || Boolean(activeAgent?.permissions.read && knowledge.data?.enabled),
  );
  const attentionLabel = i18n._("Needs your attention");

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
          <NavControls collapse className="ml-auto" />
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
          <nav
            aria-label={i18n._("Agents")}
            className="flex min-h-0 flex-1 flex-col gap-1 overflow-auto"
          >
            {visibleAgents.map((agent) => {
              const selected = agent.id === activeAgent?.id;
              const home = homes.data?.find((item) => item.agentId === agent.id);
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
                          aria-label={attentionLabel}
                          className="size-4 shrink-0 text-[var(--color-orange)]"
                        >
                          <title>{attentionLabel}</title>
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
                      {subItems.map(([path, label, Icon]) => {
                        const active = activeSubNav === path;
                        return (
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
                              {i18n._(label)}
                            </Link>
                          </Button>
                        );
                      })}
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
        onKeyDown={(e) =>
          onResizeKey(
            e,
            sidebar.sidebarWidth,
            MIN_SIDEBAR_WIDTH,
            MAX_SIDEBAR_WIDTH,
            16,
            sidebar.onResizeWidth,
          )
        }
      />
    </aside>
  );
}

export function HarnessHeader() {
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const location = useLocation();
  const shell = useHarnessShell();
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const { view, homeView, activeUser, activeAgent, activeSession, companionVisible, sidebar } =
    shell;
  const navBtns = (
    <NavControls className={cn(shell.hasTaskHeader && "mt-3", sidebar.sidebarOpen && "hidden")} />
  );

  if (shell.hasTaskHeader) {
    return (
      <header className="flex shrink-0 items-start gap-2 border-b bg-background px-2 pt-[var(--safe-top)] sm:px-5">
        {navBtns}
        <div ref={shell.setTaskHeaderTarget} className="min-w-0 flex-1" />
      </header>
    );
  }

  const sessionTitle = activeSession?.home
    ? i18n._("Home")
    : (activeSession?.title ?? i18n._("New session"));
  const staticTitle =
    view in WORKSPACE_META
      ? WORKSPACE_META[view as WorkspaceView][0]
      : SUB_NAV.find(([p]) => p === view)?.[1];
  const title = companionVisible
    ? sessionTitle
    : view === "tasks"
      ? (shell.issueTitle ?? i18n._("Tasks"))
      : staticTitle
        ? i18n._(staticTitle)
        : homeView
          ? i18n._("Home")
          : sessionTitle;
  const toggles: Array<[WorkspaceView, boolean, boolean, boolean?]> = [
    ["files", Boolean(activeAgent), view === "files"],
    ["changes", Boolean(activeAgent?.permissions.read), view === "changes"],
    ["terminal", shell.canOpenTerminal, view === "terminal"],
    ["browser", Boolean(activeAgent?.permissions.bash), shell.browserOpen, shell.browserNeedsHelp],
  ];
  const selectConversation = (sel: SessionMetadata | "home" | "new") => {
    const cur = `${location.pathname}${location.search}`;
    if (sel === "home" && activeAgent) {
      void api
        .ensureHome(activeAgent.id)
        .then(({ home }) => navigate(workspaceChatPath(cur, home.sessionId)))
        .catch((e) => showError(i18n._("Unable to open Home"), e));
    } else if (sel !== "home") {
      navigate(workspaceChatPath(cur, sel === "new" ? undefined : sel.id));
    }
    setSwitcherOpen(false);
  };

  return (
    <header className="flex h-[calc(var(--header-height)+var(--safe-top))] shrink-0 items-center justify-between gap-2 border-b bg-background px-2 pt-[var(--safe-top)] max-[360px]:h-auto max-[360px]:min-h-[calc(var(--header-height)+var(--safe-top))] max-[360px]:flex-wrap max-[360px]:pt-[calc(0.25rem+var(--safe-top))] max-[360px]:pb-1 sm:gap-3 sm:px-5">
      <div className="flex min-w-0 items-center gap-2">
        {navBtns}
        {companionVisible && activeAgent && (
          <Dialog open={switcherOpen} onOpenChange={setSwitcherOpen}>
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
                  onClick={() => selectConversation("home")}
                />
                <ActionBtn
                  size="default"
                  variant="outline"
                  icon={MessageSquarePlusIcon}
                  label={<Trans>New session</Trans>}
                  onClick={() => selectConversation("new")}
                />
              </div>
              <SessionList
                sessions={shell.visibleSessions}
                activeSessionId={activeSession?.id}
                runningSessionIds={shell.runningSessionIds}
                runOverrides={shell.runOverrides}
                onSelectSession={selectConversation}
              />
            </DialogContent>
          </Dialog>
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
          ref={shell.setHeaderActionsTarget}
          className="hidden items-center gap-1 border-r pr-2 md:flex md:empty:hidden"
        />
        {toggles.map(([target, visible, active, badge]) => {
          if (!visible) return null;
          const [, icon, openLabel, closeLabel] = WORKSPACE_META[target];
          return (
            <IconBtn
              key={target}
              icon={icon}
              variant={active ? "secondary" : "ghost"}
              className={badge ? "relative" : undefined}
              label={i18n._(active ? closeLabel : openLabel)}
              aria-pressed={active}
              onClick={() => shell.showContentView(active ? "chat" : target)}
            >
              {badge && (
                <Badge variant="secondary" className="absolute top-0 right-0">
                  !
                </Badge>
              )}
            </IconBtn>
          );
        })}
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

export function WorkspaceLayout(props: {
  view?: WorkspaceView;
  primary: ReactNode;
  children: ReactNode;
  onClose: () => void;
  legacyMode?: WorkspaceMode;
  onSplitChange: (split: boolean) => void;
}) {
  const { view, primary, children, onClose, legacyMode, onSplitChange } = props;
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
  const drag = useRef<{ startX: number; width: number }>(null);
  const [resizing, setResizing] = useState(false);
  const canSplit = available >= MIN_SPLIT_WIDTH;
  const split = Boolean(view && canSplit && mode === "split");
  const width = workspaceWidth(available, ratio);
  const maxWidth = Math.max(MIN_PANE_WIDTH, available - MIN_PANE_WIDTH - 1);

  const chooseMode = useCallback((next: WorkspaceMode) => {
    setMode(next);
    writeWorkspacePreference(WORKSPACE_MODE_KEY, next);
  }, []);
  const chooseRatio = (next: number, persist = true) => {
    ratioRef.current = next;
    setRatio(next);
    if (persist) writeWorkspacePreference(WORKSPACE_RATIO_KEY, String(next));
  };
  const resizeTo = (px: number, persist = true) =>
    chooseRatio(workspaceWidth(available, px / available) / available, persist);
  const finishResize = useCallback(() => {
    if (!drag.current) return;
    drag.current = null;
    setResizing(false);
    writeWorkspacePreference(WORKSPACE_RATIO_KEY, String(ratioRef.current));
  }, []);

  useEffect(() => onSplitChange(split), [onSplitChange, split]);
  useEffect(() => {
    if (legacyMode) chooseMode(legacyMode);
  }, [chooseMode, legacyMode]);
  useEffect(() => {
    if (!split) finishResize();
    return finishResize;
  }, [finishResize, split]);
  useEffect(() => {
    if (!resizing) return;
    const { cursor, userSelect } = document.body.style;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    return () => {
      document.body.style.cursor = cursor;
      document.body.style.userSelect = userSelect;
    };
  }, [resizing]);

  const viewLabel = view ? i18n._(WORKSPACE_META[view][0]) : i18n._("Workspace");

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
          aria-valuemax={maxWidth}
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
            drag.current = { startX: e.clientX, width };
            setResizing(true);
          }}
          onPointerMove={(e) =>
            drag.current && resizeTo(drag.current.width + drag.current.startX - e.clientX, false)
          }
          onPointerUp={finishResize}
          onPointerCancel={finishResize}
          onLostPointerCapture={finishResize}
          onDoubleClick={() => chooseRatio(DEFAULT_WORKSPACE_RATIO)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              return chooseRatio(DEFAULT_WORKSPACE_RATIO);
            }
            onResizeKey(e, width, MIN_PANE_WIDTH, maxWidth, e.shiftKey ? -50 : -20, resizeTo);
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
                onClick={() => chooseMode(split ? "full" : "split")}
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

export function GlobalSearch(props: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  agents: AgentConfig[];
  onNavigate: () => void;
}) {
  const { open, onOpenChange, agents, onNavigate } = props;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
      if (e.key.toLowerCase() !== "f") return;
      e.preventDefault();
      onOpenChange(!open);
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
  const trimmed = query.trim();

  useEffect(() => {
    const t = setTimeout(() => setDebounced(trimmed), 250);
    return () => clearTimeout(t);
  }, [trimmed]);

  const search = useRemoteResource({
    key: `session-search:${debounced}`,
    enabled: Boolean(debounced),
    load: (signal) => api.searchSessions(debounced, signal),
  });
  const loading = Boolean(trimmed) && (trimmed !== debounced || search.loading);
  const results = !loading && trimmed ? (search.data ?? []) : [];
  const placeholder = i18n._("Search titles and messages");

  return (
    <Command shouldFilter={false}>
      <CommandInput
        aria-label={placeholder}
        placeholder={placeholder}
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
        ) : search.error && trimmed ? (
          <div className="p-3">
            <ResourceError
              error={search.error}
              onRetry={search.refresh}
              title={i18n._("Unable to search")}
            />
          </div>
        ) : (
          <>
            <CommandEmpty>{trimmed ? i18n._("No sessions found.") : placeholder}</CommandEmpty>
            {agents.map((agent) => {
              const matches = results.filter((r) => r.agentId === agent.id);
              if (!matches.length) return null;
              return (
                <CommandGroup key={agent.id} heading={agent.name}>
                  {matches.map((r) => (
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
                            {highlightMatch(r.excerpt, debounced)}
                          </span>
                        )}
                      </div>
                    </CommandItem>
                  ))}
                </CommandGroup>
              );
            })}
          </>
        )}
      </CommandList>
    </Command>
  );
}

export function ImportSessionsDialog(props: {
  open: boolean;
  activeAgent?: AgentConfig;
  modelRefs: ModelRef[];
  onOpenChange: (open: boolean) => void;
  onAfterImport: () => void;
}) {
  const { open, activeAgent, modelRefs, onOpenChange, onAfterImport } = props;
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const importOpenWebuiSessions = useHarnessStore((s) => s.importOpenWebuiSessions);
  const [file, setFile] = useState<File | null>(null);
  const { busy: importing, error, setError, run } = useAsyncAction();
  const modelLabel =
    modelRefs.find((m) => m.id === activeAgent?.defaultModelRefId)?.label ?? i18n._("No model");

  const reset = () => {
    setError(null);
    setFile(null);
  };
  const runImport = () =>
    run(async () => {
      if (!activeAgent || !file) return;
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
      }
    });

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
            type="file"
            accept="application/json,.json"
            disabled={importing}
            onChange={(e) => {
              setError(null);
              setFile(e.target.files?.[0] ?? null);
            }}
            className="h-9 rounded-md border bg-background px-3 py-1.5 text-sm file:mr-3 file:border-0 file:bg-transparent file:text-sm file:font-medium"
          />
          <p className="text-xs text-muted-foreground">
            <Trans>
              Target: {activeAgent?.name ?? i18n._("No agent")} · {modelLabel}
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
