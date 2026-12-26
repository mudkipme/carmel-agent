import { Trans, useLingui } from "@lingui/react/macro";
import { LoaderCircleIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { RunnerStatus } from "../shared/types.ts";

/** Setup continues while the server is in use, and can take minutes. */
export function RunnerNotice({
  runner,
  onSettings,
}: {
  runner: RunnerStatus;
  onSettings: () => void;
}) {
  const { t } = useLingui();
  const [dismissed, setDismissed] = useState<RunnerStatus>();
  if (runner.state === "ready" || runner === dismissed) return null;
  return (
    <div
      className="flex h-9 shrink-0 items-center gap-2 border-b bg-muted px-3 text-xs"
      role="status"
    >
      {runner.state === "preparing" ? (
        <>
          <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
          <RunnerStep runner={runner} />
        </>
      ) : (
        <>
          <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" />
          <span className="min-w-0 flex-1 truncate">
            <Trans>The container runtime could not be set up.</Trans>
          </span>
          <Button variant="outline" size="xs" onClick={onSettings}>
            <Trans>Settings</Trans>
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t`Dismiss`}
            onClick={() => setDismissed(runner)}
          >
            <XIcon />
          </Button>
        </>
      )}
    </div>
  );
}

export function RunnerStep({ runner }: { runner: Extract<RunnerStatus, { state: "preparing" }> }) {
  return (
    <>
      <span className="shrink-0">
        {runner.step === "image" ? (
          <Trans>Downloading the runner image…</Trans>
        ) : (
          <Trans>Preparing the container runtime…</Trans>
        )}
      </span>
      {runner.detail && (
        <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
          {runner.detail}
        </span>
      )}
    </>
  );
}
