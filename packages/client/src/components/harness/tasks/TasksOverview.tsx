import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { ArrowDownIcon, ArrowUpIcon, ListTodoIcon, PlusIcon, SearchIcon } from "lucide-react";
import { Link } from "react-router-dom";
import type { AgentConfig, Issue } from "@carmel-agent/shared";
import { IconBtn } from "@/components/chat/ui-kit";
import { EmptyState, PageHeader } from "@/components/harness/form-primitives";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAsyncAction, useSearchParamPatch } from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { showError } from "@/lib/errors";
import {
  issueFilters,
  issueListSearch,
  readIssueFilter,
  type IssueFilter,
} from "@/lib/issue-navigation";
import { priorityLabel } from "@/lib/labels";
import { cn, formatRelativeTime } from "@/lib/utils";
import { ResourceError, ResourceLoading } from "../ResourceFeedback";
import { describeIssue, issueGroup, sortIssues } from "./issue-state";

const issueTabs: Array<{
  value: IssueFilter;
  label: string;
  empty: string;
  groups: Array<ReturnType<typeof issueGroup>>;
}> = [
  {
    value: "queue",
    label: /*i18n*/ "Queue",
    empty: /*i18n*/ "No queued work",
    groups: ["Working", "Queued"],
  },
  {
    value: "attention",
    label: /*i18n*/ "Needs you",
    empty: /*i18n*/ "Nothing needs your attention",
    groups: ["Needs you"],
  },
  {
    value: "backlog",
    label: /*i18n*/ "Backlog",
    empty: /*i18n*/ "Backlog is empty",
    groups: ["Backlog"],
  },
  { value: "done", label: /*i18n*/ "Done", empty: /*i18n*/ "No completed tasks", groups: ["Done"] },
];

export function TasksOverview({
  agent,
  issues,
  loading,
  error,
  onRefresh,
}: {
  agent: AgentConfig;
  issues: Issue[];
  loading: boolean;
  error?: string;
  onRefresh: () => Promise<unknown>;
}) {
  const { i18n } = useLingui();
  const [params, patchParams] = useSearchParamPatch();
  const filter = readIssueFilter(params);
  const query = params.get("q") ?? "";
  const listSearch = issueListSearch(params);
  const moveAction = useAsyncAction();
  const activeTab = issueTabs.find((tab) => tab.value === filter)!;
  const filtered = issues
    .filter(
      (i) =>
        activeTab.groups.includes(issueGroup(i)) &&
        `${i.title} ${i.description}`.toLowerCase().includes(query.toLowerCase()),
    )
    .sort(sortIssues);
  const queue = issues.filter((i) => i.status === "queued").sort(sortIssues);
  const attentionCount = issues.filter((i) => issueGroup(i) === "Needs you").length;

  const move = (issueId: string, direction: "up" | "down") =>
    void moveAction.run(async () => {
      try {
        await api.moveQueuedIssue(agent.id, issueId, direction);
        await onRefresh();
      } catch (err) {
        showError(i18n._("Unable to reorder queue"), err);
      }
    });

  const rows = filtered.length ? (
    <div className="overflow-hidden rounded-lg border bg-card">
      {filtered.map((issue) => {
        const state = describeIssue(issue);
        return (
          <div key={issue.id} className="flex min-w-0 items-center border-b last:border-0">
            <Link
              to={`/agents/${agent.id}/tasks/${issue.id}${listSearch}`}
              className="flex min-w-0 flex-1 items-start gap-2 px-3 py-2.5 transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            >
              <state.Icon className={cn("mt-0.5 size-4 shrink-0", state.className)} />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="text-sm font-medium break-words">{issue.title}</span>
                <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                  <span className="shrink-0">{state.label}</span>
                  {issue.lastRunDetail || issue.verdictSummary ? (
                    <span className="truncate">{issue.lastRunDetail ?? issue.verdictSummary}</span>
                  ) : null}
                </div>
              </div>
              <span className="shrink-0 text-xs text-muted-foreground">
                {formatRelativeTime(issue.updatedAt)}
              </span>
              {issue.priority !== "normal" ? (
                <Badge variant="outline">{priorityLabel(issue.priority)}</Badge>
              ) : null}
            </Link>
            {issue.status === "queued" ? (
              <div className="flex shrink-0 flex-col gap-1 pr-3">
                <IconBtn
                  icon={ArrowUpIcon}
                  label={i18n._("Move {title} up", { title: issue.title })}
                  disabled={moveAction.busy || queue[0]?.id === issue.id}
                  onClick={() => move(issue.id, "up")}
                />
                <IconBtn
                  icon={ArrowDownIcon}
                  label={i18n._("Move {title} down", { title: issue.title })}
                  disabled={moveAction.busy || queue.at(-1)?.id === issue.id}
                  onClick={() => move(issue.id, "down")}
                />
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  ) : (
    <EmptyState
      className="min-h-48 border"
      icon={query ? <SearchIcon /> : <ListTodoIcon />}
      title={query ? i18n._("No matching tasks") : i18n._(activeTab.empty)}
      action={
        !query && filter === "queue" && attentionCount > 0 ? (
          <Button variant="outline" size="sm" onClick={() => patchParams({ filter: "attention" })}>
            {i18n._("{count, plural, one {# task needs you} other {# tasks need you}}", {
              count: attentionCount,
            })}
          </Button>
        ) : undefined
      }
    />
  );

  return (
    <div className="h-full overflow-y-auto px-4 py-4 sm:px-6">
      <div className="mx-auto flex max-w-5xl flex-col gap-4">
        <PageHeader
          title={i18n._("Tasks")}
          icon={ListTodoIcon}
          actions={
            <Button asChild>
              <Link to={`/agents/${agent.id}/tasks/new${listSearch}`}>
                <PlusIcon data-icon="inline-start" />
                <Trans>New task</Trans>
              </Link>
            </Button>
          }
        />
        <Tabs
          value={filter}
          onValueChange={(v) => patchParams({ filter: v === "queue" ? null : v })}
          className="flex flex-col gap-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <TabsList className="w-full sm:w-auto">
              {issueTabs.map(({ value, label, groups }) => {
                const count = issues.filter((i) => groups.includes(issueGroup(i))).length;
                return (
                  <TabsTrigger key={value} value={value} aria-label={i18n._(label)}>
                    {i18n._(label)}
                    <span
                      aria-hidden="true"
                      className={cn(
                        "ml-1 text-xs tabular-nums",
                        value === "attention" && count > 0
                          ? "rounded-full bg-primary px-1.5 font-medium text-primary-foreground"
                          : "hidden text-muted-foreground sm:inline",
                      )}
                    >
                      {count}
                    </span>
                  </TabsTrigger>
                );
              })}
            </TabsList>
            <div className="relative w-full sm:w-auto">
              <SearchIcon
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                className="w-full pl-9 sm:w-56"
                aria-label={i18n._("Search tasks")}
                placeholder={i18n._("Search tasks…")}
                value={query}
                onChange={(e) => patchParams({ q: e.target.value || null }, true)}
              />
            </div>
          </div>
          {error ? (
            <ResourceError
              error={error}
              title={i18n._("Unable to load tasks")}
              onRetry={onRefresh}
            />
          ) : null}
          {issueFilters.map((value) => (
            <TabsContent key={value} value={value}>
              {filter === value ? (
                loading ? (
                  <ResourceLoading label={i18n._("Loading issues")} />
                ) : error && !issues.length ? null : (
                  rows
                )
              ) : null}
            </TabsContent>
          ))}
        </Tabs>
      </div>
    </div>
  );
}
