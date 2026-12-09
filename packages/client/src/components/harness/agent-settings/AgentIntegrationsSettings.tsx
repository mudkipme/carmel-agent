import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { ExternalLinkIcon } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import type { ImIntegration, ImPlatform, ImSetup } from "@carmel-agent/shared";
import { ActionBtn } from "@/components/chat/ui-kit";
import { CopyButton, FormField, SectionHeader } from "@/components/harness/form-primitives";
import { ResourceError, ResourceLoading } from "@/components/harness/ResourceFeedback";
import { confirmRun, useRefreshAction } from "@/components/harness/settings/actions";
import { FieldList, Notice } from "@/components/harness/settings/FieldList";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { api } from "@/lib/api";
import { platformLabel, statusLabel } from "@/lib/labels";

const emptyCreds = { token: "", appId: "", appSecret: "" };

export function AgentIntegrationsSettings({ agentId }: { agentId: string }) {
  const { i18n } = useLingui();
  const resource = useRemoteResource({
    key: `im-integrations:${agentId}`,
    load: async (signal) => {
      const [integrations, setups, deliveries] = await Promise.all([
        api.listImIntegrations(agentId, signal),
        api.listImSetups(agentId, signal),
        api.listImDeliveries(agentId, signal),
      ]);
      return { integrations, setups, deliveries };
    },
    topics: ["integrations"],
  });
  const data = resource.data;
  return (
    <section className="flex flex-col gap-6">
      <p className="text-sm text-muted-foreground">
        <Trans>
          Connections belong to you, including on shared agents. Use a dedicated bot for each.
        </Trans>
      </p>
      {resource.error ? (
        <ResourceError
          error={resource.error}
          title={i18n._("Unable to load integrations")}
          onRetry={resource.refresh}
        />
      ) : null}
      {resource.loading ? (
        <ResourceLoading label={i18n._("Loading integrations")} />
      ) : data ? (
        <>
          {(["telegram", "feishu", "lark"] as const).map((platform) => (
            <PlatformSettings
              key={platform}
              agentId={agentId}
              platform={platform}
              integration={data.integrations.find((item) => item.platform === platform)}
              setup={data.setups.find((item) => item.platform === platform)}
              onChange={resource.refresh}
            />
          ))}
          {data.deliveries.length ? (
            <section className="flex flex-col gap-3">
              <SectionHeader
                title={i18n._("Recent deliveries")}
                description={i18n._(
                  "Task execution and notification delivery are tracked separately. An uncertain delivery may already be in your chat; check before resending.",
                )}
              />
              <ul className="flex flex-col gap-2">
                {data.deliveries.slice(0, 10).map((d) => (
                  <li
                    key={d.id}
                    className="flex flex-wrap items-start justify-between gap-2 text-sm"
                  >
                    <div>
                      <p>
                        {platformLabel(d.platform)} ·{" "}
                        {new Date(d.createdAt).toLocaleString(i18n.locale)}
                      </p>
                      {d.error ? (
                        <p className="break-words text-muted-foreground">{d.error}</p>
                      ) : null}
                    </div>
                    <Badge
                      variant={
                        d.status === "failed" || d.status === "uncertain"
                          ? "destructive"
                          : "secondary"
                      }
                    >
                      {statusLabel(d.status)}
                    </Badge>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

function PlatformSettings({
  agentId,
  platform,
  integration,
  setup,
  onChange,
}: {
  agentId: string;
  platform: ImPlatform;
  integration?: ImIntegration;
  setup?: ImSetup;
  onChange: () => Promise<unknown>;
}) {
  const { i18n } = useLingui();
  const [editing, setEditing] = useState(false);
  const [creds, setCreds] = useState(emptyCreds);
  const patchCreds = (next: Partial<typeof creds>) => setCreds((cur) => ({ ...cur, ...next }));
  const { busy, error, act: runAct } = useRefreshAction(onChange);
  const act = async (op: () => Promise<unknown>) =>
    (await runAct(async () => {
      await op();
      return true;
    }, i18n._("Unable to update integration"))) === true;
  const pending = setup && ["authorizing", "pairing"].includes(setup.status);
  const isTg = platform === "telegram";

  const connect = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (
      await act(() =>
        api.connectIm(
          agentId,
          isTg
            ? { platform, token: creds.token }
            : { platform, appId: creds.appId, appSecret: creds.appSecret },
        ),
      )
    ) {
      setCreds(emptyCreds);
      setEditing(false);
    }
  };

  return (
    <section
      aria-label={i18n._("{platform} integration", { platform: platformLabel(platform) })}
      className="flex flex-col gap-4 border-b pb-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{platformLabel(platform)}</h3>
        <Badge variant={integration?.status === "error" ? "destructive" : "secondary"}>
          {integration ? statusLabel(integration.status) : i18n._("Not connected")}
        </Badge>
      </div>
      {integration ? (
        <>
          <p className="break-words text-sm text-muted-foreground">
            <Trans>
              {integration.botName} · Paired account {integration.senderId}
            </Trans>
          </p>
          {integration.error ? (
            <Notice destructive title={<Trans>Connection needs attention</Trans>}>
              {integration.error}
            </Notice>
          ) : null}
          <FieldList
            fields={[
              {
                as: "switch",
                id: `${platform}-enabled`,
                label: <Trans>Receive and send messages</Trans>,
                checked: integration.enabled,
                disabled: busy,
                onChange: ((enabled: boolean) =>
                  void act(() => api.updateIm(agentId, integration.id, { enabled }))) as (
                  v: never,
                ) => void,
              },
              {
                as: "switch",
                id: `${platform}-proactive`,
                label: <Trans>Allow proactive messages, including scheduled task alerts</Trans>,
                checked: integration.proactive,
                disabled: busy,
                onChange: ((proactive: boolean) =>
                  void act(() => api.updateIm(agentId, integration.id, { proactive }))) as (
                  v: never,
                ) => void,
              },
              {
                as: "switch",
                id: `${platform}-default`,
                label: <Trans>Default notification destination</Trans>,
                checked: integration.notificationDefault,
                disabled: busy || !integration.enabled || !integration.proactive,
                onChange: ((notificationDefault: boolean) =>
                  void act(() =>
                    api.updateIm(agentId, integration.id, { notificationDefault }),
                  )) as (v: never) => void,
              },
            ]}
          />
          <div className="flex flex-wrap gap-2">
            <ActionBtn
              variant="outline"
              disabled={busy || Boolean(pending)}
              label={<Trans>Replace credentials</Trans>}
              onClick={() => setEditing(!editing)}
            />
            <ActionBtn
              variant="outline"
              disabled={busy}
              label={<Trans>Reconnect</Trans>}
              onClick={() =>
                void act(() => api.updateIm(agentId, integration.id, { enabled: true }))
              }
            />
            <ActionBtn
              disabled={busy}
              label={<Trans>Disconnect</Trans>}
              onClick={() =>
                void confirmRun(
                  [
                    i18n._("Disconnect {value}?", { value: platformLabel(platform) }),
                    i18n._(
                      "Removes this connection and its credentials. Your Carmel conversations are kept.",
                    ),
                    i18n._("Disconnect"),
                  ],
                  () => act(() => api.disconnectIm(agentId, integration.id)),
                )
              }
            />
            {integration.sessionId ? (
              <Button asChild variant="ghost" size="sm">
                <Link to={`/agents/${agentId}/sessions/${integration.sessionId}`}>
                  <Trans>Open conversation</Trans>
                </Link>
              </Button>
            ) : null}
          </div>
        </>
      ) : (
        <p className="text-sm text-muted-foreground">
          {isTg
            ? i18n._("Create a dedicated bot with BotFather, then connect its token.")
            : i18n._("Scan a QR code to create and authorize a bot, or connect an existing app.")}
        </p>
      )}
      {setup ? <SetupProgress agentId={agentId} setup={setup} busy={busy} act={act} /> : null}
      {!pending && !editing && !integration ? (
        <div className="flex flex-wrap gap-2">
          {!isTg ? (
            <ActionBtn
              variant="default"
              disabled={busy}
              label={<Trans>Scan QR code</Trans>}
              onClick={() => void act(() => api.beginImQr(agentId, platform))}
            />
          ) : null}
          <ActionBtn
            variant={isTg ? "default" : "outline"}
            disabled={busy}
            label={isTg ? i18n._("Connect Telegram") : i18n._("Use existing app")}
            onClick={() => setEditing(true)}
          />
        </div>
      ) : null}
      {editing && !pending ? (
        <form onSubmit={(e) => void connect(e)} className="flex flex-col gap-3">
          <FieldList
            state={[creds, patchCreds]}
            fields={
              isTg
                ? [
                    {
                      id: `${platform}-token`,
                      name: "token",
                      label: <Trans>Bot token</Trans>,
                      required: true,
                      type: "password",
                      autoComplete: "new-password",
                      desc: (
                        <Trans>
                          Get this from @BotFather. Carmel stores it encrypted and never shows it
                          again.
                        </Trans>
                      ),
                    },
                  ]
                : [
                    {
                      id: `${platform}-app-id`,
                      name: "appId",
                      label: <Trans>App ID</Trans>,
                      required: true,
                    },
                    {
                      id: `${platform}-app-secret`,
                      name: "appSecret",
                      label: <Trans>App Secret</Trans>,
                      required: true,
                      type: "password",
                      autoComplete: "new-password",
                      desc: (
                        <Trans>
                          Enable the bot, publish the app, and subscribe to message events using a
                          long connection.
                        </Trans>
                      ),
                    },
                  ]
            }
          />
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy}>
              {busy ? i18n._("Connecting…") : i18n._("Connect")}
            </Button>
            <ActionBtn
              disabled={busy}
              label={<Trans>Cancel</Trans>}
              onClick={() => {
                setEditing(false);
                patchCreds({ token: "", appSecret: "" });
              }}
            />
          </div>
        </form>
      ) : null}
      {error ? (
        <Notice destructive title={<Trans>Unable to update integration</Trans>}>
          {error}
        </Notice>
      ) : null}
    </section>
  );
}

function SetupProgress({
  agentId,
  setup,
  busy,
  act,
}: {
  agentId: string;
  setup: ImSetup;
  busy: boolean;
  act: (op: () => Promise<unknown>) => Promise<boolean>;
}) {
  const { i18n } = useLingui();
  const pending = ["authorizing", "pairing"].includes(setup.status);
  return (
    <div className="flex flex-col gap-3">
      {setup.status === "authorizing" ? (
        <>
          <p className="text-sm">
            <Trans>Scan with the Feishu or Lark mobile app and approve creation of your bot.</Trans>
          </p>
          {setup.qrDataUrl ? (
            <img
              src={setup.qrDataUrl}
              alt={i18n._("Scan to create your Feishu or Lark bot")}
              className="size-56 max-w-full self-start rounded-md"
            />
          ) : null}
          {setup.verificationUrl ? (
            <Button asChild variant="outline" size="sm">
              <a href={setup.verificationUrl} target="_blank" rel="noreferrer">
                <Trans>Open authorization link</Trans>
                <ExternalLinkIcon data-icon="inline-end" />
              </a>
            </Button>
          ) : null}
        </>
      ) : setup.status === "pairing" ? (
        <>
          <p className="text-sm">
            <Trans>
              Finish connecting {setup.botName}: open the bot and send the command below from your
              private account.
            </Trans>
          </p>
          <FormField htmlFor={`${setup.id}-pair`} label={<Trans>Pairing command</Trans>}>
            <Input
              id={`${setup.id}-pair`}
              value={setup.pairCommand ?? ""}
              readOnly
              className="font-mono"
            />
          </FormField>
          <div className="flex flex-wrap gap-2">
            {setup.botUrl ? (
              <Button asChild size="sm">
                <a href={setup.botUrl} target="_blank" rel="noreferrer">
                  <Trans>Open bot</Trans>
                  <ExternalLinkIcon data-icon="inline-end" />
                </a>
              </Button>
            ) : null}
            <CopyButton
              text={setup.pairCommand ?? ""}
              variant="outline"
              size="sm"
              label={<Trans>Copy command</Trans>}
            />
          </div>
        </>
      ) : (
        <Notice
          title={
            setup.status === "expired"
              ? i18n._("Setup expired")
              : setup.status === "denied"
                ? i18n._("Authorization declined")
                : i18n._("Setup needs attention")
          }
        >
          {setup.error ?? i18n._("Start again when you are ready.")}
        </Notice>
      )}
      {pending ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            <Trans>Expires {new Date(setup.expiresAt).toLocaleTimeString(i18n.locale)}</Trans>
          </p>
          <ActionBtn
            disabled={busy}
            label={<Trans>Cancel setup</Trans>}
            onClick={() => void act(() => api.cancelImSetup(agentId, setup.id))}
          />
        </div>
      ) : null}
      {pending && setup.error ? (
        <Notice destructive title={<Trans>Check bot configuration</Trans>}>
          {setup.error}
        </Notice>
      ) : null}
    </div>
  );
}
