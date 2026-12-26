import { Trans } from "@lingui/react/macro";
import { LoaderCircleIcon, PlayIcon, TriangleAlertIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import type { EnvironmentView } from "../shared/types.ts";
import { useDesktop } from "./desktop.ts";
import { useMessages } from "./messages.ts";

export function EnvironmentStatusPage({
  environment,
  onSettings,
}: {
  environment: EnvironmentView;
  onSettings: () => void;
}) {
  const desktop = useDesktop();
  const messages = useMessages();
  const { id, name, kind, status } = environment;
  const start = () => void desktop.start({ id });

  return (
    <Empty className="h-full">
      {status.state === "failed" ? (
        <>
          <EmptyHeader>
            <EmptyMedia>
              <TriangleAlertIcon className="size-6 text-destructive" />
            </EmptyMedia>
            <EmptyTitle>{name}</EmptyTitle>
            <EmptyDescription>{messages.error(status.error)}</EmptyDescription>
          </EmptyHeader>
          {status.error.detail && (
            <pre className="max-h-64 w-full max-w-2xl overflow-auto rounded-md bg-muted p-3 text-left text-xs whitespace-pre-wrap select-text">
              {status.error.detail}
            </pre>
          )}
          <EmptyContent className="flex-row justify-center">
            <Button onClick={start}>
              <Trans>Try again</Trans>
            </Button>
            <Button variant="outline" onClick={onSettings}>
              <Trans>Settings</Trans>
            </Button>
          </EmptyContent>
        </>
      ) : status.state === "stopped" ? (
        <>
          <EmptyHeader>
            <EmptyTitle>{name}</EmptyTitle>
          </EmptyHeader>
          <Button onClick={start}>
            <PlayIcon />
            {kind === "local" ? <Trans>Start</Trans> : <Trans>Connect</Trans>}
          </Button>
        </>
      ) : (
        <>
          <EmptyHeader>
            <EmptyMedia>
              <LoaderCircleIcon className="size-6 animate-spin text-muted-foreground" />
            </EmptyMedia>
            <EmptyTitle>
              {status.state === "stopping" ? (
                <Trans>Stopping…</Trans>
              ) : kind === "local" ? (
                <Trans>Starting the server…</Trans>
              ) : (
                <Trans>Connecting…</Trans>
              )}
            </EmptyTitle>
          </EmptyHeader>
          {status.state === "starting" && kind === "local" && (
            <Button variant="outline" onClick={() => void desktop.stop({ id })}>
              <Trans>Cancel</Trans>
            </Button>
          )}
        </>
      )}
    </Empty>
  );
}
