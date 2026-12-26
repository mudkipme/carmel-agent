import { useLingui } from "@lingui/react/macro";
import { PlusIcon, RotateCwIcon, SettingsIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { EnvironmentStatus, EnvironmentView, RunnerStatus } from "../shared/types.ts";
import type { Page } from "./App.tsx";

export function EnvironmentRail({
  environments,
  active,
  page,
  onOpen,
  onAdd,
  onSettings,
}: {
  environments: EnvironmentView[];
  active: EnvironmentView;
  page: Page;
  onOpen: (id: string) => void;
  onAdd: () => void;
  onSettings: () => void;
}) {
  const { t } = useLingui();
  return (
    <nav className="flex w-13 shrink-0 flex-col items-center gap-2 border-r bg-sidebar py-2.5">
      <div className="flex min-h-0 flex-col items-center gap-2 overflow-y-auto p-1">
        {environments.map((environment) => {
          const current = environment.id === active.id && page === "environment";
          return (
            <button
              key={environment.id}
              type="button"
              title={environment.name}
              aria-label={environment.name}
              aria-current={current ? "page" : undefined}
              onClick={() => onOpen(environment.id)}
              className={cn(
                "relative flex size-9 shrink-0 items-center justify-center rounded-lg text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring",
                current
                  ? "bg-primary text-primary-foreground"
                  : "bg-secondary text-muted-foreground hover:text-foreground",
              )}
            >
              {initial(environment.name)}
              <StatusDot state={environment.status.state} />
            </button>
          );
        })}
      </div>
      <RailButton label={t`Add server`} current={page === "add"} onClick={onAdd}>
        <PlusIcon />
      </RailButton>
      <div className="flex-1" />
      {active.status.state === "running" && page === "environment" && (
        <RailButton label={t`Reload`} onClick={() => window.location.reload()}>
          <RotateCwIcon />
        </RailButton>
      )}
      <RailButton
        label={active.kind === "local" ? t`Settings` : t`Server settings`}
        current={page === "settings"}
        onClick={onSettings}
      >
        <SettingsIcon />
        {active.status.state === "running" && <StatusDot state={active.runner?.state} />}
      </RailButton>
    </nav>
  );
}

function RailButton({
  label,
  current,
  onClick,
  children,
}: {
  label: string;
  current?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      variant="ghost"
      size="icon"
      title={label}
      aria-label={label}
      aria-current={current ? "page" : undefined}
      className={cn("relative text-muted-foreground", current && "bg-accent text-foreground")}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

function StatusDot({
  state,
}: {
  state: EnvironmentStatus["state"] | RunnerStatus["state"] | undefined;
}) {
  if (!state || state === "running" || state === "stopped" || state === "ready") return null;
  return (
    <span
      className={cn(
        "absolute -top-0.5 -right-0.5 size-2.5 rounded-full border-2 border-sidebar",
        state === "failed" ? "bg-destructive" : "animate-pulse bg-[var(--color-yellow)]",
      )}
    />
  );
}

const initial = (name: string) =>
  [...new Intl.Segmenter().segment(name.trim())][0]?.segment.toUpperCase() ?? "";
