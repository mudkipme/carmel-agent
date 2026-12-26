import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { KeySquareIcon, PlusIcon } from "lucide-react";
import { useState, type KeyboardEvent } from "react";
import type { ApiKey, ApiKeyCreated } from "@carmel-agent/shared";
import { ActionBtn } from "@/components/chat/ui-kit";
import { CopyButton } from "@/components/harness/form-primitives";
import { Button } from "@/components/ui/button";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { api } from "@/lib/api";
import { clientHost } from "@/lib/client-host";
import { confirmRun, useRefreshAction } from "./actions";
import { FieldList, FormActions, ResourceListRow, ResourceListSection } from "./FieldList";

export function ApiKeySettings() {
  const { i18n } = useLingui();
  const keys = useRemoteResource({ key: "api-keys", load: () => api.listApiKeys() });
  const { busy, error, setError, act } = useRefreshAction(keys.refresh);
  const [draftName, setDraftName] = useState<string>();
  const [created, setCreated] = useState<ApiKeyCreated>();

  const createKey = async () => {
    const name = draftName?.trim();
    if (!name) return setError(i18n._("A name is required."));
    await act(async () => {
      setCreated(await api.createApiKey(name));
      setDraftName(undefined);
    }, i18n._("Unable to create API key"));
  };

  const revokeKey = (key: ApiKey) =>
    confirmRun(
      [
        i18n._("Revoke {name}?", { name: key.name }),
        i18n._("Anything using this key stops working immediately."),
        i18n._("Revoke key"),
      ],
      () =>
        act(async () => {
          await api.deleteApiKey(key.id);
          if (created?.id === key.id) setCreated(undefined);
        }, i18n._("Unable to revoke API key")),
    );

  const copyRow = (value: string) => (
    <div className="flex min-w-0 items-center gap-2">
      <code className="min-w-0 flex-1 truncate font-mono text-sm select-all">{value}</code>
      <CopyButton text={value} title={i18n._("Copy")} />
    </div>
  );

  return (
    <ResourceListSection
      description={
        <Trans>
          Use your models from an OpenAI-compatible client. Tool calls return to that client to run.
        </Trans>
      }
      beforeList={
        <>
          <div className="grid gap-1 rounded-md border px-3 py-2 text-sm">
            <span className="text-muted-foreground">
              <Trans>Base URL</Trans>
            </span>
            {copyRow(`${clientHost.serverOrigin}/api/v1`)}
          </div>
          {created ? (
            <div className="grid gap-2 rounded-md border border-primary/40 bg-primary/5 px-3 py-2 text-sm">
              <p className="font-medium">
                <Trans>Copy your new key now — it will not be shown again.</Trans>
              </p>
              {copyRow(created.key)}
              <div className="flex justify-end">
                <Button variant="ghost" size="sm" onClick={() => setCreated(undefined)}>
                  <Trans>Done</Trans>
                </Button>
              </div>
            </div>
          ) : null}
        </>
      }
      items={keys.data}
      loading={keys.loading}
      empty={<Trans>No API keys yet.</Trans>}
      itemKey={(k) => k.id}
      renderItem={(k) => (
        <ResourceListRow
          icon={<KeySquareIcon className="size-4 shrink-0 text-muted-foreground" />}
          title={
            <>
              {k.name} <span className="font-mono text-muted-foreground">{k.prefix}…</span>
            </>
          }
          subtitle={
            <Trans>
              Created {new Date(k.createdAt).toLocaleString(i18n.locale)} ·{" "}
              {k.lastUsedAt
                ? i18n._("last used {value}", {
                    value: new Date(k.lastUsedAt).toLocaleString(i18n.locale),
                  })
                : "never used"}
            </Trans>
          }
          onDelete={() => void revokeKey(k)}
          deleteTitle={i18n._("Revoke key")}
          deleteDisabled={busy}
        />
      )}
      afterList={
        draftName !== undefined ? (
          <div className="grid gap-3 rounded-md border p-3">
            <FieldList
              bare
              fields={[
                {
                  id: "api-key-name",
                  label: <Trans>Name</Trans>,
                  autoFocus: true,
                  placeholder: i18n._("Laptop editor"),
                  maxLength: 100,
                  value: draftName,
                  onChange: setDraftName as (v: never) => void,
                  onKeyDown: (e: KeyboardEvent) => e.key === "Enter" && void createKey(),
                },
              ]}
            />
            <FormActions
              busy={busy}
              disabled={!draftName.trim()}
              onCancel={() => setDraftName(undefined)}
              onSubmit={() => void createKey()}
              submitLabel={<Trans>Create key</Trans>}
            />
          </div>
        ) : (
          <div>
            <ActionBtn
              variant="outline"
              icon={PlusIcon}
              disabled={busy}
              onClick={() => setDraftName("")}
              label={<Trans>Create key</Trans>}
            />
          </div>
        )
      }
      error={error ?? keys.error}
    />
  );
}
