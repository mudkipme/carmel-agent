import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type { SessionMetadata } from "@carmel-agent/shared";
import {
  ArchiveIcon,
  CircleAlertIcon,
  EllipsisIcon,
  LoaderCircleIcon,
  PencilIcon,
  Pin,
  PinOff,
  Share2Icon,
  Trash2Icon,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { MenuBtn } from "@/components/chat/ui-kit";
import { EmptyState } from "@/components/harness/form-primitives";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { confirmAction, promptText } from "@/lib/action-dialogs";
import { clientHost } from "@/lib/client-host";
import { showError } from "@/lib/errors";
import { groupSessions, limitGroups, matchesSessionQuery } from "@/lib/session-groups";
import { sessionPath } from "@/lib/shell-route";
import { cn, formatRelativeTime } from "@/lib/utils";
import { useHarnessStore } from "@/store/harness-store";
import { ShareSessionDialog } from "./ShareSessionDialog";

const PAGE_SIZE = 50;

export function SessionList({
  sessions,
  runningSessionIds,
  attentionSessionIds,
  runOverrides,
  activeSessionId,
  onSelectSession,
  searchable = true,
  selectable = false,
  selectedIds,
  onToggleSelect,
  emptyTitle,
}: {
  sessions: SessionMetadata[];
  runningSessionIds: Set<string>;
  attentionSessionIds?: Set<string>;
  runOverrides: Record<string, boolean>;
  activeSessionId?: string;
  onSelectSession: (session: SessionMetadata) => void;
  searchable?: boolean;
  selectable?: boolean;
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (sessionId: string) => void;
  emptyTitle?: string;
}) {
  const { i18n } = useLingui();
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const { groups, hidden } = useMemo(() => {
    const matching =
      searchable && query.trim() ? sessions.filter((s) => matchesSessionQuery(s, query)) : sessions;
    return limitGroups(groupSessions(matching, undefined, i18n.locale), limit);
  }, [limit, query, searchable, sessions, i18n.locale]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {searchable && (
        <div className="mb-4 shrink-0">
          <Input
            type="search"
            aria-label={i18n._("Search sessions")}
            placeholder={i18n._("Search sessions")}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setLimit(PAGE_SIZE);
            }}
          />
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        {groups.map((group) => (
          <section key={group.label} aria-label={group.label} className="flex flex-col">
            <h3 className="nav-label shrink-0 px-2.5 pt-3 pb-1 first:pt-1">{group.label}</h3>
            {group.sessions.map((session) => {
              const running = runOverrides[session.id] ?? runningSessionIds.has(session.id);
              const needsAttention = Boolean(attentionSessionIds?.has(session.id));
              const isOpen = session.id === activeSessionId;
              const checked = Boolean(selectedIds?.has(session.id));
              return (
                <div
                  key={session.id}
                  data-active={isOpen}
                  className="nav-item group flex h-12 shrink-0 items-center gap-2 rounded-lg px-2.5"
                >
                  {selectable && onToggleSelect ? (
                    <Checkbox
                      checked={checked}
                      aria-label={i18n._("Select “{title}”", { title: session.title })}
                      onCheckedChange={() => onToggleSelect(session.id)}
                    />
                  ) : null}
                  <button
                    aria-current={isOpen ? "page" : undefined}
                    className="flex h-full min-w-0 flex-1 items-center rounded-md text-left focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() => onSelectSession(session)}
                  >
                    <span className="sr-only">
                      <Trans>Open session</Trans>{" "}
                    </span>
                    <span className="flex min-w-0 items-center gap-1.5">
                      {running && (
                        <LoaderCircleIcon
                          aria-hidden="true"
                          className="size-3.5 shrink-0 animate-spin text-[var(--color-blue)] motion-reduce:animate-none"
                        />
                      )}
                      {needsAttention && (
                        <CircleAlertIcon
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-[var(--color-orange)]"
                        />
                      )}
                      {session.pinnedAt && <Pin className="size-3 shrink-0 text-faint" />}
                      <span className="truncate text-sm">{session.title}</span>
                    </span>
                    {running && (
                      <span className="sr-only">
                        <Trans>Running</Trans>
                      </span>
                    )}
                  </button>
                  <SessionActions
                    session={session}
                    isOpen={isOpen}
                    open={openMenuId === session.id}
                    onOpenChange={(o) => setOpenMenuId(o ? session.id : null)}
                  />
                </div>
              );
            })}
          </section>
        ))}
        {!groups.length && (
          <EmptyState
            title={
              searchable && query.trim()
                ? i18n._("No sessions match “{value}”.", { value: query.trim() })
                : (emptyTitle ?? i18n._("No sessions yet"))
            }
          />
        )}
        {hidden > 0 && (
          <Button
            variant="ghost"
            size="sm"
            className="mx-1 my-1 shrink-0 justify-start text-muted-foreground"
            onClick={() => setLimit((c) => c + PAGE_SIZE)}
          >
            <Trans>Show {Math.min(hidden, PAGE_SIZE)} more</Trans>
          </Button>
        )}
      </div>
    </div>
  );
}

export function SessionActions({
  session,
  isOpen,
  open,
  onOpenChange,
  compact = false,
}: {
  session: SessionMetadata;
  isOpen: boolean;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  compact?: boolean;
}) {
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const updateSession = useHarnessStore((s) => s.updateSession);
  const deleteSession = useHarnessStore((s) => s.deleteSession);
  const archiveSession = useHarnessStore((s) => s.archiveSession);
  const restoreSession = useHarnessStore((s) => s.restoreSession);
  const [shareOpen, setShareOpen] = useState(false);

  const archive = async () => {
    try {
      await archiveSession(session.id);
    } catch (error) {
      return void showError(i18n._("Unable to archive session"), error);
    }
    if (isOpen) navigate(`/agents/${session.agentId}/sessions`);
    toast.success(i18n._("Session archived"), {
      description: i18n._("Archived sessions are listed in agent settings."),
      duration: 10_000,
      action: {
        label: i18n._("Undo"),
        onClick: () =>
          void restoreSession(session.id)
            .then(() => isOpen && navigate(sessionPath(session)))
            .catch((e) => showError(i18n._("Unable to restore session"), e)),
      },
    });
  };

  return (
    <div
      className={cn(
        "relative flex items-center justify-end",
        compact ? "shrink-0" : "h-full w-12 shrink-0",
      )}
    >
      {!compact && (
        <span
          className={cn(
            "coarse-pointer-hidden text-ui-smaller text-muted-foreground transition-opacity group-focus-within:opacity-0 group-hover:opacity-0",
            open && "opacity-0",
          )}
        >
          {formatRelativeTime(session.updatedAt)}
        </span>
      )}
      <MenuBtn
        icon={EllipsisIcon}
        size="icon-xs"
        label={i18n._("Session actions")}
        open={open}
        onOpenChange={onOpenChange}
        contentClass="w-36"
        triggerClass={
          compact
            ? undefined
            : "coarse-pointer-visible absolute right-0 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100"
        }
        items={[
          {
            key: "pin",
            icon: session.pinnedAt ? PinOff : Pin,
            label: session.pinnedAt ? i18n._("Unpin") : i18n._("Pin"),
            onSelect: () =>
              void updateSession(session.id, {
                pinnedAt: session.pinnedAt ? null : Date.now(),
              }).catch((e) =>
                showError(
                  session.pinnedAt
                    ? i18n._("Unable to unpin session")
                    : i18n._("Unable to pin session"),
                  e,
                ),
              ),
          },
          {
            key: "rename",
            icon: PencilIcon,
            label: <Trans>Rename</Trans>,
            onSelect: () =>
              void promptText({
                title: i18n._("Rename session"),
                initialValue: session.title,
              }).then((next) => {
                const title = next?.trim();
                if (title && title !== session.title)
                  void updateSession(session.id, { title }).catch((e) =>
                    showError(i18n._("Unable to rename session"), e),
                  );
              }),
          },
          Boolean(clientHost.webOrigin) && {
            key: "share",
            icon: Share2Icon,
            label: <Trans>Share</Trans>,
            onSelect: () => setShareOpen(true),
          },
          {
            key: "archive",
            icon: ArchiveIcon,
            label: <Trans>Archive</Trans>,
            onSelect: () => void archive(),
          },
          "sep",
          {
            key: "delete",
            icon: Trash2Icon,
            label: <Trans>Delete</Trans>,
            destructive: true,
            onSelect: () =>
              void confirmAction({
                title: i18n._("Delete “{title}”?", { title: session.title }),
                description: i18n._(
                  "This session and its message history will be permanently deleted.",
                ),
                actionLabel: i18n._("Delete session"),
              }).then(
                (ok) =>
                  ok &&
                  void deleteSession(session.id).catch((e) =>
                    showError(i18n._("Unable to delete session"), e),
                  ),
              ),
          },
        ]}
      />
      <ShareSessionDialog session={session} open={shareOpen} onOpenChange={setShareOpen} />
    </div>
  );
}
