import { MergeView, unifiedMergeView } from "@codemirror/merge";
import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { i18n } from "@lingui/core";
import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type {
  AgentConfig,
  GitChange,
  GitChangeArea,
  GitDiffSide,
  GitFileDiff,
  GitStatus,
} from "@carmel-agent/shared";
import { ArrowLeftIcon, ExternalLinkIcon, GitBranchIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActionBtn, IconBtn } from "@/components/chat/ui-kit";
import {
  editorTheme,
  inferLanguage,
  isDarkTheme,
  languageExtension,
  mix,
  themeExtensions,
  type EditorLanguage,
} from "@/components/harness/files/editor-extensions";
import { EmptyState } from "@/components/harness/form-primitives";
import { useElementWidth } from "@/hooks/use-element-width";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { useThemePreference } from "@/lib/theme";
import { cn } from "@/lib/utils";

type DiffLayout = "split" | "unified";
const GROUPS: ReadonlyArray<[GitChangeArea, string]> = [
  ["conflicted", /*i18n*/ "Conflicts"],
  ["staged", /*i18n*/ "Staged"],
  ["unstaged", /*i18n*/ "Changes"],
  ["untracked", /*i18n*/ "Untracked"],
];
const KIND_BADGES: Record<GitChange["kind"], [string, string, string]> = {
  added: ["A", /*i18n*/ "Added", "text-[var(--color-green)]"],
  untracked: ["U", /*i18n*/ "Untracked", "text-[var(--color-green)]"],
  modified: ["M", /*i18n*/ "Modified", "text-[var(--color-orange)]"],
  type_changed: ["T", /*i18n*/ "Type changed", "text-[var(--color-orange)]"],
  renamed: ["R", /*i18n*/ "Renamed", "text-[var(--color-blue)]"],
  copied: ["C", /*i18n*/ "Copied", "text-[var(--color-blue)]"],
  deleted: ["D", /*i18n*/ "Deleted", "text-destructive"],
  conflicted: ["!", /*i18n*/ "Conflicted", "text-destructive"],
};
const AREA_LABELS: Record<GitChangeArea, string> = {
  staged: /*i18n*/ "Staged: HEAD → index",
  unstaged: /*i18n*/ "Unstaged: index → working tree",
  untracked: /*i18n*/ "Untracked: new file",
  conflicted: /*i18n*/ "Conflicted: ours → working tree",
};
const LAYOUT_KEY = "carmel-diff-layout";
const COLLAPSE = { margin: 3, minSize: 8 };
const diffTheme = EditorView.theme({
  "&": { height: "auto", minHeight: "100%" },
  ".cm-changedLine": { backgroundColor: mix("color-green", 12) },
  ".cm-changedText": { backgroundColor: mix("color-green", 30) },
  ".cm-deletedChunk, .cm-merge-a .cm-changedLine": { backgroundColor: mix("destructive", 12) },
  ".cm-deletedChunk .cm-deletedText, .cm-merge-a .cm-changedText": {
    backgroundColor: mix("destructive", 28),
  },
  ".cm-collapsedLines": {
    backgroundColor: "var(--muted)",
    color: "var(--muted-foreground)",
    fontSize: "12px",
    padding: "2px 12px",
  },
  ".cm-changeGutter": { width: "3px", paddingLeft: "1px" },
});

export function ChangesView({
  agent,
  changePath,
  area,
  onOpenChange,
  onOpenFile,
}: {
  agent: AgentConfig;
  changePath?: string;
  area?: GitChangeArea;
  onOpenChange: (change?: { path: string; area: string }) => void;
  onOpenFile: (path: string) => void;
}) {
  const { i18n } = useLingui();
  const [host, width] = useElementWidth<HTMLDivElement>();
  const [status, setStatus] = useState<GitStatus>();
  const [statusError, setStatusError] = useState("");
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      setStatus(await api.getAgentGitStatus(agent.id));
      setStatusError("");
    } catch (error) {
      setStatusError(errorMessage(error, i18n._("Unable to read git status")));
    } finally {
      setLoading(false);
    }
  }, [agent.id, i18n]);

  useEffect(() => {
    void loadStatus();
    const onFocus = () => void loadStatus();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [loadStatus]);

  const changes = status?.repository ? status.changes : [];
  const selected =
    changePath && area ? changes.find((c) => c.path === changePath && c.area === area) : undefined;

  return (
    <div ref={host} className="@container/changes flex h-full min-h-0 bg-background">
      <div
        className={cn(
          "flex min-h-0 w-full flex-col border-r @[48rem]/changes:w-80 @[48rem]/changes:shrink-0",
          changePath && "hidden @[48rem]/changes:flex",
        )}
      >
        <div className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
          <GitBranchIcon className="size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[13px] font-medium">{branchLabel(status)}</h2>
            <p className="truncate text-xs text-muted-foreground">
              {summaryLabel(status, loading)}
            </p>
          </div>
          <IconBtn
            icon={RefreshCwIcon}
            iconClass={cn(loading && "animate-spin")}
            label={i18n._("Refresh")}
            disabled={loading}
            onClick={() => {
              setRevision((r) => r + 1);
              void loadStatus();
            }}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-auto py-1">
          {statusError ? (
            <p className="px-3 py-3 text-xs break-words text-destructive">{statusError}</p>
          ) : status && !status.repository ? (
            <p className="px-3 py-3 text-xs text-muted-foreground">
              <Trans>This agent's working directory is not a git repository.</Trans>
            </p>
          ) : status && !changes.length ? (
            <p className="px-3 py-3 text-xs text-muted-foreground">
              <Trans>No uncommitted changes.</Trans>
            </p>
          ) : (
            GROUPS.map(([groupArea, label]) => {
              const group = changes.filter((c) => c.area === groupArea);
              if (!group.length) return null;
              return (
                <section key={groupArea} aria-label={i18n._(label)}>
                  <h3 className="nav-label px-3 pt-3 pb-1">
                    {i18n._(label)} <span className="tabular-nums">{group.length}</span>
                  </h3>
                  {group.map((change) => {
                    const slash = change.path.lastIndexOf("/");
                    const [letter, kindLabel, cls] = KIND_BADGES[change.kind];
                    return (
                      <button
                        key={`${change.area}:${change.path}`}
                        type="button"
                        data-active={change === selected}
                        title={
                          change.originalPath
                            ? `${change.originalPath} → ${change.path}`
                            : change.path
                        }
                        className="nav-item flex h-8 w-full items-center gap-2 px-3 text-left"
                        onClick={() => onOpenChange(change)}
                      >
                        <span
                          aria-label={i18n._(kindLabel)}
                          className={cn(
                            "w-3 shrink-0 text-center font-mono text-[11px] font-semibold",
                            cls,
                          )}
                        >
                          {letter}
                        </span>
                        <span className="truncate text-[13px]">{change.path.slice(slash + 1)}</span>
                        {slash >= 0 && (
                          <span className="min-w-0 truncate text-xs text-muted-foreground">
                            {change.path.slice(0, slash)}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </section>
              );
            })
          )}
          {status?.repository && status.truncated && (
            <p className="px-3 py-2 text-xs text-muted-foreground">
              <Trans>
                The list was cut off; there are more changes than it shows. An untracked dependency
                folder usually belongs in .gitignore.
              </Trans>
            </p>
          )}
        </div>
      </div>
      <div
        className={cn(
          "min-h-0 min-w-0 flex-1 flex-col",
          changePath ? "flex" : "hidden @[48rem]/changes:flex",
        )}
      >
        {selected ? (
          <DiffPanel
            key={`${selected.area}:${selected.path}:${revision}`}
            agent={agent}
            change={selected}
            onBack={() => onOpenChange()}
            onOpenFile={onOpenFile}
            wide={width >= 768}
          />
        ) : (
          <EmptyState
            className="h-full"
            icon={<GitBranchIcon />}
            title={
              loading
                ? i18n._("Loading changes")
                : statusError
                  ? i18n._("Changes unavailable")
                  : changePath
                    ? i18n._("No diff to show")
                    : changes.length > 0
                      ? i18n._("Select a file")
                      : status?.repository
                        ? i18n._("Working tree is clean")
                        : i18n._("No Git repository")
            }
            action={
              changePath ? (
                <ActionBtn
                  variant="outline"
                  inlineIcon={false}
                  icon={ArrowLeftIcon}
                  className="@[48rem]/changes:hidden"
                  label={<Trans>All changes</Trans>}
                  onClick={() => onOpenChange()}
                />
              ) : undefined
            }
          />
        )}
      </div>
    </div>
  );
}

function DiffPanel({
  agent,
  change,
  onBack,
  onOpenFile,
  wide,
}: {
  agent: AgentConfig;
  change: GitChange;
  onBack: () => void;
  onOpenFile: (path: string) => void;
  wide: boolean;
}) {
  const { i18n } = useLingui();
  const dark = isDarkTheme(useThemePreference());
  const [diff, setDiff] = useState<GitFileDiff>();
  const [error, setError] = useState("");
  const [preferred, setPreferred] = useState<DiffLayout>(() =>
    localStorage.getItem(LAYOUT_KEY) === "unified" ? "unified" : "split",
  );
  const layout: DiffLayout = wide ? preferred : "unified";
  const language = useMemo(() => inferLanguage(change.path), [change.path]);

  useEffect(() => {
    let cancelled = false;
    api
      .getAgentGitDiff(agent.id, change)
      .then((d) => !cancelled && setDiff(d))
      .catch(
        (err) => !cancelled && setError(errorMessage(err, i18n._("Unable to load this diff"))),
      );
    return () => {
      cancelled = true;
    };
  }, [agent.id, change, i18n]);

  const unavailable = diff ? unavailableReason(diff.original, diff.modified) : undefined;
  const openablePath =
    change.workspacePath && diff?.modified.kind !== "absent" && change.area !== "staged"
      ? change.workspacePath
      : undefined;

  return (
    <>
      <div className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
        <IconBtn
          icon={ArrowLeftIcon}
          className="@[48rem]/changes:hidden"
          label={i18n._("All changes")}
          onClick={onBack}
        />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[13px] font-medium">
            {change.originalPath ? `${change.originalPath} → ${change.path}` : change.path}
          </h2>
          <p className="truncate text-xs text-muted-foreground">
            {i18n._(AREA_LABELS[change.area])}
          </p>
        </div>
        <div
          role="group"
          aria-label={i18n._("Diff layout")}
          className="hidden shrink-0 rounded-md border p-0.5 @[48rem]/changes:flex"
        >
          {(["split", "unified"] as const).map((opt) => (
            <button
              key={opt}
              type="button"
              aria-pressed={layout === opt}
              className={cn(
                "rounded-sm px-2 py-0.5 text-xs capitalize text-muted-foreground",
                layout === opt && "bg-[var(--ui2)] text-foreground",
              )}
              onClick={() => {
                setPreferred(opt);
                localStorage.setItem(LAYOUT_KEY, opt);
              }}
            >
              {opt}
            </button>
          ))}
        </div>
        {openablePath && (
          <ActionBtn
            variant="outline"
            inlineIcon={false}
            icon={ExternalLinkIcon}
            label={<Trans>Open file</Trans>}
            onClick={() => onOpenFile(openablePath)}
          />
        )}
      </div>
      <div className="min-h-0 flex-1">
        {error ? (
          <p className="p-4 text-xs break-words text-destructive">{error}</p>
        ) : !diff ? (
          <p className="p-4 text-xs text-muted-foreground">
            <Trans>Loading diff...</Trans>
          </p>
        ) : unavailable ? (
          <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
            {unavailable}
          </div>
        ) : (
          <DiffViewer
            original={diff.original.kind === "text" ? diff.original.text : ""}
            modified={diff.modified.kind === "text" ? diff.modified.text : ""}
            language={language}
            dark={dark}
            layout={layout}
          />
        )}
      </div>
    </>
  );
}

function DiffViewer({
  original,
  modified,
  language,
  dark,
  layout,
}: {
  original: string;
  modified: string;
  language: EditorLanguage;
  dark: boolean;
  layout: DiffLayout;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!hostRef.current) return;
    const extensions = [
      editorTheme,
      diffTheme,
      lineNumbers(),
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      EditorView.lineWrapping,
      languageExtension(language),
      themeExtensions(dark),
    ];
    const view =
      layout === "split"
        ? new MergeView({
            a: { doc: original, extensions },
            b: { doc: modified, extensions },
            parent: hostRef.current,
            gutter: true,
            highlightChanges: true,
            collapseUnchanged: COLLAPSE,
          })
        : new EditorView({
            parent: hostRef.current,
            state: EditorState.create({
              doc: modified,
              extensions: [
                extensions,
                unifiedMergeView({
                  original,
                  gutter: true,
                  highlightChanges: true,
                  mergeControls: false,
                  collapseUnchanged: COLLAPSE,
                }),
              ],
            }),
          });
    return () => view.destroy();
  }, [dark, language, layout, modified, original]);
  return <div ref={hostRef} className="diff-viewer h-full min-h-0 w-full overflow-auto" />;
}

function unavailableReason(a: GitDiffSide, b: GitDiffSide) {
  if (a.kind === "binary" || b.kind === "binary")
    return i18n._("Binary file; no text diff to show.");
  const big = [a, b].find((s) => s.kind === "too_large");
  if (big?.kind === "too_large") {
    const value =
      big.bytes >= 1048576
        ? `${(big.bytes / 1048576).toFixed(1)} MB`
        : `${Math.ceil(big.bytes / 1024)} KB`;
    return i18n._("Too large to diff here ({value}).", { value });
  }
  if (a.kind === "absent" && b.kind === "absent") return i18n._("Nothing to compare.");
}

const branchLabel = (s?: GitStatus) =>
  !s?.repository
    ? i18n._("Changes")
    : (s.branch ??
      (s.head
        ? i18n._("Detached at {value}", { value: s.head.slice(0, 7) })
        : i18n._("No commits yet")));

function summaryLabel(s: GitStatus | undefined, loading: boolean) {
  if (!s) return loading ? i18n._("Reading git status...") : "";
  if (!s.repository) return i18n._("Not a repository");
  const sync = [
    s.ahead ? i18n._("{count} ahead", { count: s.ahead }) : "",
    s.behind ? i18n._("{count} behind", { count: s.behind }) : "",
  ]
    .filter(Boolean)
    .join(", ");
  return [`${s.changes.length} ${s.changes.length === 1 ? "change" : "changes"}`, sync]
    .filter(Boolean)
    .join(" · ");
}
