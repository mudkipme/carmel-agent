import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { KeySquareIcon, PlusIcon } from "lucide-react";
import { useState, type KeyboardEvent } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { useHarnessStore } from "@/store/harness-store";
import {
  apiKeyScopeSchema,
  type ApiKeyScope,
  type ApiKey,
  type ApiKeyCreated,
} from "@carmel-agent/shared";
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

  const agents = useHarnessStore((s) => s.agents);
  const [scopes, setScopes] = useState<ApiKeyScope[]>(["models:use"]);
  const [agentIds, setAgentIds] = useState<string[]>([]);
  const needsAgents = scopes.some((s) => s !== "models:use");
  const labels: Record<ApiKeyScope, string> = {
    "models:use": i18n._("Use models directly"),
    "agents:read": i18n._("List selected agents and available chat models"),
    "agents:run": i18n._("Run agents with their tools and stop replies in chats and Home"),
    "sessions:read": i18n._("Read my chats, Home and live replies"),
    "knowledge:read": i18n._("Search and read Knowledge"),
    "tasks:read": i18n._("Read my tasks"),
    "tasks:write": i18n._("Create and update tasks"),
  };
  const valid = !!draftName?.trim() && !!scopes.length && (!needsAgents || !!agentIds.length);
  const createKey = async () => {
    const name = draftName?.trim();
    if (!name) return setError(i18n._("A name is required."));
    if (!valid || busy) return;
    await act(async () => {
      setCreated(
        await api.createApiKey({ name, access: { scopes, agentIds: needsAgents ? agentIds : [] } }),
      );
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
      description={<Trans>Choose which actions and data an integration can access.</Trans>}
      beforeList={
        <>
          <div className="grid gap-1 rounded-md border px-3 py-2 text-sm">
            <span className="text-muted-foreground">
              <Trans>Base URL</Trans>
            </span>
            {copyRow(`${clientHost.serverOrigin}/api/v1`)}
            {copyRow(`${clientHost.serverOrigin}/api/integrations`)}
          </div>
          {created ? (
            <div className="grid gap-2 rounded-md border border-primary/40 bg-primary/5 px-3 py-2 text-sm">
              <p className="font-medium">
                <Trans>Copy your new key now — it will not be shown again.</Trans>
              </p>
              {copyRow(created.key)}
              {created.access?.agentIds.map((id) => (
                <div key={id}>
                  {agents.find((a) => a.id === id)?.name}
                  {copyRow(id)}
                </div>
              ))}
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
            <>
              {(k.access?.scopes ?? ["models:use"]).join(", ")}{" "}
              {k.access?.agentIds
                .map((id) => agents.find((a) => a.id === id)?.name ?? id)
                .join(", ")}
              <br />
              <Trans>
                Created {new Date(k.createdAt).toLocaleString(i18n.locale)} ·{" "}
                {k.lastUsedAt
                  ? i18n._("last used {value}", {
                      value: new Date(k.lastUsedAt).toLocaleString(i18n.locale),
                    })
                  : "never used"}
              </Trans>
            </>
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
            <fieldset className="grid gap-2 text-sm">
              {apiKeyScopeSchema.options.map((scope) => (
                <label className="flex items-center gap-2" key={scope}>
                  <Checkbox
                    checked={scopes.includes(scope)}
                    onCheckedChange={(checked) =>
                      setScopes((prev) =>
                        checked ? [...prev, scope] : prev.filter((s) => s !== scope),
                      )
                    }
                  />
                  {labels[scope]}{" "}
                  <code className="ml-auto text-xs text-muted-foreground">{scope}</code>
                </label>
              ))}
            </fieldset>
            {needsAgents && (
              <fieldset className="grid gap-2 text-sm">
                <legend className="mb-2 font-medium">{i18n._("Agents")}</legend>
                {agents.map((a) => (
                  <label className="flex items-center gap-2" key={a.id}>
                    <Checkbox
                      checked={agentIds.includes(a.id)}
                      onCheckedChange={(checked) =>
                        setAgentIds((prev) =>
                          checked ? [...prev, a.id] : prev.filter((id) => id !== a.id),
                        )
                      }
                    />
                    {a.name}
                  </label>
                ))}
              </fieldset>
            )}
            <FormActions
              busy={busy}
              disabled={!valid}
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
              onClick={() => {
                setDraftName("");
                setAgentIds([]);
                setScopes(["models:use"]);
              }}
              label={<Trans>Create key</Trans>}
            />
          </div>
        )
      }
      error={error ?? keys.error}
    />
  );
}
