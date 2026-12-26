import { Trans, useLingui } from "@lingui/react/macro";
import { LoaderCircleIcon } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { AppError, RuntimeId } from "../shared/types.ts";
import { useDesktop } from "./desktop.ts";
import { useMessages } from "./messages.ts";
import { RuntimeField, useRuntimes } from "./RuntimeField.tsx";

export function AddEnvironment({ onAdded }: { onAdded: () => void }) {
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex min-h-full max-w-md flex-col justify-center gap-5 p-6">
        <h1 className="text-lg font-semibold">
          <Trans>Add server</Trans>
        </h1>
        <Tabs defaultValue="local" className="gap-5">
          <TabsList className="w-full">
            <TabsTrigger value="local">
              <Trans>This computer</Trans>
            </TabsTrigger>
            <TabsTrigger value="remote">
              <Trans>Remote server</Trans>
            </TabsTrigger>
          </TabsList>
          <TabsContent value="local">
            <LocalForm onAdded={onAdded} />
          </TabsContent>
          <TabsContent value="remote">
            <RemoteForm onAdded={onAdded} />
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
}

function LocalForm({ onAdded }: { onAdded: () => void }) {
  const desktop = useDesktop();
  const messages = useMessages();
  const { t } = useLingui();
  const [name, setName] = useState(() => t`Local`);
  const runtimes = useRuntimes();
  const [choice, setChoice] = useState<RuntimeId | null>();
  const [error, setError] = useState<AppError>();
  const [submitting, setSubmitting] = useState(false);

  if (!runtimes)
    return <LoaderCircleIcon className="mx-auto size-5 animate-spin text-muted-foreground" />;

  const suggested = runtimes.find(
    ({ isDefault, state }) => state === "ready" || (isDefault && state !== "unsupported"),
  );
  const runtime = choice === undefined ? suggested?.id : (choice ?? undefined);
  const missing = runtimes.find(({ id }) => id === runtime)?.state === "missing";

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    const result = await desktop.addLocal({ name: name.trim() || t`Local`, runtime });
    setSubmitting(false);
    if (result.ok) onAdded();
    else setError(result.error);
  }

  return (
    <form onSubmit={submit}>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="local-name">
            <Trans>Name</Trans>
          </FieldLabel>
          <Input
            id="local-name"
            value={name}
            maxLength={60}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <RuntimeField
          runtimes={runtimes}
          value={runtime}
          onChange={(value) => setChoice(value ?? null)}
        />
        {error && <FieldError>{messages.error(error)}</FieldError>}
        <Button type="submit" disabled={submitting}>
          {missing ? <Trans>Install and set up</Trans> : <Trans>Set up</Trans>}
        </Button>
      </FieldGroup>
    </form>
  );
}

function RemoteForm({ onAdded }: { onAdded: () => void }) {
  const desktop = useDesktop();
  const messages = useMessages();
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<AppError>();
  const [submitting, setSubmitting] = useState(false);
  const canForce = error?.code === "unrecognized-server" || error?.code === "unreachable";

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    const result = await desktop.addRemote({ name, url, force: canForce });
    setSubmitting(false);
    if (result.ok) onAdded();
    else setError(result.error);
  }

  return (
    <form onSubmit={submit}>
      <FieldGroup>
        <Field data-invalid={Boolean(error) || undefined}>
          <FieldLabel htmlFor="remote-url">
            <Trans>Server address</Trans>
          </FieldLabel>
          <Input
            id="remote-url"
            autoFocus
            required
            placeholder="https://carmel.example.com"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-invalid={Boolean(error)}
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              setError(undefined);
            }}
          />
          {error && <FieldError>{messages.error(error)}</FieldError>}
        </Field>
        <Field>
          <FieldLabel htmlFor="remote-name">
            <Trans>Name</Trans>
          </FieldLabel>
          <Input
            id="remote-name"
            value={name}
            maxLength={60}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Button type="submit" disabled={submitting || !url.trim()}>
          {canForce ? <Trans>Add anyway</Trans> : <Trans>Add</Trans>}
        </Button>
      </FieldGroup>
    </form>
  );
}
