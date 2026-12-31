import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import {
  CalendarClockIcon,
  ClockIcon,
  HistoryIcon,
  MessageSquareIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import {
  agentTaskCreateSchema,
  type AgentConfig,
  type AgentTask,
  type AgentTaskCreateCommand,
} from "@carmel-agent/shared";
import { ActionBtn, IconBtn } from "@/components/chat/ui-kit";
import { EmptyState, PageHeader } from "./form-primitives";
import { ResourceError, ResourceLoading } from "./ResourceFeedback";
import { confirmRun } from "./settings/actions";
import { FieldList, FormActions } from "./settings/FieldList";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useAsyncAction, useSearchParamPatch, useSessionDraft } from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { showError } from "@/lib/errors";
import { platformLabel, statusLabel } from "@/lib/labels";
import { clearSessionDraft, draftStorageKey } from "@/lib/session-draft";
import { sessionPath } from "@/lib/shell-route";
import {
  describeTaskOutcome,
  describeTaskSchedule,
  describeTaskState,
  emptyTaskDraft,
  formatTaskTime,
  localTimezone,
  taskDraft,
} from "@/lib/task-schedule";
import { cn } from "@/lib/utils";
import { useHarnessStore } from "@/store/harness-store";

const statusLabels: Record<AgentTask["status"], string> = {
  active: /*i18n*/ "Scheduled",
  paused: /*i18n*/ "Paused",
  completed: /*i18n*/ "Completed",
  disabled: /*i18n*/ "Disabled",
};

const isTaskDraft = (v: unknown): v is AgentTaskCreateCommand =>
  Boolean(
    v &&
    typeof v === "object" &&
    "name" in v &&
    typeof v.name === "string" &&
    "prompt" in v &&
    typeof v.prompt === "string" &&
    "scheduleValue" in v &&
    typeof v.scheduleValue === "string" &&
    agentTaskCreateSchema.safeParse({
      ...v,
      name: "Draft",
      prompt: "Draft",
      scheduleValue: "Pending",
    }).success,
  );

export function AgentSchedulesPage({ agent }: { agent: AgentConfig }) {
  const { i18n } = useLingui();
  const userId = useHarnessStore((s) => s.activeUserId);
  const tasks = useRemoteResource({
    key: `tasks:${agent.id}`,
    load: (s) => api.listAgentTasks(agent.id, s),
    topics: ["tasks"],
  });
  const [editor, setEditor] = useState<{ id?: string; initial: AgentTaskCreateCommand }>();
  const action = useAsyncAction();
  const [params, patchParams] = useSearchParamPatch();
  const historyTaskId = params.get("task") ?? undefined;
  const setHistoryTaskId = (id?: string) => patchParams({ task: id ?? null }, true);
  const [historyRevision, setHistoryRevision] = useState(0);
  const draftKey = draftStorageKey(userId, agent.id, "task", editor?.id ?? "new");

  const act = (op: () => Promise<unknown>, title: string) =>
    action.run(async () => {
      try {
        await op();
        await tasks.refresh();
      } catch (error) {
        showError(title, error);
      }
    });
  const closeEditor = () => {
    clearSessionDraft(draftKey);
    setEditor(undefined);
  };

  return (
    <div className="h-full min-w-0 overflow-y-auto px-4 py-4 sm:px-6">
      <div className="mx-auto flex min-w-0 max-w-5xl flex-col gap-4">
        <PageHeader
          title={i18n._("Schedules")}
          icon={CalendarClockIcon}
          actions={
            <ActionBtn
              variant="default"
              size="default"
              icon={PlusIcon}
              disabled={action.busy || Boolean(editor)}
              label={<Trans>New schedule</Trans>}
              onClick={() => setEditor({ initial: emptyTaskDraft() })}
            />
          }
        />
        {tasks.error ? (
          <ResourceError
            error={tasks.error}
            title={i18n._("Unable to load schedules")}
            onRetry={tasks.refresh}
          />
        ) : null}
        {editor ? (
          <TaskForm
            key={editor.id ?? "new"}
            initial={editor.initial}
            editing={Boolean(editor.id)}
            draftKey={draftKey}
            busy={action.busy}
            onCancel={closeEditor}
            onSave={(draft) =>
              act(
                async () => {
                  if (editor.id)
                    await api.updateAgentTask(agent.id, editor.id, {
                      ...draft,
                      notifyPlatform: draft.notifyPlatform ?? null,
                    });
                  else await api.createAgentTask(agent.id, draft);
                  closeEditor();
                },
                editor.id ? i18n._("Unable to save schedule") : i18n._("Unable to create schedule"),
              )
            }
          />
        ) : null}
        {tasks.loading ? (
          <ResourceLoading label={i18n._("Loading schedules")} />
        ) : tasks.data?.length === 0 && !tasks.error ? (
          <EmptyState
            className="min-h-48 border"
            icon={<CalendarClockIcon />}
            title={<Trans>No schedules</Trans>}
            description={<Trans>Run this agent on a schedule while the server is running.</Trans>}
          />
        ) : (
          <ul className="flex min-w-0 flex-col gap-3">
            {tasks.data?.map((task) => (
              <li
                key={task.id}
                className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-3"
              >
                <div className="flex min-w-0 flex-col gap-4">
                  <div className="min-w-0 flex-1">
                    <div className="mb-2">
                      <Badge variant={task.status === "disabled" ? "destructive" : "secondary"}>
                        {task.status === "paused" ? <PauseIcon /> : <ClockIcon />}
                        {i18n._(statusLabels[task.status])}
                      </Badge>
                    </div>
                    <h2 className="text-sm font-medium break-words">{task.name}</h2>
                    <p className="mt-1 text-sm break-words text-muted-foreground">
                      {describeTaskSchedule(task)}
                    </p>
                    {task.status === "active" || task.status === "disabled" || task.lastRunAt ? (
                      <p className="mt-1 text-xs break-words text-muted-foreground">
                        {describeTaskState(task)}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1 border-t border-border/60 pt-2">
                    <ActionBtn
                      variant="outline"
                      icon={PlayIcon}
                      label={<Trans>Run now</Trans>}
                      aria-label={i18n._("Run {name} now", { name: task.name })}
                      disabled={action.busy}
                      onClick={() =>
                        void act(async () => {
                          const res = await api.runAgentTaskNow(agent.id, task.id);
                          if (res.outcome !== "running")
                            throw new Error(res.detail ?? i18n._("The schedule did not run."));
                          setHistoryTaskId(task.id);
                          setHistoryRevision((r) => r + 1);
                        }, i18n._("Unable to run schedule"))
                      }
                    />
                    <ActionBtn
                      variant={historyTaskId === task.id ? "secondary" : "ghost"}
                      icon={HistoryIcon}
                      label={<Trans>History</Trans>}
                      aria-label={i18n._("Run history for {name}", { name: task.name })}
                      aria-expanded={historyTaskId === task.id}
                      onClick={() =>
                        setHistoryTaskId(historyTaskId === task.id ? undefined : task.id)
                      }
                    />
                    {task.status !== "completed" && (
                      <ActionBtn
                        label={task.status === "active" ? i18n._("Pause") : i18n._("Resume")}
                        disabled={action.busy}
                        onClick={() =>
                          void act(
                            () =>
                              api.updateAgentTask(agent.id, task.id, {
                                status: task.status === "active" ? "paused" : "active",
                              }),
                            i18n._("Unable to save schedule"),
                          )
                        }
                      />
                    )}
                    <ActionBtn
                      icon={PencilIcon}
                      label={<Trans>Edit</Trans>}
                      aria-label={i18n._("Edit {name}", { name: task.name })}
                      disabled={action.busy || Boolean(editor)}
                      onClick={() => setEditor({ id: task.id, initial: taskDraft(task) })}
                    />
                    <IconBtn
                      icon={Trash2Icon}
                      className="ml-auto"
                      label={i18n._("Delete {name}", { name: task.name })}
                      disabled={action.busy}
                      onClick={() =>
                        void confirmRun(
                          [
                            i18n._("Delete “{name}”?", { name: task.name }),
                            i18n._(
                              "This deletes the schedule and its run conversations. Runs moved to your session list are kept.",
                            ),
                            i18n._("Delete schedule"),
                          ],
                          () =>
                            act(async () => {
                              await api.deleteAgentTask(agent.id, task.id);
                              clearSessionDraft(draftStorageKey(userId, agent.id, "task", task.id));
                              if (historyTaskId === task.id) setHistoryTaskId(undefined);
                              if (editor?.id === task.id) setEditor(undefined);
                            }, i18n._("Unable to delete schedule")),
                        )
                      }
                    />
                  </div>
                </div>
                {historyTaskId === task.id ? (
                  <TaskRunHistory
                    task={task}
                    revision={historyRevision}
                    onRunFinished={tasks.refresh}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function TaskForm({
  initial,
  draftKey,
  editing,
  busy,
  onSave,
  onCancel,
}: {
  initial: AgentTaskCreateCommand;
  draftKey: string;
  editing: boolean;
  busy: boolean;
  onSave: (draft: AgentTaskCreateCommand) => Promise<void>;
  onCancel: () => void;
}) {
  const { i18n } = useLingui();
  const [draft, setDraft] = useSessionDraft(draftKey, initial, isTaskDraft);
  const update = (patch: Partial<AgentTaskCreateCommand>) => setDraft({ ...draft, ...patch });
  const isInterval = draft.scheduleKind === "interval";
  const intervalMinutes = isInterval ? Number(draft.scheduleValue) / 60_000 : 0;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || !draft.name.trim() || !draft.prompt.trim()) return;
    void onSave({
      ...draft,
      name: draft.name.trim(),
      prompt: draft.prompt.trim(),
      timezone: draft.timezone || localTimezone(),
    });
  };

  return (
    <form
      onSubmit={submit}
      className="flex min-w-0 flex-col gap-4 rounded-lg border bg-card p-3 sm:p-4"
    >
      <h2 className="text-sm font-semibold">
        {editing ? i18n._("Edit schedule") : i18n._("New schedule")}
      </h2>
      <FieldList
        state={[draft, update]}
        fields={[
          {
            id: "task-name",
            name: "name",
            label: <Trans>Name</Trans>,
            autoFocus: true,
            required: true,
          },
          {
            as: "textarea",
            id: "task-prompt",
            name: "prompt",
            label: <Trans>Prompt</Trans>,
            required: true,
            rows: 4,
          },
          <FieldList
            key="schedule-row"
            className="grid min-w-0 gap-4 sm:grid-cols-2"
            state={[draft, update]}
            fields={[
              {
                as: "select",
                id: "task-repeats",
                name: "scheduleKind",
                label: <Trans>Repeats</Trans>,
                triggerClassName: "w-full",
                options: [
                  { value: "cron", label: <Trans>On a cron schedule</Trans> },
                  { value: "interval", label: <Trans>Every N minutes</Trans> },
                  { value: "once", label: <Trans>Once, at a time</Trans> },
                ],
                onChange: ((v: string) =>
                  update({
                    scheduleKind: v as AgentTaskCreateCommand["scheduleKind"],
                    scheduleValue:
                      v === "interval"
                        ? "3600000"
                        : v === "once"
                          ? new Date(Date.now() + 3_600_000).toISOString()
                          : "0 9 * * *",
                  })) as (v: never) => void,
              },
              {
                id: "task-schedule",
                required: true,
                type: isInterval ? "number" : "text",
                min: isInterval ? 0.5 : undefined,
                step: isInterval ? "any" : undefined,
                label: isInterval
                  ? i18n._("Minutes")
                  : draft.scheduleKind === "once"
                    ? i18n._("When (ISO date and time)")
                    : i18n._("Cron expression"),
                desc: isInterval
                  ? undefined
                  : draft.scheduleKind === "cron"
                    ? i18n._("Minute, hour, day of month, month, weekday.")
                    : i18n._("Include a time zone, for example 2026-10-01T09:00:00+08:00."),
                value: isInterval
                  ? intervalMinutes > 0
                    ? intervalMinutes
                    : ""
                  : draft.scheduleValue,
                onChange: ((v: string) =>
                  update({ scheduleValue: isInterval ? String(Number(v) * 60_000) : v })) as (
                  v: never,
                ) => void,
              },
            ]}
          />,
          draft.scheduleKind === "cron" && {
            id: "task-timezone",
            name: "timezone",
            label: <Trans>Time zone</Trans>,
            placeholder: localTimezone(),
          },
          {
            as: "select",
            id: "task-notifications",
            label: <Trans>Notification destination</Trans>,
            value: draft.notifyPlatform ?? "none",
            onChange: ((v: string) =>
              update({
                notifyPlatform:
                  v === "none" ? undefined : (v as AgentTaskCreateCommand["notifyPlatform"]),
              })) as (v: never) => void,
            options: [
              { value: "none", label: <Trans>Run history only</Trans> },
              { value: "telegram", label: "Telegram" },
              { value: "feishu", label: <Trans>Feishu</Trans> },
              { value: "lark", label: "Lark" },
            ],
            desc: (
              <Trans>
                Connect your bot in this agent's Integrations settings first. Describe when to
                notify you in the prompt, including any conditions.
              </Trans>
            ),
          },
        ]}
      />
      <p className="text-sm text-muted-foreground">{describeTaskSchedule(draft)}</p>
      <FormActions
        className="flex flex-wrap justify-end gap-2"
        size="default"
        busy={busy}
        disabled={!draft.name.trim() || !draft.prompt.trim()}
        onCancel={onCancel}
        submitType="submit"
        submitLabel={
          busy ? i18n._("Saving…") : editing ? i18n._("Save schedule") : i18n._("Create schedule")
        }
      />
    </form>
  );
}

function TaskRunHistory({
  task,
  revision,
  onRunFinished,
}: {
  task: AgentTask;
  revision: number;
  onRunFinished: () => Promise<unknown>;
}) {
  const { i18n } = useLingui();
  const canOpen = useHarnessStore((s) => s.activeUserId === task.userId);
  const {
    data: runs,
    error,
    loading,
    refresh,
  } = useRemoteResource({
    key: `task-runs:${task.id}`,
    load: (s) => api.listAgentTaskRuns(task.agentId, task.id, s),
    refreshKey: revision,
    topics: ["tasks"],
  });
  const running = runs?.some((r) => r.outcome === "running" || r.outcome === "waiting") ?? false;
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) void onRunFinished();
    wasRunning.current = running;
  }, [running, onRunFinished]);

  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-lg bg-muted/50 p-3">
      <h3 className="text-sm font-medium">
        <Trans>Run history</Trans>
      </h3>
      {error ? (
        <ResourceError
          error={error}
          title={i18n._("Unable to load run history")}
          onRetry={refresh}
        />
      ) : null}
      {loading ? (
        <ResourceLoading label={i18n._("Loading run history")} />
      ) : runs?.length === 0 && !error ? (
        <p className="text-sm text-muted-foreground">
          <Trans>No runs yet.</Trans>
        </p>
      ) : (
        <ul className="flex min-w-0 flex-col gap-2">
          {runs?.map((run) => (
            <li
              key={run.id}
              className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background p-3 text-sm"
            >
              <div className="min-w-0 flex-1">
                <p>
                  {formatTaskTime(run.startedAt)} ·{" "}
                  <span
                    className={cn(
                      "text-muted-foreground",
                      ["failed", "interrupted"].includes(run.outcome) && "text-destructive",
                    )}
                  >
                    {describeTaskOutcome(run.outcome)}
                  </span>
                </p>
                {run.detail ? (
                  <p className="break-words text-muted-foreground">{run.detail}</p>
                ) : null}
                {canOpen
                  ? run.deliveries?.map((d) => (
                      <p key={d.id} className="break-words text-muted-foreground">
                        <Trans>
                          {platformLabel(d.platform)} notification: {statusLabel(d.status)}
                          {d.error ? ` · ${d.error}` : ""}
                        </Trans>
                      </p>
                    ))
                  : null}
              </div>
              {run.sessionId && canOpen ? (
                <Button asChild variant="ghost" size="sm">
                  <Link to={sessionPath({ agentId: task.agentId, id: run.sessionId })}>
                    <MessageSquareIcon data-icon="inline-start" />
                    <Trans>Open conversation</Trans>
                  </Link>
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
