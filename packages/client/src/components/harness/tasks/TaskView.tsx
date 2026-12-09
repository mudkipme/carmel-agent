import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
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
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate } from "react-router-dom";
import type { AgentConfig, IssueAttempt, IssueDetail } from "@carmel-agent/shared";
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
import { useElementWidth } from "@/hooks/use-element-width";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useSessionDraft } from "@/hooks/use-session-draft";
import { useSubtasks } from "@/hooks/use-subtasks";
import { useAsyncAction, useSearchParamPatch } from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { showError } from "@/lib/errors";
import { issueListSearch } from "@/lib/issue-navigation";
import { priorityLabel } from "@/lib/labels";
import { clearSessionDraft, draftStorageKey } from "@/lib/session-draft";
import { sessionPath } from "@/lib/shell-route";
import { describeTaskOutcome } from "@/lib/task-schedule";
import { cn, formatRelativeTime } from "@/lib/utils";
import { useHarnessStore } from "@/store/harness-store";
import { ResourceError, ResourceLoading } from "../ResourceFeedback";
import { describeIssue, hasTaskResult, isClosedIssue } from "./issue-state";
import { TaskBriefForm } from "./NewTaskView";
import { TaskConversation } from "./TaskConversation";

type TaskTab = "conversation" | "result" | "activity";
const clearPanelParams = { panel: null, subtask: null, subtaskSession: null, subtaskBefore: null };

export function TaskView({
  agent,
  issueId,
  onIssuesChanged,
  headerTarget,
}: {
  agent: AgentConfig;
  issueId: string;
  onIssuesChanged: () => Promise<unknown>;
  headerTarget: HTMLElement | null;
}) {
  const { i18n } = useLingui();
  const resource = useRemoteResource({
    key: `${agent.id}:${issueId}`,
    load: (s) => api.getIssue(agent.id, issueId, s),
    topics: ["issues"],
  });
  if (!resource.data)
    return (
      <div className="flex flex-col gap-4 p-6">
        {resource.loading ? <ResourceLoading label={i18n._("Loading task")} /> : null}
        {resource.error ? (
          <ResourceError
            error={resource.error}
            title={i18n._("Unable to load task")}
            onRetry={resource.refresh}
          />
        ) : null}
        <Button asChild variant="link">
          <Link to={`/agents/${agent.id}/tasks`}>
            <Trans>Back to tasks</Trans>
          </Link>
        </Button>
      </div>
    );
  return (
    <TaskWorkspace
      agent={agent}
      issue={resource.data}
      resource={resource}
      onIssuesChanged={onIssuesChanged}
      headerTarget={headerTarget}
    />
  );
}

function TaskWorkspace({
  agent,
  issue,
  resource,
  onIssuesChanged,
  headerTarget,
}: {
  agent: AgentConfig;
  issue: IssueDetail;
  resource: ReturnType<typeof useRemoteResource<IssueDetail>>;
  onIssuesChanged: () => Promise<unknown>;
  headerTarget: HTMLElement | null;
}) {
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const [params, patchParams] = useSearchParamPatch();
  const [host, width] = useElementWidth<HTMLDivElement>();
  const fromHome = params.get("from") === "home";
  const listPath = fromHome
    ? `/agents/${agent.id}/home`
    : `/agents/${agent.id}/tasks${issueListSearch(params)}`;
  const userId = useHarnessStore((s) => s.activeUserId);
  const briefDraftKey = draftStorageKey(userId, agent.id, issue.id, "brief");
  const replyDraftKey = draftStorageKey(userId, agent.id, issue.id, "reply");
  const hasResult = issue.attempts.some(hasTaskResult);
  const [initialTab] = useState<TaskTab>(() =>
    !issue.running && ["in_review", "done"].includes(issue.status) && hasResult
      ? "result"
      : "conversation",
  );
  const requestedTab = params.get("view");
  const tab: TaskTab =
    requestedTab === "conversation" || requestedTab === "result" || requestedTab === "activity"
      ? requestedTab
      : initialTab;
  const panel = params.get("panel") ?? (params.has("subtask") ? "subtasks" : undefined);
  const action = useAsyncAction();
  const [ui, setUi] = useState({ editing: false, fresh: false, focusRequested: false });
  const patchUi = (next: Partial<typeof ui>) => setUi((cur) => ({ ...cur, ...next }));
  const [message, setMessage] = useSessionDraft(
    replyDraftKey,
    "",
    (v): v is string => typeof v === "string",
  );
  const composer = useRef<HTMLTextAreaElement>(null);
  const subtaskSession = params.get("subtaskSession") ?? issue.sessionId ?? undefined;
  const subtasks = useSubtasks(subtaskSession);
  const state = describeIssue(issue);
  const closed = isClosedIssue(issue);
  const queued = issue.status === "queued";
  const canEdit = !closed && !issue.running && !queued;
  const stopped = issue.lastRunOutcome === "interrupted" || issue.lastRunOutcome === "cancelled";
  const failed = !issue.running && issue.lastRunOutcome && issue.lastRunOutcome !== "succeeded";
  const inputRequest =
    !issue.running && ["needs_input", "blocked"].includes(issue.status)
      ? (issue.lastRunDetail ?? issue.verdictSummary ?? issue.attempts[0]?.summary)
      : undefined;
  const attempt =
    issue.attempts.find((a) => a.id === params.get("run")) ?? issue.attempts.find(hasTaskResult);
  const reviewingEarlier = tab === "result" && attempt && attempt.id !== issue.attempts[0]?.id;
  const subtaskCount = subtasks.data?.helpers.length ?? 0;
  const activeSubtasks =
    subtasks.data?.helpers.filter((h) => ["working", "sleeping", "reporting"].includes(h.status))
      .length ?? 0;

  const closePanel = () => {
    patchUi({ editing: false });
    patchParams(clearPanelParams, true);
  };
  const openPanel = (name: string) => {
    if (name !== "details") patchUi({ editing: false });
    patchParams({ panel: name }, true);
  };
  const selectTab = (view: string) => patchParams({ view }, true);
  const focusReply = () => {
    patchUi({ editing: false, focusRequested: true });
    patchParams({ view: "conversation", ...clearPanelParams }, true);
  };

  useEffect(() => {
    if (ui.focusRequested && tab === "conversation") {
      composer.current?.focus({ preventScroll: true });
      patchUi({ focusRequested: false });
    }
  }, [ui.focusRequested, tab]);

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
  const onSend =
    closed || queued
      ? undefined
      : () =>
          void (issue.running
            ? act(() => api.sendIssueUpdate(agent.id, issue.id, message), true)
            : queueWork());
  const submitReply = () => canSend && (onSend ?? saveNote)();

  const primaryAction = issue.running ? (
    <ActionBtn
      variant="outline"
      size="default"
      icon={SquareIcon}
      label={<Trans>Stop run</Trans>}
      disabled={action.busy}
      onClick={() => void act(() => api.interruptIssue(agent.id, issue.id))}
    />
  ) : queued ? null : closed ? (
    <ActionBtn
      variant="outline"
      size="default"
      label={<Trans>Reopen task</Trans>}
      disabled={action.busy}
      onClick={() => void act(() => api.reopenIssue(agent.id, issue.id))}
    />
  ) : issue.status === "in_review" ? (
    <>
      {tab !== "conversation" ? (
        <ActionBtn size="default" label={<Trans>Request changes</Trans>} onClick={focusReply} />
      ) : null}
      <ActionBtn
        variant="default"
        size="default"
        icon={CheckIcon}
        label={<Trans>Accept result</Trans>}
        disabled={action.busy || ui.editing || Boolean(reviewingEarlier)}
        onClick={() => void act(() => api.acceptIssue(agent.id, issue.id))}
      />
    </>
  ) : issue.status === "needs_input" ? (
    <ActionBtn
      variant="default"
      size="default"
      label={<Trans>Reply to agent</Trans>}
      onClick={focusReply}
    />
  ) : (
    <ActionBtn
      variant="default"
      size="default"
      icon={PlayIcon}
      label={failed ? i18n._("Retry task") : i18n._("Queue task")}
      disabled={action.busy || ui.editing}
      onClick={() => void queueWork()}
    />
  );

  const header = (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
      <div className="flex min-w-0 flex-1 basis-full items-start gap-2 sm:basis-0">
        <Button asChild variant="ghost" size="icon-sm">
          <Link
            to={listPath}
            aria-label={`${agent.name} / ${fromHome ? i18n._("Home") : i18n._("Tasks")}`}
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
            {issue.priority !== "normal" ? (
              <span>
                <Trans>{priorityLabel(issue.priority)} priority</Trans>
              </span>
            ) : null}
            <span>
              <Trans>Updated {formatRelativeTime(issue.updatedAt)}</Trans>
            </span>
          </div>
        </div>
      </div>
      <div className="flex w-full flex-wrap items-center justify-end gap-1 sm:w-auto">
        {primaryAction}
        <MenuBtn
          icon={MoreHorizontalIcon}
          label={i18n._("Task actions")}
          items={[
            canEdit && {
              key: "edit",
              label: <Trans>Edit brief</Trans>,
              disabled: action.busy,
              onSelect: () => {
                openPanel("details");
                patchUi({ editing: true });
              },
            },
            Boolean(issue.sessionId) &&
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
              onSelect: () => void act(() => api.removeIssueFromQueue(agent.id, issue.id)),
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
              disabled: action.busy || issue.running,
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
          ]}
        />
      </div>
    </div>
  );

  const brief = (
    <div className="flex flex-col gap-5">
      {issue.description ? <MarkdownContent content={issue.description} /> : null}
      {issue.criteria.length ? (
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
      ) : null}
    </div>
  );

  return (
    <WorkspaceFileLinkAgentContext value={agent.id}>
      {headerTarget ? createPortal(header, headerTarget) : header}
      <Tabs
        ref={host}
        value={tab}
        onValueChange={selectTab}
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
            {subtaskCount || subtasks.data?.error || subtasks.error ? (
              <ActionBtn
                icon={ListTreeIcon}
                aria-label={i18n._("Subtasks")}
                aria-expanded={panel === "subtasks"}
                onClick={() => (panel === "subtasks" ? closePanel() : openPanel("subtasks"))}
                label={
                  <>
                    <span className="sm:hidden">{subtaskCount}</span>
                    <span className="hidden sm:inline">
                      {activeSubtasks
                        ? i18n._("{count} running", { count: activeSubtasks })
                        : i18n._("{count, plural, one {# subtask} other {# subtasks}}", {
                            count: subtaskCount,
                          })}
                    </span>
                  </>
                }
              />
            ) : null}
            <ActionBtn
              icon={InfoIcon}
              aria-label={i18n._("Details")}
              aria-expanded={panel === "details"}
              onClick={() => (panel === "details" ? closePanel() : openPanel("details"))}
              label={
                <span className="hidden sm:inline">
                  <Trans>Details</Trans>
                </span>
              }
            />
          </div>
        </div>
        {resource.error ? (
          <ResourceError
            error={resource.error}
            title={i18n._("Connection lost")}
            onRetry={resource.refresh}
          />
        ) : null}
        <div className="flex min-h-0 min-w-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <TabsContent
              value="conversation"
              forceMount
              className={cn("flex min-h-0 flex-col", tab !== "conversation" && "hidden")}
            >
              {failed || inputRequest ? (
                <div className="mx-auto max-h-48 w-full max-w-[var(--line-width)] shrink-0 overflow-y-auto px-4 pt-4">
                  <Notice
                    destructive={Boolean(failed)}
                    title={
                      failed
                        ? stopped
                          ? i18n._("Run stopped")
                          : i18n._("Run failed")
                        : i18n._("Needs your input")
                    }
                  >
                    <MarkdownContent
                      content={
                        failed
                          ? (issue.lastRunDetail ??
                            (stopped
                              ? i18n._("Queue this task to continue.")
                              : i18n._("Retry this task to continue.")))
                          : inputRequest!
                      }
                    />
                  </Notice>
                </div>
              ) : null}
              {queued ? (
                <div className="mx-auto w-full max-w-[var(--line-width)] px-4 pt-4">
                  <Notice title={<Trans>Queued</Trans>}>
                    {issue.queuedInstructions ??
                      i18n._("This task will start when the agent is available.")}
                  </Notice>
                </div>
              ) : null}
              <div className="flex min-h-0 flex-1 flex-col">
                {issue.sessionId ? (
                  <TaskConversation
                    key={issue.sessionId}
                    agent={agent}
                    sessionId={issue.sessionId}
                    notes={issue.notes}
                  />
                ) : (
                  <div className="min-h-0 flex-1 overflow-y-auto">
                    <div className="mx-auto flex max-w-[var(--line-width)] flex-col gap-6 px-4 py-6">
                      {brief}
                      {issue.notes
                        .filter((n) => n.kind === "note")
                        .map((n) => (
                          <MarkdownContent key={n.id} content={n.body} />
                        ))}
                    </div>
                  </div>
                )}
              </div>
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
                    ref={composer}
                    id="issue-reply"
                    aria-label={i18n._("Message")}
                    value={message}
                    maxLength={20000}
                    className="max-h-40 min-h-16 resize-none border-0 bg-transparent px-1 py-0 shadow-none focus-visible:ring-0"
                    placeholder={
                      closed || queued
                        ? i18n._("Leave a note…")
                        : issue.status === "needs_input"
                          ? i18n._("Answer the agent’s question…")
                          : issue.status === "in_review"
                            ? i18n._("Describe what should change…")
                            : i18n._("Reply to the agent…")
                    }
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
                      {ui.fresh ? (
                        <Badge variant="secondary">
                          <Trans>Fresh conversation</Trans>
                        </Badge>
                      ) : null}
                      <Button type="submit" size="sm" disabled={!canSend}>
                        {onSend
                          ? issue.running
                            ? i18n._("Send update")
                            : issue.status === "in_review"
                              ? i18n._("Request changes")
                              : i18n._("Send & queue")
                          : i18n._("Save note")}
                        <ArrowUpIcon data-icon="inline-end" />
                      </Button>
                    </div>
                  </div>
                </form>
              </div>
            </TabsContent>
            <TabsContent
              value="result"
              forceMount
              className={cn("min-h-0 overflow-y-auto", tab !== "result" && "hidden")}
            >
              {attempt ? (
                <div className="mx-auto flex max-w-[var(--line-width)] flex-col gap-6 px-4 py-6">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>
                      <Trans>
                        Run {issue.attempts.length - issue.attempts.indexOf(attempt)} ·{" "}
                        {attempt.outcome === "succeeded"
                          ? i18n._("Completed")
                          : describeTaskOutcome(attempt.outcome)}
                      </Trans>
                    </span>
                    {attempt.finishedAt ? (
                      <span>{formatRelativeTime(attempt.finishedAt)}</span>
                    ) : null}
                  </div>
                  {reviewingEarlier ? (
                    <ActionBtn
                      variant="outline"
                      className="self-start"
                      label={<Trans>Latest result</Trans>}
                      onClick={() => patchParams({ run: null }, true)}
                    />
                  ) : null}
                  <TaskResult key={attempt.id} attempt={attempt} />
                  {attempt.sessionId && attempt.sessionId !== issue.sessionId ? (
                    <Button asChild variant="ghost" size="sm" className="self-start">
                      <Link to={sessionPath({ agentId: agent.id, id: attempt.sessionId })}>
                        <Trans>View conversation</Trans>
                      </Link>
                    </Button>
                  ) : (
                    <ActionBtn
                      className="self-start"
                      label={<Trans>View conversation</Trans>}
                      onClick={() => selectTab("conversation")}
                    />
                  )}
                </div>
              ) : null}
            </TabsContent>
            <TabsContent
              value="activity"
              forceMount
              className={cn("min-h-0 overflow-y-auto", tab !== "activity" && "hidden")}
            >
              <div className="mx-auto max-w-[var(--line-width)] px-4">
                <TaskActivity
                  issue={issue}
                  onViewResult={(id) => patchParams({ run: id, view: "result" }, true)}
                />
              </div>
            </TabsContent>
          </div>
          {panel === "details" || panel === "subtasks" ? (
            <TaskPanel
              key={panel}
              title={panel === "details" ? i18n._("Task details") : i18n._("Subtasks")}
              inline={width >= 1000}
              onClose={closePanel}
            >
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
                    priority: issue.priority,
                  }}
                  onSave={(draft) =>
                    void act(async () => {
                      await api.updateIssue(agent.id, issue.id, draft);
                      clearSessionDraft(briefDraftKey);
                      patchUi({ editing: false });
                    })
                  }
                  onCancel={() => {
                    clearSessionDraft(briefDraftKey);
                    patchUi({ editing: false });
                  }}
                />
              ) : (
                <div className="flex flex-col gap-5">
                  {brief}
                  {canEdit ? (
                    <ActionBtn
                      variant="outline"
                      size="default"
                      className="self-start"
                      disabled={action.busy}
                      label={<Trans>Edit brief</Trans>}
                      onClick={() => patchUi({ editing: true })}
                    />
                  ) : null}
                  <span className="text-xs text-muted-foreground">
                    <Trans>Priority · {priorityLabel(issue.priority)}</Trans>
                  </span>
                </div>
              )}
            </TaskPanel>
          ) : null}
        </div>
      </Tabs>
    </WorkspaceFileLinkAgentContext>
  );
}

function TaskPanel({
  title,
  inline,
  onClose,
  children,
}: {
  title: string;
  inline: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const { i18n } = useLingui();
  const close = (
    <IconBtn
      icon={XIcon}
      label={i18n._("Close {value}", { value: title.toLowerCase() })}
      onClick={onClose}
    />
  );
  return inline ? (
    <aside aria-label={title} className="flex w-96 shrink-0 flex-col border-l">
      <div className="flex items-center justify-between px-5 py-3">
        <h2 className="text-sm font-medium">{title}</h2>
        {close}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5">{children}</div>
    </aside>
  ) : (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className={fullscreenDialogContentClass("sm:max-w-xl")}
        aria-describedby={undefined}
        showCloseButton={false}
      >
        <div className="flex items-center justify-between gap-3">
          <DialogTitle>{title}</DialogTitle>
          {close}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto pt-3">{children}</div>
      </DialogContent>
    </Dialog>
  );
}

function TaskResult({ attempt }: { attempt: IssueAttempt }) {
  const { i18n } = useLingui();
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {attempt.summary ? <MarkdownContent content={attempt.summary} /> : null}
      {attempt.evidence ? (
        <div className="flex flex-col gap-2">
          <h2 className="text-xs font-medium text-muted-foreground">
            <Trans>Verification & evidence</Trans>
          </h2>
          <MarkdownContent content={attempt.evidence} />
        </div>
      ) : null}
      {attempt.snapshot && (attempt.snapshot.files.length || attempt.snapshot.warning) ? (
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
                  {(["before", "after"] as const).map((side) => (
                    <div key={side} className="min-w-0">
                      <p className="mb-2 text-xs font-medium text-muted-foreground">
                        {side === "before" ? i18n._("Before this run") : i18n._("After this run")}
                      </p>
                      <pre className="max-h-96 overflow-auto rounded-md bg-muted p-3 text-xs">
                        <code>
                          {file[side] ??
                            (side === "before"
                              ? i18n._("File did not exist")
                              : i18n._("File deleted"))}
                        </code>
                      </pre>
                    </div>
                  ))}
                </div>
              )}
            </details>
          ))}
          {attempt.snapshot.warning ? (
            <p className="text-xs text-muted-foreground">{attempt.snapshot.warning}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function TaskActivity({
  issue,
  onViewResult,
}: {
  issue: IssueDetail;
  onViewResult: (id: string) => void;
}) {
  const { i18n } = useLingui();
  const events = [
    ...issue.attempts.map((attempt, index) => ({
      kind: "run" as const,
      id: attempt.id,
      at: attempt.finishedAt ?? attempt.createdAt,
      attempt,
      number: issue.attempts.length - index,
    })),
    ...issue.notes
      .filter((n) => n.kind !== "result")
      .map((note) => ({ kind: "note" as const, id: note.id, at: note.createdAt, note })),
  ].sort((a, b) => b.at - a.at);

  return (
    <ol className="flex flex-col">
      {events.map((event) => (
        <li key={event.id} className="flex min-w-0 gap-3 border-b py-5 last:border-0">
          {event.kind === "run" ? (
            event.attempt.outcome === "succeeded" ? (
              <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            ) : (
              <CircleDotIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            )
          ) : (
            <MessageSquareIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          )}
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-medium">
                {event.kind === "run"
                  ? i18n._("Run {number} · {value}", {
                      number: event.number,
                      value:
                        event.attempt.outcome === "succeeded"
                          ? i18n._("Completed")
                          : describeTaskOutcome(event.attempt.outcome),
                    })
                  : event.note.kind === "note"
                    ? i18n._("Note")
                    : i18n._("Task updated")}
              </h3>
              <time
                className="text-xs text-muted-foreground"
                dateTime={new Date(event.at).toISOString()}
              >
                {formatRelativeTime(event.at)}
              </time>
            </div>
            {event.kind === "run" ? (
              <>
                {event.attempt.instructions ? (
                  <MarkdownContent content={event.attempt.instructions} />
                ) : null}
                <div className="flex flex-wrap gap-2">
                  {hasTaskResult(event.attempt) ? (
                    <ActionBtn
                      variant="outline"
                      label={<Trans>View result</Trans>}
                      aria-label={i18n._("View result for run {number}", { number: event.number })}
                      onClick={() => onViewResult(event.id)}
                    />
                  ) : null}
                  {event.attempt.sessionId ? (
                    <Button asChild variant="ghost" size="sm">
                      <Link
                        aria-label={i18n._("Open conversation for run {number}", {
                          number: event.number,
                        })}
                        to={sessionPath({ agentId: issue.agentId, id: event.attempt.sessionId })}
                      >
                        <Trans>Open conversation</Trans>
                      </Link>
                    </Button>
                  ) : null}
                </div>
                <details>
                  <summary className="cursor-pointer text-xs text-muted-foreground">
                    <Trans>Brief used for this run</Trans>
                  </summary>
                  <pre className="mt-3 max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">
                    {event.attempt.brief}
                  </pre>
                </details>
              </>
            ) : (
              <MarkdownContent content={event.note.body} />
            )}
          </div>
        </li>
      ))}
      {!events.length ? (
        <li className="py-5 text-sm text-muted-foreground">
          <Trans>No activity yet.</Trans>
        </li>
      ) : null}
    </ol>
  );
}
