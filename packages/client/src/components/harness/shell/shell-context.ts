import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type {
  AgentConfig,
  ModelRef,
  ProviderConfig,
  Session,
  SessionMetadata,
  User,
} from "@carmel-agent/shared";
import type { ApiSchemas } from "@carmel-agent/shared/api";
import type { ContentView, resolveShellRoute } from "@/lib/shell-route";

const DESKTOP_SIDEBAR_QUERY = "(min-width: 1024px)";
const SIDEBAR_WIDTH_STORAGE_KEY = "carmel-sidebar-width";
const DEFAULT_SIDEBAR_WIDTH = 298;
export const MIN_SIDEBAR_WIDTH = 240;
export const MAX_SIDEBAR_WIDTH = 520;

const clampSidebarWidth = (w: number) =>
  Number.isFinite(w)
    ? Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(w)))
    : DEFAULT_SIDEBAR_WIDTH;
const getDefaultSidebarOpen = () =>
  typeof window === "undefined" ? true : window.matchMedia(DESKTOP_SIDEBAR_QUERY).matches;

export function getDefaultSidebarWidth() {
  if (typeof window === "undefined") return DEFAULT_SIDEBAR_WIDTH;
  const stored = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
  return stored ? clampSidebarWidth(Number(stored)) : DEFAULT_SIDEBAR_WIDTH;
}

export function useSidebarLayout() {
  const [sidebarOpen, setSidebarOpen] = useState(getDefaultSidebarOpen);
  const [sidebarWidth, setSidebarWidth] = useState(getDefaultSidebarWidth);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const endResize = useRef<(() => void) | null>(null);

  useEffect(() => {
    const mq = window.matchMedia(DESKTOP_SIDEBAR_QUERY);
    const sync = () => setSidebarOpen(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  useEffect(() => () => endResize.current?.(), []);

  const closeSidebarOnMobile = useCallback(() => {
    if (!window.matchMedia(DESKTOP_SIDEBAR_QUERY).matches) setSidebarOpen(false);
  }, []);

  const onResizeWidth = useCallback((width: number) => {
    setSidebarWidth(width);
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(width));
  }, []);
  const onResetWidth = useCallback(() => onResizeWidth(DEFAULT_SIDEBAR_WIDTH), [onResizeWidth]);

  const startSidebarResize = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!window.matchMedia(DESKTOP_SIDEBAR_QUERY).matches) return;
    event.preventDefault();
    endResize.current?.();
    const startX = event.clientX;
    const startWidth = sidebarWidth;
    let width = startWidth;
    const { cursor, userSelect } = document.body.style;
    setSidebarResizing(true);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const resize = (e: PointerEvent) => {
      width = clampSidebarWidth(startWidth + e.clientX - startX);
      setSidebarWidth(width);
    };
    const cleanup = () => {
      document.body.style.cursor = cursor;
      document.body.style.userSelect = userSelect;
      window.removeEventListener("pointermove", resize);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
    const finish = () => {
      endResize.current = null;
      setSidebarResizing(false);
      window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(width));
      cleanup();
    };
    endResize.current = cleanup;
    window.addEventListener("pointermove", resize);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  return {
    sidebarOpen,
    setSidebarOpen,
    sidebarWidth,
    sidebarResizing,
    closeSidebarOnMobile,
    startSidebarResize,
    onResetWidth,
    onResizeWidth,
  };
}

export type ShellRouteHandle = { view?: ContentView; homeView?: boolean };

export type HarnessShellContextValue = {
  view: ContentView;
  homeView: boolean;
  route: ReturnType<typeof resolveShellRoute>;
  activeUser?: User;
  activeAgent?: AgentConfig;
  activeSession?: Session;
  activeModel?: ModelRef;
  visibleAgents: AgentConfig[];
  onNewSessionPage: boolean;
  canOpenTerminal: boolean;
  browserOpen: boolean;
  browserNeedsHelp: boolean;
  companionVisible: boolean;
  hasTaskHeader: boolean;
  issueTitle?: string;
  sidebar: ReturnType<typeof useSidebarLayout>;
  modelRefs: ModelRef[];
  providerConfigs: ProviderConfig[];
  visibleSessions: SessionMetadata[];
  homeSummaries: ApiSchemas["HomeSummary"][];
  runningSessionIds: Set<string>;
  attentionSessionIds: Set<string>;
  runOverrides: Record<string, boolean>;
  browserRequest?: ReactNode;
  headerActionsTarget: HTMLDivElement | null;
  taskHeaderTarget: HTMLDivElement | null;
  setHeaderActionsTarget: (el: HTMLDivElement | null) => void;
  setTaskHeaderTarget: (el: HTMLDivElement | null) => void;
  setIssueTitle: (title?: string) => void;
  onActiveSessionStreamingChange: (streaming: boolean, hasStreamed: boolean) => void;
  onOpenImport: () => void;
  openSearch: () => void;
  openQuickSwitcher: () => void;
  showContentView: (view: ContentView) => void;
  openFile: (path: string) => void;
  openChange: (change?: { path: string; area: string }) => void;
};

export const HarnessShellContext = createContext<HarnessShellContextValue | null>(null);

export function useHarnessShell() {
  const value = useContext(HarnessShellContext);
  if (!value) throw new Error("useHarnessShell must be used inside HarnessShell.");
  return value;
}
