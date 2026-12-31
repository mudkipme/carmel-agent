import { i18n } from "@lingui/core";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleSlashIcon,
  ClipboardCheckIcon,
  LoaderCircleIcon,
  MessageCircleQuestionMarkIcon,
  OctagonAlertIcon,
  type LucideIcon,
} from "lucide-react";
import type { Issue, IssueAttempt, IssueStatus } from "@carmel-agent/shared";

type Attention = "blocking" | "review" | "none";
const states: Record<IssueStatus, [string, LucideIcon, Attention]> = {
  proposed: [/*i18n*/ "Proposed", ClipboardCheckIcon, "review"],
  backlog: [/*i18n*/ "Backlog", CircleDashedIcon, "none"],
  todo: [/*i18n*/ "Backlog", CircleDotIcon, "none"],
  queued: [/*i18n*/ "Queued", CircleDotIcon, "none"],
  in_progress: [/*i18n*/ "Working", LoaderCircleIcon, "none"],
  waiting: [/*i18n*/ "Waiting for agent", CircleDashedIcon, "none"],
  needs_input: [/*i18n*/ "Needs input", MessageCircleQuestionMarkIcon, "blocking"],
  blocked: [/*i18n*/ "Blocked", OctagonAlertIcon, "blocking"],
  in_review: [/*i18n*/ "In review", ClipboardCheckIcon, "review"],
  done: [/*i18n*/ "Done", CircleCheckIcon, "none"],
  cancelled: [/*i18n*/ "Cancelled", CircleSlashIcon, "none"],
};

export const isClosedIssue = (issue: Pick<Issue, "status">) =>
  issue.status === "done" || issue.status === "cancelled";

export function describeIssue(issue: Pick<Issue, "status" | "running" | "lastRunOutcome">) {
  if (
    !isClosedIssue(issue) &&
    !issue.running &&
    issue.status !== "queued" &&
    issue.lastRunOutcome &&
    issue.lastRunOutcome !== "succeeded"
  )
    return {
      label: ["interrupted", "cancelled"].includes(issue.lastRunOutcome)
        ? i18n._("Stopped")
        : i18n._("Run failed"),
      Icon: OctagonAlertIcon,
      attention: "blocking" as Attention,
      className: "text-destructive",
    };
  const [label, Icon, attention] = states[issue.status];
  return {
    label: i18n._(label),
    Icon,
    attention,
    className: issue.running
      ? "animate-spin text-primary"
      : attention === "blocking"
        ? "text-destructive"
        : "text-muted-foreground",
  };
}

export function sortIssues(a: Issue, b: Issue) {
  if (a.status === "queued" && b.status === "queued")
    return (a.queuePosition ?? 0) - (b.queuePosition ?? 0);
  if (a.running !== b.running) return a.running ? -1 : 1;
  if (isClosedIssue(a) !== isClosedIssue(b)) return isClosedIssue(a) ? 1 : -1;
  return b.updatedAt - a.updatedAt;
}

export function issueGroup(issue: Issue): "Working" | "Queued" | "Needs you" | "Backlog" | "Done" {
  if (issue.running || issue.status === "waiting") return "Working";
  if (isClosedIssue(issue)) return "Done";
  if (issue.status === "queued") return "Queued";
  return describeIssue(issue).attention !== "none" ? "Needs you" : "Backlog";
}

export const hasTaskResult = (a: IssueAttempt) =>
  Boolean(a.summary || a.evidence || a.snapshot?.files.length || a.snapshot?.warning);
