import { Trans } from "@lingui/react/macro";
import { LoaderCircleIcon } from "lucide-react";
import { use, useState, type FormEvent } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { AppError, EnvironmentView, LocalEnvironment } from "../shared/types.ts";
import { EnvironmentContext, useDesktop } from "./desktop.ts";
import { useMessages } from "./messages.ts";
import { RunnerStep } from "./RunnerNotice.tsx";
import { RuntimeField, useRuntimes } from "./RuntimeField.tsx";

export function EnvironmentSettingsPage(props: {
  environment: EnvironmentView;
  onDone: () => void;
}) {
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-md flex-col gap-5 p-6">
        <h1 className="text-lg font-semibold">
          <Trans>Server settings</Trans>
        </h1>
        <EnvironmentSettings {...props} />
      </div>
    </div>
  );
}

/** The same settings among the client's own. */
export function ServerSettingsSection() {
  const environment = use(EnvironmentContext);
  return environment && <EnvironmentSettings environment={environment} />;
}

function EnvironmentSettings({
  environment,
  onDone,
}: {
  environment: EnvironmentView;
  onDone?: () => void;
}) {
  const desktop = useDesktop();
  const messages = useMessages();
  const { id, kind, status } = environment;
  const [name, setName] = useState(environment.name);
  const [url, setUrl] = useState(environment.kind === "remote" ? environment.url : "");
  const [variables, setVariables] = useState(kind === "local" ? environment.variables : "");
  const [runtime, setRuntime] = useState(kind === "local" ? environment.runtime : undefined);
  const runtimes = useRuntimes();
  const [error, setError] = useState<AppError>();
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);

  const changed =
    name !== environment.name ||
    (environment.kind === "local"
      ? variables !== environment.variables || runtime !== environment.runtime
      : url !== environment.url);

  async function save(event: FormEvent) {
    event.preventDefault();
    const result = await desktop.updateEnvironment({
      id,
      name,
      ...(kind === "local" ? { variables, runtime: runtime ?? null } : { url }),
    });
    setError(result.ok ? undefined : result.error);
    if (result.ok) onDone?.();
  }

  async function remove() {
    setRemoving(true);
    const result = await desktop.removeEnvironment({ id });
    setRemoving(false);
    setConfirming(false);
    setError(result.ok ? undefined : result.error);
    if (result.ok) onDone?.();
  }

  return (
    <>
      <form onSubmit={save} className="flex flex-col gap-5">
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="name">
              <Trans>Name</Trans>
            </FieldLabel>
            <Input
              id="name"
              required
              maxLength={60}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          {kind === "remote" ? (
            <Field>
              <FieldLabel htmlFor="url">
                <Trans>Server address</Trans>
              </FieldLabel>
              <Input
                id="url"
                required
                spellCheck={false}
                value={url}
                onChange={(event) => setUrl(event.target.value)}
              />
            </Field>
          ) : (
            <>
              {runtimes && (
                <RuntimeField runtimes={runtimes} value={runtime} onChange={setRuntime} />
              )}
              {runtime === environment.runtime && <RunnerPanel environment={environment} />}
              <Field>
                <FieldLabel htmlFor="variables">
                  <Trans>Environment variables</Trans>
                </FieldLabel>
                <Textarea
                  id="variables"
                  rows={4}
                  spellCheck={false}
                  placeholder="EXA_API_KEY=…"
                  className="font-mono text-xs"
                  value={variables}
                  onChange={(event) => setVariables(event.target.value)}
                />
              </Field>
            </>
          )}
          {error && <FieldError>{messages.error(error)}</FieldError>}
          <div className="flex gap-2">
            <Button type="submit" disabled={!changed}>
              <Trans>Save</Trans>
            </Button>
            {onDone && (
              <Button variant="outline" type="button" onClick={onDone}>
                <Trans>Cancel</Trans>
              </Button>
            )}
          </div>
        </FieldGroup>

        {kind === "local" && (
          <section className="flex flex-wrap gap-2 border-t pt-5">
            {status.state === "running" || status.state === "starting" ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  void desktop.stop({ id });
                  onDone?.();
                }}
              >
                <Trans>Stop</Trans>
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                disabled={status.state === "stopping"}
                onClick={() => {
                  void desktop.start({ id });
                  onDone?.();
                }}
              >
                <Trans>Start</Trans>
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              onClick={() => void desktop.openDataDir({ id })}
            >
              <Trans>Open data folder</Trans>
            </Button>
          </section>
        )}

        <section className="border-t pt-5">
          <Button type="button" variant="destructive" onClick={() => setConfirming(true)}>
            {kind === "local" ? <Trans>Delete server</Trans> : <Trans>Remove</Trans>}
          </Button>
        </section>
      </form>

      <AlertDialog open={confirming} onOpenChange={(open) => !removing && setConfirming(open)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {kind === "local" ? (
                <Trans>Delete {environment.name}?</Trans>
              ) : (
                <Trans>Remove {environment.name}?</Trans>
              )}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {kind === "local" ? (
                <Trans>
                  This permanently deletes its conversations, agents, workspaces, and settings from
                  this computer.
                </Trans>
              ) : (
                <Trans>The server and its data are not affected.</Trans>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removing}>
              <Trans>Cancel</Trans>
            </AlertDialogCancel>
            <Button variant="destructive" disabled={removing} onClick={() => void remove()}>
              {kind === "local" ? <Trans>Delete</Trans> : <Trans>Remove</Trans>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function RunnerPanel({
  environment: { id, status, runner },
}: {
  environment: EnvironmentView & LocalEnvironment;
}) {
  const desktop = useDesktop();
  const messages = useMessages();
  if (!runner || status.state !== "running") return null;

  if (runner.state === "preparing")
    return (
      <div className="flex min-w-0 items-center gap-2 text-muted-foreground">
        <LoaderCircleIcon className="size-4 shrink-0 animate-spin" />
        <div className="flex min-w-0 flex-col">
          <RunnerStep runner={runner} />
        </div>
      </div>
    );

  if (runner.state === "ready")
    return (
      <Button
        type="button"
        variant="outline"
        className="w-fit"
        onClick={() => void desktop.prepareRunner({ id, update: true })}
      >
        <Trans>Update runner image</Trans>
      </Button>
    );

  const missing = runner.error.code === "runtime-missing";
  return (
    <div className="flex flex-col gap-3">
      <FieldError>{messages.error(runner.error)}</FieldError>
      {runner.error.detail && !missing && (
        <pre className="max-h-40 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap select-text">
          {runner.error.detail}
        </pre>
      )}
      <Button
        type="button"
        variant="outline"
        className="w-fit"
        onClick={() => void desktop.prepareRunner({ id, install: missing })}
      >
        {missing ? <Trans>Install</Trans> : <Trans>Try again</Trans>}
      </Button>
    </div>
  );
}
