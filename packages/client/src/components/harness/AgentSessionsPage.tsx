import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CheckSquareIcon,
  PlusIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import type { AgentConfig, SessionMetadata } from "@carmel-agent/shared";
import { ActionBtn, Segmented } from "@/components/chat/ui-kit";
import { EmptyState } from "@/components/harness/form-primitives";
import { ResourceError, ResourceLoading } from "@/components/harness/ResourceFeedback";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { confirmAction } from "@/lib/action-dialogs";
import { api } from "@/lib/api";
import { showError } from "@/lib/errors";
import { matchesSessionQuery } from "@/lib/session-groups";
import { sessionPath } from "@/lib/shell-route";
import { formatRelativeTime } from "@/lib/utils";
import { useHarnessStore } from "@/store/harness-store";
import { SessionList } from "./shell/SessionList";

type FilterTab = "all" | "running" | "pinned" | "archived";

export function AgentSessionsPage({
  agent,
  sessions,
  runningSessionIds,
  attentionSessionIds,
  runOverrides,
  onSelectSession,
  onOpenImport,
}: {
  agent: AgentConfig;
  sessions: SessionMetadata[];
  runningSessionIds: Set<string>;
  attentionSessionIds: Set<string>;
  runOverrides: Record<string, boolean>;
  onSelectSession: (session: SessionMetadata) => void;
  onOpenImport: () => void;
}) {
  const { i18n } = useLingui();
  const archiveSession = useHarnessStore((s) => s.archiveSession);
  const deleteSession = useHarnessStore((s) => s.deleteSession);
  const restoreSession = useHarnessStore((s) => s.restoreSession);
  const [tab, setTab] = useState<FilterTab>("all");
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [archivedQuery, setArchivedQuery] = useState("");

  const archivedRes = useRemoteResource({
    key: `archived-sessions:${agent.id}`,
    enabled: tab === "archived",
    load: (signal) => api.listArchivedSessions(agent.id, signal),
    topics: ["sessions"],
  });

  const runningSessions = useMemo(
    () => sessions.filter((s) => runOverrides[s.id] ?? runningSessionIds.has(s.id)),
    [runOverrides, runningSessionIds, sessions],
  );
  const pinnedSessions = useMemo(() => sessions.filter((s) => Boolean(s.pinnedAt)), [sessions]);
  const filteredSessions =
    tab === "running" ? runningSessions : tab === "pinned" ? pinnedSessions : sessions;

  const archivedSessions = useMemo(() => {
    const items = archivedRes.data ?? [];
    return archivedQuery.trim()
      ? items.filter((s) => matchesSessionQuery(s, archivedQuery))
      : items;
  }, [archivedQuery, archivedRes.data]);

  const toggleSelect = (id: string) =>
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const clearSelection = () => {
    setSelecting(false);
    setSelectedIds(new Set());
  };

  const runBulk = async (kind: "archive" | "delete") => {
    const ids = [...selectedIds];
    if (!ids.length) return;
    if (kind === "delete") {
      const ok = await confirmAction({
        title: i18n._("Delete {count, plural, one {# session} other {# sessions}}?", {
          count: ids.length,
        }),
        description: i18n._(
          "Selected sessions and their message history will be permanently deleted.",
        ),
        actionLabel: i18n._("Delete"),
      });
      if (!ok) return;
    }
    setBulkBusy(true);
    try {
      let failed = 0;
      for (const id of ids) {
        try {
          if (kind === "archive") await archiveSession(id);
          else await deleteSession(id);
        } catch {
          failed += 1;
        }
      }
      const succeeded = ids.length - failed;
      if (succeeded > 0) {
        toast.success(
          kind === "archive"
            ? i18n._("Archived {count, plural, one {# session} other {# sessions}}", {
                count: succeeded,
              })
            : i18n._("Deleted {count, plural, one {# session} other {# sessions}}", {
                count: succeeded,
              }),
        );
      }
      if (failed > 0) {
        toast.error(
          i18n._("Unable to update {count, plural, one {# session} other {# sessions}}", {
            count: failed,
          }),
        );
      }
      clearSelection();
    } finally {
      setBulkBusy(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col p-4 sm:p-6">
      <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col gap-4">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
          <Segmented
            value={tab}
            label={i18n._("Filter sessions")}
            onChange={(next) => {
              setTab(next);
              clearSelection();
            }}
            options={[
              { value: "all", label: i18n._("All") },
              {
                value: "running",
                label: runningSessions.length
                  ? `${i18n._("Running")} (${runningSessions.length})`
                  : i18n._("Running"),
              },
              {
                value: "pinned",
                label: pinnedSessions.length
                  ? `${i18n._("Pinned")} (${pinnedSessions.length})`
                  : i18n._("Pinned"),
              },
              { value: "archived", label: i18n._("Archived") },
            ]}
          />
          <div className="flex items-center gap-2">
            {tab !== "archived" && filteredSessions.length > 0 && (
              <ActionBtn
                size="sm"
                variant={selecting ? "secondary" : "ghost"}
                icon={CheckSquareIcon}
                label={selecting ? <Trans>Done</Trans> : <Trans>Select</Trans>}
                onClick={() => (selecting ? clearSelection() : setSelecting(true))}
              />
            )}
            <ActionBtn
              size="sm"
              variant="outline"
              icon={UploadIcon}
              label={<Trans>Import</Trans>}
              onClick={onOpenImport}
            />
            <Button asChild size="sm">
              <Link to={`/agents/${agent.id}/sessions/new`}>
                <PlusIcon data-icon="inline-start" />
                <Trans>New session</Trans>
              </Link>
            </Button>
          </div>
        </div>

        {selecting && tab !== "archived" && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm">
            <span className="text-muted-foreground">
              {i18n._("{count} selected", { count: selectedIds.size })}
            </span>
            <div className="flex items-center gap-2">
              <ActionBtn
                size="xs"
                variant="outline"
                icon={ArchiveIcon}
                disabled={!selectedIds.size || bulkBusy}
                label={<Trans>Archive</Trans>}
                onClick={() => void runBulk("archive")}
              />
              <ActionBtn
                size="xs"
                variant="destructive"
                icon={Trash2Icon}
                disabled={!selectedIds.size || bulkBusy}
                label={<Trans>Delete</Trans>}
                onClick={() => void runBulk("delete")}
              />
            </div>
          </div>
        )}

        {tab === "archived" ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="mb-4 shrink-0">
              <Input
                type="search"
                aria-label={i18n._("Search archived sessions")}
                placeholder={i18n._("Search archived sessions")}
                value={archivedQuery}
                onChange={(e) => setArchivedQuery(e.target.value)}
              />
            </div>
            {archivedRes.error ? (
              <ResourceError
                error={archivedRes.error}
                title={i18n._("Unable to load archived sessions")}
                onRetry={archivedRes.refresh}
              />
            ) : archivedRes.loading && !archivedRes.data ? (
              <ResourceLoading label={i18n._("Loading archived sessions...")} />
            ) : archivedSessions.length ? (
              <div className="flex min-h-0 flex-1 flex-col overflow-auto">
                {archivedSessions.map((session) => (
                  <div
                    key={session.id}
                    className="nav-item flex h-12 shrink-0 items-center gap-2 rounded-lg px-2.5"
                  >
                    <Link
                      to={sessionPath(session)}
                      className="flex h-full min-w-0 flex-1 items-center truncate text-sm"
                    >
                      <span className="truncate">{session.title}</span>
                    </Link>
                    <span className="text-ui-smaller shrink-0 text-muted-foreground">
                      {formatRelativeTime(session.archivedAt ?? session.updatedAt)}
                    </span>
                    <ActionBtn
                      size="xs"
                      variant="outline"
                      icon={ArchiveRestoreIcon}
                      label={<Trans>Restore</Trans>}
                      onClick={() =>
                        void restoreSession(session.id)
                          .then(() => archivedRes.refresh())
                          .catch((e) => showError(i18n._("Unable to restore session"), e))
                      }
                    />
                  </div>
                ))}
              </div>
            ) : (
              <EmptyState
                title={
                  archivedQuery.trim()
                    ? i18n._("No sessions match “{value}”.", { value: archivedQuery.trim() })
                    : i18n._("No archived sessions")
                }
              />
            )}
          </div>
        ) : (
          <SessionList
            sessions={filteredSessions}
            runningSessionIds={runningSessionIds}
            attentionSessionIds={attentionSessionIds}
            runOverrides={runOverrides}
            onSelectSession={onSelectSession}
            searchable
            selectable={selecting}
            selectedIds={selectedIds}
            onToggleSelect={toggleSelect}
            emptyTitle={
              tab === "running"
                ? i18n._("No running sessions")
                : tab === "pinned"
                  ? i18n._("No pinned sessions")
                  : undefined
            }
          />
        )}
      </div>
    </div>
  );
}
