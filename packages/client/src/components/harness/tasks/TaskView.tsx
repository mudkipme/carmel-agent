import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type {
  AgentConfig,
  IssueAttempt,
  IssueDetail,
  IssueNote,
  ModelRef,
  Session,
} from "@carmel-agent/shared";
import type { AgentMessage } from "@carmel-agent/shared/pi";
import {
  ArrowLeftIcon,
  ArrowUpIcon,
  CheckIcon,
  CircleCheckIcon,
  CircleDotIcon,
  InfoIcon,
  ListTreeIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PlayIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate } from "react-router-dom";
import { AutoScrollTranscript } from "@/components/chat/AutoScrollTranscript";
import { ChatMessages } from "@/components/chat/ChatMessages";
import { ContextPressureNotice } from "@/components/chat/ContextPressureNotice";
import { MarkdownContent } from "@/components/chat/MarkdownContent";
import { ActionBtn, IconBtn, MenuBtn } from "@/components/chat/ui-kit";
import { WorkspaceFileLinkAgentContext } from "@/components/chat/workspace-file-links";
import { confirmRun } from "@/components/harness/settings/actions";
import { Notice } from "@/components/harness/settings/FieldList";
import { SubtaskList } from "@/components/tasks/TaskSubtasks";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  fullscreenDialogContentClass,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useRemoteResource, useSubtasks } from "@/hooks/use-remote-resource";
import { useSessionAgent } from "@/hooks/use-session-agent";
import {
  useAsyncAction,
  useElementWidth,
  useSearchParamPatch,
  useSessionDraft,
} from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { showError } from "@/lib/errors";
import { issueListSearch } from "@/lib/issue-navigation";
import { priorityLabel } from "@/lib/labels";
import { clearSessionDraft, draftStorageKey } from "@/lib/session-draft";
import { agentHasHome, sessionPath } from "@/lib/shell-route";
import { describeTaskOutcome } from "@/lib/task-schedule";
import { cn, formatRelativeTime } from "@/lib/utils";
import { useHarnessStore } from "@/store/harness-store";
import { ResourceError, ResourceLoading } from "../ResourceFeedback";
import { describeIssue, hasTaskResult, isClosedIssue } from "./issue-state";
import { TaskBriefForm } from "./NewTaskView";

type TaskTab = "conversation" | "result" | "activity";
type TaskViewProps = {
  agent: AgentConfig;
  issueId: string;
  onIssuesChanged: () => Promise<unknown>;
  headerTarget: HTMLElement | null;
};

const CLEAR_PANEL = { panel: null, subtask: null, subtaskSession: null, subtaskBefore: null };
const NO_PENDING_TOOLS: ReadonlySet<string> = new Set();

const formatOutcome = (outcome: IssueAttempt["outcome"], completed: string) =>
  outcome === "succeeded" ? completed : describeTaskOutcome(outcome);

export function TaskView(props: TaskViewProps) {
  const { i18n } = useLingui();
  const { agent, issueId } = props;
  const resource = useRemoteResource({
    key: `${agent.id}:${issueId}`,
    load: (s) => api.getIssue(agent.id, issueId, s),
    topics: ["issues"],
  });
  if (!resource.data)
    return (
      <div className="flex flex-col gap-4 p-6">
        {resource.loading && <ResourceLoading label={i18n._("Loading task")} />}
        {resource.error && (
          <ResourceError
            error={resource.error}
            title={i18n._("Unable to load task")}
            onRetry={resource.refresh}
          />
        )}
        <Button asChild variant="link">
          <Link to={`/agents/${agent.id}/tasks`}>
            <Trans>Back to tasks</Trans>
          </Link>
        </Button>
      </div>
    );
  return <TaskWorkspace {...props} issue={resource.data} resource={resource} />;
}

function TaskWorkspace(
  props: TaskViewProps & {
    issue: IssueDetail;
    resource: ReturnType<typeof useRemoteResource<IssueDetail>>;
  },
) {
  const { agent, issue, resource, onIssuesChanged, headerTarget } = props;
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const [params, patchParams] = useSearchParamPatch();
  const [host, width] = useElementWidth<HTMLDivElement>();
  const userId = useHarnessStore((s) => s.activeUserId);
  const action = useAsyncAction();
  const [ui, setUi] = useState({ editing: false, fresh: false, focus: false });
  const patchUi = (next: Partial<typeof ui>) => setUi((cur) => ({ ...cur, ...next }));
  const composerRef = useRef<HTMLTextAreaElement>(null);

  const { running, status, attempts, notes, priority, sessionId } = issue;
  const sourceId = params.get("fromAgent") ?? agent.id;
  const source = useHarnessStore((s) => s.agents.find((a) => a.id === sourceId));
  const fromHome = params.get("from") === "home" && source && agentHasHome(source);
  const listPath = fromHome
    ? `/agents/${source.id}/home`
    : `/agents/${agent.id}/tasks${issueListSearch(params)}`;
  const briefDraftKey = draftStorageKey(userId, agent.id, issue.id, "brief");
  const replyDraftKey = draftStorageKey(userId, agent.id, issue.id, "reply");
  const [message, setMessage] = useSessionDraft(
    replyDraftKey,
    "",
    (v): v is string => typeof v === "string",
  );

  const hasResult = attempts.some(hasTaskResult);
  const [initialTab] = useState<TaskTab>(() =>
    !running && ["in_review", "done"].includes(status) && hasResult ? "result" : "conversation",
  );
  const requestedTab = params.get("view");
  const tab: TaskTab =
    requestedTab === "conversation" || requestedTab === "result" || requestedTab === "activity"
      ? requestedTab
      : initialTab;
  const panel = params.get("panel") ?? (params.has("subtask") ? "subtasks" : undefined);
  const subtaskSession = params.get("subtaskSession") ?? sessionId ?? undefined;
  const subtasks = useSubtasks(subtaskSession);
  const helpers = subtasks.data?.helpers ?? [];
  const activeSubtasks = helpers.filter((h) =>
    ["working", "sleeping", "reporting"].includes(h.status),
  ).length;

  const state = describeIssue(issue);
  const closed = isClosedIssue(issue);
  const queued = status === "queued";
  const waiting = status === "waiting";
  const canEdit = !closed && !running && !queued && !waiting;
  const stopped = issue.lastRunOutcome === "interrupted" || issue.lastRunOutcome === "cancelled";
  const failed = canEdit && issue.lastRunOutcome && issue.lastRunOutcome !== "succeeded";
  const inputRequest =
    !running && ["needs_input", "blocked"].includes(status)
      ? (issue.lastRunDetail ?? issue.verdictSummary ?? attempts[0]?.summary)
      : undefined;
  const attempt = attempts.find((a) => a.id === params.get("run")) ?? attempts.find(hasTaskResult);
  const reviewingEarlier = tab === "result" && attempt && attempt.id !== attempts[0]?.id;

  const closePanel = () => {
    patchUi({ editing: false });
    patchParams(CLEAR_PANEL, true);
  };
  const togglePanel = (name: string) => {
    if (panel === name) return closePanel();
    if (name !== "details") patchUi({ editing: false });
    patchParams({ panel: name }, true);
  };
  const focusReply = () => {
    patchUi({ editing: false, focus: true });
    patchParams({ view: "conversation", ...CLEAR_PANEL }, true);
  };
  const stopEditing = () => {
    clearSessionDraft(briefDraftKey);
    patchUi({ editing: false });
  };

  useEffect(() => {
    if (ui.focus && tab === "conversation") {
      composerRef.current?.focus({ preventScroll: true });
      patchUi({ focus: false });
    }
  }, [ui.focus, tab]);

  const act = (op: () => Promise<unknown>, clearMsg = false) => {
    const sent = message;
    return action.run(async () => {
      try {
        await op();
        if (clearMsg) setMessage((cur) => (cur === sent ? "" : cur));
      } catch (cause) {
        showError(i18n._("Unable to update task"), cause);
      } finally {
        await resource.refresh();
        await onIssuesChanged();
      }
    });
  };
  const actIssue = (fn: (agentId: string, issueId: string) => Promise<unknown>) => () =>
    void act(() => fn(agent.id, issue.id));
  const queueWork = () =>
    act(async () => {
      await api.runIssue(agent.id, issue.id, {
        instructions: message || undefined,
        fresh: ui.fresh,
      });
      patchUi({ fresh: false });
    }, true);
  const saveNote = () => void act(() => api.addIssueNote(agent.id, issue.id, message), true);
  const canSend = !(action.busy || ui.editing) && Boolean(message.trim());
  const canQueue = !closed && !queued && !waiting && status !== "proposed";
  const submitReply = () => {
    if (!canSend) return;
    if (!canQueue) return saveNote();
    void (running
      ? act(() => api.sendIssueUpdate(agent.id, issue.id, message), true)
      : queueWork());
  };

  const actBtn = (
    label: ReactNode,
    onClick: () => void,
    opts?: Partial<ComponentProps<typeof ActionBtn>>,
  ) => <ActionBtn size="default" variant="default" label={label} onClick={onClick} {...opts} />;

  const primaryAction =
    status === "proposed"
      ? actBtn(<Trans>Adopt and queue</Trans>, actIssue(api.adoptIssue), {
          icon: PlayIcon,
          disabled: action.busy || ui.editing,
        })
      : running || waiting
        ? actBtn(<Trans>Stop run</Trans>, actIssue(api.interruptIssue), {
            variant: "outline",
            icon: SquareIcon,
            disabled: action.busy,
          })
        : queued
          ? null
          : closed
            ? actBtn(<Trans>Reopen task</Trans>, actIssue(api.reopenIssue), {
                variant: "outline",
                disabled: action.busy,
              })
            : status === "in_review"
              ? actBtn(<Trans>Accept result</Trans>, actIssue(api.acceptIssue), {
                  icon: CheckIcon,
                  disabled: action.busy || ui.editing || Boolean(reviewingEarlier),
                })
              : status === "needs_input"
                ? actBtn(<Trans>Reply to agent</Trans>, focusReply)
                : actBtn(
                    failed ? i18n._("Retry task") : i18n._("Queue task"),
                    () => void queueWork(),
                    {
                      icon: PlayIcon,
                      disabled: action.busy || ui.editing,
                    },
                  );

  const taskMenuItems: ComponentProps<typeof MenuBtn>["items"] = [
    canEdit && {
      key: "edit",
      label: <Trans>Edit brief</Trans>,
      disabled: action.busy,
      onSelect: () => {
        patchParams({ panel: "details" }, true);
        patchUi({ editing: true });
      },
    },
    Boolean(sessionId) &&
      canEdit && {
        key: "fresh",
        label: ui.fresh
          ? i18n._("Continue this conversation next run")
          : i18n._("Use a fresh conversation next run"),
        onSelect: () => patchUi({ fresh: !ui.fresh }),
      },
    queued && {
      key: "unqueue",
      label: <Trans>Remove from queue</Trans>,
      disabled: action.busy,
      onSelect: actIssue(api.removeIssueFromQueue),
    },
    "sep",
    !closed && {
      key: "cancel",
      label: <Trans>Cancel task</Trans>,
      disabled: action.busy,
      onSelect: () =>
        void confirmRun(
          [
            i18n._("Cancel task?"),
            i18n._("Stop any active run and close this task. You can reopen it later."),
            i18n._("Cancel task"),
          ],
          () => act(() => api.cancelIssue(agent.id, issue.id)),
        ),
    },
    {
      key: "delete",
      label: <Trans>Delete task</Trans>,
      destructive: true,
      disabled: action.busy || running || waiting,
      onSelect: () =>
        void confirmRun(
          [
            i18n._("Delete task?"),
            i18n._("Delete the brief, discussion, saved results, and all conversations."),
            i18n._("Delete"),
          ],
          () =>
            action.run(async () => {
              await api.deleteIssue(agent.id, issue.id);
              clearSessionDraft(briefDraftKey);
              clearSessionDraft(replyDraftKey);
              await onIssuesChanged();
              navigate(listPath);
            }),
          i18n._("Unable to delete task"),
        ),
    },
  ];

  const header = (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
      <div className="flex min-w-0 flex-1 basis-full items-start gap-2 sm:basis-0">
        <Button asChild variant="ghost" size="icon-sm">
          <Link
            to={listPath}
            aria-label={`${fromHome ? source.name : agent.name} / ${fromHome ? i18n._("Home") : i18n._("Tasks")}`}
          >
            <ArrowLeftIcon />
          </Link>
        </Button>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h1
            className="line-clamp-2 text-base font-semibold tracking-tight break-words"
            title={issue.title}
          >
            {issue.title}
          </h1>
          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <span className="flex items-center gap-1.5">
              <state.Icon className={cn("size-3.5", state.className)} />
              {state.label}
            </span>
            {priority !== "normal" && (
              <span>
                <Trans>{priorityLabel(priority)} priority</Trans>
              </span>
            )}
            <span>
              <Trans>Updated {formatRelativeTime(issue.updatedAt)}</Trans>
            </span>
          </div>
        </div>
      </div>
      <div className="flex w-full flex-wrap items-center justify-end gap-1 sm:w-auto">
        {!running &&
          status === "in_review" &&
          tab !== "conversation" &&
          actBtn(<Trans>Request changes</Trans>, focusReply, { variant: "ghost" })}
        {primaryAction}
        <MenuBtn icon={MoreHorizontalIcon} label={i18n._("Task actions")} items={taskMenuItems} />
      </div>
    </div>
  );

  const brief = (
    <div className="flex flex-col gap-5">
      {issue.description && <MarkdownContent content={issue.description} />}
      {issue.criteria.length > 0 && (
        <div className="flex flex-col gap-3">
          <h3 className="text-xs font-medium text-muted-foreground">
            <Trans>Acceptance criteria</Trans>
          </h3>
          <ul className="flex list-disc flex-col gap-2 pl-5 text-sm">
            {issue.criteria.map((c, i) => (
              <li key={i} className="break-words">
                {c}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );

  const placeholder = !canQueue
    ? i18n._("Leave a note…")
    : status === "needs_input"
      ? i18n._("Answer the agent’s question…")
      : status === "in_review"
        ? i18n._("Describe what should change…")
        : i18n._("Reply to the agent…");
  const submitLabel = canQueue
    ? running
      ? i18n._("Send update")
      : status === "in_review"
        ? i18n._("Request changes")
        : i18n._("Send & queue")
    : i18n._("Save note");

  const composerForm = (
    <div className="shrink-0 px-3 pt-2 pb-[calc(0.75rem+var(--safe-bottom))] sm:px-4">
      <form
        aria-label={i18n._("Task reply")}
        className="chat-composer mx-auto flex w-full max-w-[var(--line-width)] flex-col gap-2 rounded-xl border bg-card p-3 shadow-sm"
        onSubmit={(e) => {
          e.preventDefault();
          submitReply();
        }}
      >
        <Textarea
          ref={composerRef}
          id="issue-reply"
          aria-label={i18n._("Message")}
          value={message}
          maxLength={20000}
          className="max-h-40 min-h-16 resize-none border-0 bg-transparent px-1 py-0 shadow-none focus-visible:ring-0"
          placeholder={placeholder}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submitReply();
            }
          }}
        />
        <div className="flex items-center justify-between gap-2">
          <MenuBtn
            icon={MoreHorizontalIcon}
            label={i18n._("Reply options")}
            items={[
              {
                key: "note",
                label: <Trans>Save as note</Trans>,
                disabled: !canSend,
                onSelect: saveNote,
              },
            ]}
          />
          <div className="flex items-center gap-2">
            {ui.fresh && (
              <Badge variant="secondary">
                <Trans>Fresh conversation</Trans>
              </Badge>
            )}
            <Button type="submit" size="sm" disabled={!canSend}>
              {submitLabel}
              <ArrowUpIcon data-icon="inline-end" />
            </Button>
          </div>
        </div>
      </form>
    </div>
  );

  const resultBody = attempt && (
    <div className="mx-auto flex max-w-[var(--line-width)] flex-col gap-6 px-4 py-6">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          <Trans>
            Run {attempts.length - attempts.indexOf(attempt)} ·{" "}
            {formatOutcome(attempt.outcome, i18n._("Completed"))}
          </Trans>
        </span>
        {attempt.finishedAt && <span>{formatRelativeTime(attempt.finishedAt)}</span>}
      </div>
      {reviewingEarlier && (
        <ActionBtn
          variant="outline"
          className="self-start"
          label={<Trans>Latest result</Trans>}
          onClick={() => patchParams({ run: null }, true)}
        />
      )}
      <div key={attempt.id} className="flex min-w-0 flex-col gap-6">
        {attempt.summary && <MarkdownContent content={attempt.summary} />}
        {attempt.evidence && (
          <div className="flex flex-col gap-2">
            <h2 className="text-xs font-medium text-muted-foreground">
              <Trans>Verification & evidence</Trans>
            </h2>
            <MarkdownContent content={attempt.evidence} />
          </div>
        )}
        {issue.delegatedTasks?.length && !reviewingEarlier ? (
          <section className="flex min-w-0 flex-col gap-3">
            <h2 className="text-xs font-medium text-muted-foreground">
              <Trans>Delegated tasks</Trans>
            </h2>
            {issue.delegatedTasks.map((task) => (
              <div key={task.id} className="flex min-w-0 flex-col gap-2 rounded-lg border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Link
                    className="min-w-0 break-words text-sm font-medium hover:underline"
                    to={`/agents/${task.agentId}/tasks/${task.id}`}
                  >
                    {task.agentName} · {task.title}
                  </Link>
                  <Badge variant="outline">{describeIssue(task).label}</Badge>
                </div>
                {task.summary && <MarkdownContent content={task.summary} />}
                {task.evidence && (
                  <div className="flex min-w-0 flex-col gap-1">
                    <h3 className="text-xs font-medium text-muted-foreground">
                      <Trans>Verification & evidence</Trans>
                    </h3>
                    <MarkdownContent content={task.evidence} />
                  </div>
                )}
              </div>
            ))}
          </section>
        ) : null}
        {attempt.snapshot && (attempt.snapshot.files.length > 0 || attempt.snapshot.warning) && (
          <div className="flex min-w-0 flex-col gap-2">
            <h2 className="text-xs font-medium text-muted-foreground">
              <Trans>Files</Trans>
            </h2>
            {attempt.snapshot.files.map((file) => (
              <details key={file.path} className="min-w-0 border-b last:border-0">
                <summary className="flex cursor-pointer items-center gap-2 py-3 text-sm">
                  <span className="min-w-0 flex-1 truncate" title={file.path}>
                    {file.path}
                  </span>
                  <Badge variant="outline">{file.change}</Badge>
                </summary>
                {file.omitted ? (
                  <p className="p-3 text-sm text-muted-foreground">
                    <Trans>Binary content was not captured.</Trans>
                  </p>
                ) : (
                  <div className="grid min-w-0 gap-3 border-t p-3 md:grid-cols-2">
                    {(
                      [
                        ["before", i18n._("Before this run"), i18n._("File did not exist")],
                        ["after", i18n._("After this run"), i18n._("File deleted")],
                      ] as const
                    ).map(([side, label, fallback]) => (
                      <div key={side} className="min-w-0">
                        <p className="mb-2 text-xs font-medium text-muted-foreground">{label}</p>
                        <pre className="max-h-96 overflow-auto rounded-md bg-muted p-3 text-xs">
                          <code>{file[side] ?? fallback}</code>
                        </pre>
                      </div>
                    ))}
                  </div>
                )}
              </details>
            ))}
            {attempt.snapshot.warning && (
              <p className="text-xs text-muted-foreground">{attempt.snapshot.warning}</p>
            )}
          </div>
        )}
      </div>
      {attempt.sessionId && attempt.sessionId !== sessionId ? (
        <Button asChild variant="ghost" size="sm" className="self-start">
          <Link to={sessionPath({ agentId: agent.id, id: attempt.sessionId })}>
            <Trans>View conversation</Trans>
          </Link>
        </Button>
      ) : (
        <ActionBtn
          className="self-start"
          label={<Trans>View conversation</Trans>}
          onClick={() => patchParams({ view: "conversation" }, true)}
        />
      )}
    </div>
  );

  const panelTitle = panel === "details" ? i18n._("Task details") : i18n._("Subtasks");
  const panelInline = width >= 1000;
  const panelClose = (
    <IconBtn
      icon={XIcon}
      label={i18n._("Close {value}", { value: panelTitle.toLowerCase() })}
      onClick={closePanel}
    />
  );
  const panelScroll = (
    <div className={cn("min-h-0 flex-1 overflow-y-auto", panelInline ? "px-5 pb-5" : "pt-3")}>
      {panel === "subtasks" && subtaskSession ? (
        <SubtaskList sessionId={subtaskSession} resource={subtasks} showHeading={false} />
      ) : ui.editing ? (
        <TaskBriefForm
          draftKey={briefDraftKey}
          busy={action.busy}
          initial={{
            title: issue.title,
            description: issue.description,
            criteria: issue.criteria,
            priority,
          }}
          onSave={(draft) =>
            void act(async () => {
              await api.updateIssue(agent.id, issue.id, draft);
              stopEditing();
            })
          }
          onCancel={stopEditing}
        />
      ) : (
        <div className="flex flex-col gap-5">
          {brief}
          {canEdit &&
            actBtn(<Trans>Edit brief</Trans>, () => patchUi({ editing: true }), {
              variant: "outline",
              className: "self-start",
              disabled: action.busy,
            })}
          <span className="text-xs text-muted-foreground">
            <Trans>Priority · {priorityLabel(priority)}</Trans>
          </span>
        </div>
      )}
    </div>
  );
  const sidePanel =
    (panel === "details" || panel === "subtasks") &&
    (panelInline ? (
      <aside key={panel} aria-label={panelTitle} className="flex w-96 shrink-0 flex-col border-l">
        <div className="flex items-center justify-between px-5 py-3">
          <h2 className="text-sm font-medium">{panelTitle}</h2>
          {panelClose}
        </div>
        {panelScroll}
      </aside>
    ) : (
      <Dialog key={panel} open onOpenChange={(open) => !open && closePanel()}>
        <DialogContent
          className={fullscreenDialogContentClass("sm:max-w-xl")}
          aria-describedby={undefined}
          showCloseButton={false}
        >
          <div className="flex items-center justify-between gap-3">
            <DialogTitle>{panelTitle}</DialogTitle>
            {panelClose}
          </div>
          {panelScroll}
        </DialogContent>
      </Dialog>
    ));

  const statusNotice = failed
    ? {
        destructive: true,
        title: stopped ? i18n._("Run stopped") : i18n._("Run failed"),
        body:
          issue.lastRunDetail ??
          (stopped
            ? i18n._("Queue this task to continue.")
            : i18n._("Retry this task to continue.")),
      }
    : inputRequest
      ? { destructive: false, title: i18n._("Needs your input"), body: inputRequest }
      : null;

  const activityEvents = [
    ...attempts.map((a, index) => {
      const number = attempts.length - index;
      return {
        id: a.id,
        at: a.finishedAt ?? a.createdAt,
        Icon: a.outcome === "succeeded" ? CircleCheckIcon : CircleDotIcon,
        title: i18n._("Run {number} · {value}", {
          number,
          value: formatOutcome(a.outcome, i18n._("Completed")),
        }),
        body: (
          <>
            {a.instructions && <MarkdownContent content={a.instructions} />}
            <div className="flex flex-wrap gap-2">
              {hasTaskResult(a) && (
                <ActionBtn
                  variant="outline"
                  label={<Trans>View result</Trans>}
                  aria-label={i18n._("View result for run {number}", { number })}
                  onClick={() => patchParams({ run: a.id, view: "result" }, true)}
                />
              )}
              {a.sessionId && (
                <Button asChild variant="ghost" size="sm">
                  <Link
                    aria-label={i18n._("Open conversation for run {number}", { number })}
                    to={sessionPath({ agentId: issue.agentId, id: a.sessionId })}
                  >
                    <Trans>Open conversation</Trans>
                  </Link>
                </Button>
              )}
            </div>
            <details>
              <summary className="cursor-pointer text-xs text-muted-foreground">
                <Trans>Brief used for this run</Trans>
              </summary>
              <pre className="mt-3 max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">
                {a.brief}
              </pre>
            </details>
          </>
        ),
      };
    }),
    ...notes
      .filter((n) => n.kind !== "result")
      .map((note) => ({
        id: note.id,
        at: note.createdAt,
        Icon: MessageSquareIcon,
        title: note.kind === "note" ? i18n._("Note") : i18n._("Task updated"),
        body: <MarkdownContent content={note.body} />,
      })),
  ].sort((a, b) => b.at - a.at);

  return (
    <WorkspaceFileLinkAgentContext value={agent.id}>
      {headerTarget ? createPortal(header, headerTarget) : header}
      <Tabs
        ref={host}
        value={tab}
        onValueChange={(view) => patchParams({ view }, true)}
        className="flex h-full min-h-0 flex-col gap-0"
      >
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-b px-3 py-1 sm:px-5">
          <TabsList variant="line" aria-label={i18n._("Task views")}>
            <TabsTrigger value="conversation">
              <Trans>Conversation</Trans>
            </TabsTrigger>
            <TabsTrigger value="result" disabled={!hasResult}>
              <Trans>Result</Trans>
            </TabsTrigger>
            <TabsTrigger value="activity">
              <Trans>Activity</Trans>
            </TabsTrigger>
          </TabsList>
          <div className="flex items-center gap-1">
            {Boolean(helpers.length || subtasks.data?.error || subtasks.error) && (
              <ActionBtn
                icon={ListTreeIcon}
                aria-label={i18n._("Subtasks")}
                aria-expanded={panel === "subtasks"}
                onClick={() => togglePanel("subtasks")}
                label={
                  <>
                    <span className="sm:hidden">{helpers.length}</span>
                    <span className="hidden sm:inline">
                      {activeSubtasks
                        ? i18n._("{count} running", { count: activeSubtasks })
                        : i18n._("{count, plural, one {# subtask} other {# subtasks}}", {
                            count: helpers.length,
                          })}
                    </span>
                  </>
                }
              />
            )}
            <ActionBtn
              icon={InfoIcon}
              aria-label={i18n._("Details")}
              aria-expanded={panel === "details"}
              onClick={() => togglePanel("details")}
              label={
                <span className="hidden sm:inline">
                  <Trans>Details</Trans>
                </span>
              }
            />
          </div>
        </div>
        {resource.error && (
          <ResourceError
            error={resource.error}
            title={i18n._("Connection lost")}
            onRetry={resource.refresh}
          />
        )}
        <div className="flex min-h-0 min-w-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <TabsContent
              value="conversation"
              forceMount
              className={cn("flex min-h-0 flex-col", tab !== "conversation" && "hidden")}
            >
              {statusNotice && (
                <div className="mx-auto max-h-48 w-full max-w-[var(--line-width)] shrink-0 overflow-y-auto px-4 pt-4">
                  <Notice destructive={statusNotice.destructive} title={statusNotice.title}>
                    <MarkdownContent content={statusNotice.body} />
                  </Notice>
                </div>
              )}
              {queued && (
                <div className="mx-auto w-full max-w-[var(--line-width)] px-4 pt-4">
                  <Notice title={<Trans>Queued</Trans>}>
                    {issue.queuedInstructions ??
                      i18n._("This task will start when the agent is available.")}
                  </Notice>
                </div>
              )}
              <div className="flex min-h-0 flex-1 flex-col">
                {sessionId ? (
                  <TaskConversation
                    key={sessionId}
                    agent={agent}
                    sessionId={sessionId}
                    notes={notes}
                  />
                ) : (
                  <div className="min-h-0 flex-1 overflow-y-auto">
                    <div className="mx-auto flex max-w-[var(--line-width)] flex-col gap-6 px-4 py-6">
                      {brief}
                      {notes
                        .filter((n) => n.kind === "note")
                        .map((n) => (
                          <MarkdownContent key={n.id} content={n.body} />
                        ))}
                    </div>
                  </div>
                )}
              </div>
              {composerForm}
            </TabsContent>
            <TabsContent
              value="result"
              forceMount
              className={cn("min-h-0 overflow-y-auto", tab !== "result" && "hidden")}
            >
              {resultBody}
            </TabsContent>
            <TabsContent
              value="activity"
              forceMount
              className={cn("min-h-0 overflow-y-auto", tab !== "activity" && "hidden")}
            >
              <ol className="mx-auto flex max-w-[var(--line-width)] flex-col px-4">
                {activityEvents.map(({ id, at, Icon, title, body }) => (
                  <li key={id} className="flex min-w-0 gap-3 border-b py-5 last:border-0">
                    <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <div className="flex min-w-0 flex-1 flex-col gap-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-sm font-medium">{title}</h3>
                        <time
                          className="text-xs text-muted-foreground"
                          dateTime={new Date(at).toISOString()}
                        >
                          {formatRelativeTime(at)}
                        </time>
                      </div>
                      {body}
                    </div>
                  </li>
                ))}
                {!activityEvents.length && (
                  <li className="py-5 text-sm text-muted-foreground">
                    <Trans>No activity yet.</Trans>
                  </li>
                )}
              </ol>
            </TabsContent>
          </div>
          {sidePanel}
        </div>
      </Tabs>
    </WorkspaceFileLinkAgentContext>
  );
}

function TaskConversation(props: { agent: AgentConfig; sessionId: string; notes: IssueNote[] }) {
  const { i18n } = useLingui();
  const { agent, sessionId, notes } = props;
  const modelRefs = useHarnessStore((s) => s.modelRefs);
  const { data, error, refresh } = useRemoteResource({
    key: `conversation:${sessionId}`,
    topics: ["sessions"],
    load: (signal) => api.getSessionConnection(sessionId, signal),
  });
  const session = data?.session;
  const modelRef = modelRefs.find((m) => m.id === session?.modelRefId);
  if (!session)
    return error ? (
      <ResourceError
        error={error}
        title={i18n._("Unable to load conversation")}
        onRetry={refresh}
      />
    ) : (
      <ResourceLoading label={i18n._("Connecting to conversation")} />
    );
  return modelRef ? (
    <ConnectedConversation agent={agent} session={session} modelRef={modelRef} notes={notes} />
  ) : (
    <TaskTranscript
      agentId={agent.id}
      sessionId={sessionId}
      notes={notes}
      messages={session.messages}
      pendingToolCalls={NO_PENDING_TOOLS}
      isStreaming={false}
    />
  );
}

function ConnectedConversation(props: {
  agent: AgentConfig;
  session: Session;
  modelRef: ModelRef;
  notes: IssueNote[];
}) {
  const { i18n } = useLingui();
  const { agent: config, session, modelRef, notes } = props;
  const { agent, snapshot } = useSessionAgent(config, session, modelRef);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
      {snapshot.errorMessage && !snapshot.isStreaming && (
        <ResourceError
          error={snapshot.errorMessage}
          title={i18n._("Unable to refresh conversation")}
          onRetry={() => void agent?.refreshHome()}
        />
      )}
      {snapshot.contextPressure && <ContextPressureNotice pressure={snapshot.contextPressure} />}
      <TaskTranscript
        agentId={config.id}
        sessionId={session.id}
        notes={notes}
        messages={snapshot.messages}
        streamingMessage={snapshot.streamingMessage}
        pendingToolCalls={snapshot.pendingToolCalls}
        nestedTools={snapshot.nestedTools}
        isStreaming={snapshot.isStreaming}
      />
    </div>
  );
}

function TaskTranscript({
  notes,
  messages,
  ...chat
}: ComponentProps<typeof ChatMessages> & { sessionId: string; notes: IssueNote[] }) {
  const { i18n } = useLingui();
  const merged: AgentMessage[] = [...messages];
  for (const note of notes) {
    if (note.kind !== "note" || note.delivery === "delivered") continue;
    const label =
      note.delivery === "queued"
        ? i18n._("Update queued")
        : note.delivery === "not_delivered"
          ? i18n._("Update saved · Not delivered")
          : i18n._("Saved note");
    const index = merged.findIndex(
      (m) => "timestamp" in m && typeof m.timestamp === "number" && m.timestamp > note.createdAt,
    );
    merged.splice(index < 0 ? merged.length : index, 0, {
      role: "user",
      content: `${label}\n\n${note.body}`,
      timestamp: note.createdAt,
    });
  }
  return (
    <AutoScrollTranscript
      scrollAttr="data-task-conversation"
      scrollResetKey={chat.sessionId}
      renderKey={`${merged.length}:${chat.streamingMessage ? 1 : 0}`}
      isStreaming={Boolean(chat.isStreaming)}
    >
      {() => <ChatMessages {...chat} messages={merged} />}
    </AutoScrollTranscript>
  );
}
