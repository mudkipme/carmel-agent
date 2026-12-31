import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type { FormEvent } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import type { AgentConfig, Issue, IssueCreateCommand, IssuePriority } from "@carmel-agent/shared";
import { FieldList, FormActions } from "@/components/harness/settings/FieldList";
import { Button } from "@/components/ui/button";
import { useAsyncAction, useSessionDraft } from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { showError } from "@/lib/errors";
import { issueListSearch } from "@/lib/issue-navigation";
import { priorityLabel } from "@/lib/labels";
import { setResourceData } from "@/lib/resource-cache";
import { clearSessionDraft, draftStorageKey } from "@/lib/session-draft";
import { upsertById } from "@/store/harness-state";
import { useHarnessStore } from "@/store/harness-store";

type BriefDraft = { title: string; description: string; criteria: string; priority: IssuePriority };

const isBriefDraft = (v: unknown): v is BriefDraft => {
  if (!v || typeof v !== "object") return false;
  const d = v as Partial<BriefDraft>;
  return (
    typeof d.title === "string" &&
    typeof d.description === "string" &&
    typeof d.criteria === "string" &&
    ["low", "normal", "high", "urgent"].includes(d.priority ?? "")
  );
};

export function NewTaskView({ agent }: { agent: AgentConfig }) {
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const search = issueListSearch(params);
  const listPath = `/agents/${agent.id}/tasks${search}`;
  const userId = useHarnessStore((s) => s.activeUserId);
  const { state } = useLocation() as {
    state: { draftId?: string; sourceSessionId?: string } | null;
  };
  const draftKey = draftStorageKey(
    userId,
    agent.id,
    "new-issue",
    ...(state?.draftId ? [state.draftId] : []),
  );
  const cancelPath = state?.sourceSessionId
    ? `/agents/${agent.id}/sessions/${state.sourceSessionId}`
    : listPath;
  const saveAction = useAsyncAction();

  const save = (draft: IssueCreateCommand) =>
    void saveAction.run(async () => {
      try {
        const issue = await api.createIssue(agent.id, draft);
        setResourceData<Issue[]>(`issues:${agent.id}`, (cur) => upsertById(cur ?? [], issue));
        clearSessionDraft(draftKey);
        navigate(`/agents/${agent.id}/tasks/${issue.id}${search}`);
      } catch (error) {
        showError(i18n._("Unable to create task"), error);
      }
    });

  return (
    <div className="h-full overflow-y-auto px-4 py-4 sm:px-6">
      <div className="mx-auto flex max-w-3xl flex-col gap-4">
        <Link className="text-sm text-muted-foreground hover:underline" to={listPath}>
          <Trans>{agent.name} / Tasks</Trans>
        </Link>
        <h1 className="text-base font-semibold">
          <Trans>New task</Trans>
        </h1>
        <TaskBriefForm
          busy={saveAction.busy}
          draftKey={draftKey}
          onSave={save}
          onCancel={() => {
            clearSessionDraft(draftKey);
            navigate(cancelPath);
          }}
        />
      </div>
    </div>
  );
}

export function TaskBriefForm({
  initial,
  draftKey,
  busy,
  onSave,
  onCancel,
}: {
  initial?: IssueCreateCommand;
  draftKey?: string;
  busy: boolean;
  onSave: (draft: IssueCreateCommand) => void;
  onCancel?: () => void;
}) {
  const { i18n } = useLingui();
  const [draft, setDraft] = useSessionDraft<BriefDraft>(
    draftKey,
    {
      title: initial?.title ?? "",
      description: initial?.description ?? "",
      criteria: initial?.criteria?.join("\n") ?? "",
      priority: initial?.priority ?? "normal",
    },
    isBriefDraft,
  );
  const patch = (next: Partial<BriefDraft>) => setDraft({ ...draft, ...next });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!draft.title.trim() || busy) return;
    onSave({
      title: draft.title.trim(),
      description: draft.description.trim(),
      criteria: draft.criteria
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
      priority: draft.priority,
      ...(!initial
        ? {
            status: "backlog",
            queue: (event.nativeEvent as SubmitEvent).submitter?.getAttribute("name") === "queue",
          }
        : {}),
    });
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-6">
      <FieldList
        state={[draft, patch]}
        fields={[
          {
            id: "issue-title",
            name: "title",
            label: <Trans>Title</Trans>,
            autoFocus: true,
            required: true,
            maxLength: 200,
            placeholder: i18n._("What needs to change?"),
          },
          {
            as: "textarea",
            id: "issue-description",
            name: "description",
            label: (
              <>
                <Trans>Details</Trans>{" "}
                <span className="text-muted-foreground">
                  <Trans>(optional)</Trans>
                </span>
              </>
            ),
            maxLength: 40000,
            className: "min-h-40",
            placeholder: i18n._("Describe the outcome, context, and constraints."),
          },
          <details key="details" className="rounded-lg border p-4">
            <summary className="cursor-pointer text-sm text-muted-foreground">
              <Trans>Acceptance criteria & priority</Trans>
            </summary>
            <div className="mt-4 flex flex-col gap-4">
              <FieldList
                bare
                state={[draft, patch]}
                fields={[
                  {
                    as: "textarea",
                    id: "issue-criteria",
                    name: "criteria",
                    label: <Trans>Acceptance criteria</Trans>,
                    className: "min-h-24",
                    placeholder: i18n._("One criterion per line"),
                  },
                  {
                    as: "select",
                    id: "issue-priority",
                    name: "priority",
                    label: <Trans>Priority</Trans>,
                    className: "w-40",
                    options: (["low", "normal", "high", "urgent"] as const).map((v) => ({
                      value: v,
                      label: priorityLabel(v),
                    })),
                  },
                ]}
              />
            </div>
          </details>,
        ]}
      />
      <FormActions
        className="flex items-center justify-end gap-2"
        size="default"
        busy={busy}
        disabled={!draft.title.trim()}
        onCancel={onCancel}
        submitType="submit"
        submitVariant={initial ? "default" : "outline"}
        submitLabel={
          busy ? i18n._("Saving…") : initial ? i18n._("Save brief") : i18n._("Save to backlog")
        }
        extra={
          !initial ? (
            <Button type="submit" name="queue" disabled={busy || !draft.title.trim()}>
              <Trans>Queue work</Trans>
            </Button>
          ) : null
        }
      />
    </form>
  );
}
