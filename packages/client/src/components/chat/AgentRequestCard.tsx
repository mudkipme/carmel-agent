import { i18n } from "@lingui/core";
import { useLingui } from "@lingui/react";
import type { BrowserControlState } from "@carmel-agent/shared";
import { GlobeIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

export function AgentRequestCard({
  label,
  kind,
  icon,
  title,
  status,
  description,
  children,
  actions,
}: {
  label: string;
  kind: "question" | "secret" | "browser";
  icon: ReactNode;
  title: ReactNode;
  status: string;
  description: ReactNode;
  children?: ReactNode;
  actions: ReactNode;
}) {
  return (
    <Card aria-label={label} data-agent-request-kind={kind}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          {icon}
          <span className="min-w-0 break-words">{title}</span>
          <Badge variant="secondary" role="status">
            {status}
          </Badge>
        </CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      {children ? <CardContent>{children}</CardContent> : null}
      <CardFooter className="flex-wrap gap-2">{actions}</CardFooter>
    </Card>
  );
}

export function AgentRequestArea({ children }: { children: ReactNode }) {
  const { i18n: lingui } = useLingui();
  if (!children) return null;
  return (
    <section
      aria-label={lingui._("Agent requests")}
      data-agent-request-area
      className="max-h-[55%] min-h-0 shrink-0 overflow-y-auto px-3 py-3 sm:px-4"
    >
      <div className="mx-auto flex w-full max-w-[var(--line-width)] min-w-0 flex-col gap-3">
        {children}
      </div>
    </section>
  );
}

export function BrowserRequestCard({
  control,
  hasControl,
  actionLabel = i18n._("Open browser"),
  disabled,
  onAction,
}: {
  control: BrowserControlState;
  hasControl?: boolean;
  actionLabel?: string;
  disabled?: boolean;
  onAction: () => void;
}) {
  useLingui();
  const guidance = hasControl
    ? i18n._(
        "Complete the action, then select Resume agent. Your browser input is not added to chat.",
      )
    : control.phase === "pausing"
      ? i18n._("Waiting for the current tool call to finish before handing over control.")
      : control.controllerName
        ? i18n._(
            "{controllerName} is helping. Automation stays paused until they resume the agent.",
            { controllerName: control.controllerName },
          )
        : undefined;
  const status = hasControl
    ? i18n._("You have control")
    : control.phase === "pausing"
      ? i18n._("Pausing agent…")
      : control.phase === "human"
        ? i18n._("Browser in use")
        : i18n._("Waiting for you");
  return (
    <AgentRequestCard
      label={i18n._("Browser assistance")}
      kind="browser"
      icon={<GlobeIcon aria-hidden="true" />}
      title={i18n._("Browser assistance")}
      status={status}
      description={control.reason ?? i18n._("The agent needs your help in the browser.")}
      actions={
        <Button size="sm" disabled={disabled} onClick={onAction}>
          {actionLabel}
        </Button>
      }
    >
      {guidance ? <p className="text-sm text-muted-foreground">{guidance}</p> : null}
    </AgentRequestCard>
  );
}
