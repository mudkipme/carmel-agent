import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { CheckCircle2Icon, ExternalLinkIcon, KeyRoundIcon, PlusIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  defaultBaseUrlForProvider,
  OPENAI_COMPATIBLE_PROVIDER,
  type OAuthLoginFlowState,
  type OpenAICompatibleApi,
  type ProviderConfig,
} from "@carmel-agent/shared";
import { ActionBtn, Segmented } from "@/components/chat/ui-kit";
import { EmptyState, SelectField } from "@/components/harness/form-primitives";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useAsyncAction } from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { showError } from "@/lib/errors";
import { createClientId } from "@/lib/id";
import { useHarnessStore } from "@/store/harness-store";
import { confirmRun } from "./actions";
import { FieldList, ResourceListRow } from "./FieldList";

type AuthType = "api_key" | "oauth";
type Draft = {
  configId: string;
  provider: string;
  authType: AuthType;
  label: string;
  baseUrl: string;
  apiKey: string;
  api: OpenAICompatibleApi;
};

function useProviderOAuth() {
  const { i18n } = useLingui();
  const bootstrap = useHarnessStore((s) => s.bootstrap);
  const [flow, setFlow] = useState<OAuthLoginFlowState | null>(null);
  const [value, setInput] = useState("");
  const input = value || flow?.prompt?.default || "";
  const gen = useRef(0);

  useEffect(() => {
    if (!flow || flow.status === "success" || flow.status === "error") return;
    const current = gen.current;
    const id = window.setInterval(() => {
      void api
        .getOAuthLoginFlow(flow.id)
        .then((next) => {
          if (gen.current !== current) return;
          setFlow(next);
          if (next.status === "success") void bootstrap();
        })
        .catch(() => {});
    }, 1000);
    return () => window.clearInterval(id);
  }, [bootstrap, flow]);

  return {
    flow,
    input,
    setFlow,
    setInput,
    reset: () => {
      gen.current += 1;
      setFlow(null);
      setInput("");
    },
    start: async (providerConfigId: string) => {
      setInput("");
      const current = ++gen.current;
      try {
        const next = await api.startProviderOAuthLogin(providerConfigId);
        if (gen.current !== current) return;
        setFlow(next);
        if (next.auth?.url) window.open(next.auth.url, "_blank", "noopener,noreferrer");
      } catch (error) {
        showError(i18n._("Unable to start OAuth login"), error);
      }
    },
    submit: async () => {
      if (!flow) return;
      try {
        const next = await api.submitOAuthLoginFlowInput(flow.id, input);
        setInput("");
        setFlow(next);
      } catch (error) {
        showError(i18n._("Unable to submit OAuth login"), error);
      }
    },
  };
}

export function ProviderSettings() {
  const { i18n } = useLingui();
  const providerConfigs = useHarnessStore((s) => s.providerConfigs);
  const modelRefs = useHarnessStore((s) => s.modelRefs);
  const activeUserId = useHarnessStore((s) => s.activeUserId);
  const catalogProviders = useHarnessStore((s) => s.modelCatalog.providers);
  const { upsertProviderConfig, deleteProviderConfig } = useHarnessStore.getState();
  const oauthProviders = useRemoteResource({
    key: "oauth-providers",
    load: () => api.getOAuthProviders().catch(() => []),
  });
  const providers = [...catalogProviders].sort((a, b) => a.name.localeCompare(b.name));
  const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? id;
  const [draft, setDraft] = useState<Draft | null>(null);
  const saveAction = useAsyncAction();
  const oauth = useProviderOAuth();

  const patch = (next: Partial<Draft>) => setDraft((cur) => (cur ? { ...cur, ...next } : cur));
  const close = () => {
    setDraft(null);
    oauth.reset();
  };
  const open = (c?: ProviderConfig) => {
    setDraft({
      configId: c?.id ?? createClientId("provider"),
      provider: c?.provider ?? "",
      authType: c?.authType ?? "api_key",
      label: c?.label ?? "",
      baseUrl: c?.baseUrl ?? "",
      apiKey: "",
      api: c?.api ?? "openai-completions",
    });
    oauth.reset();
  };
  const needsCred = (c: ProviderConfig) => {
    if (c.provider === OPENAI_COMPATIBLE_PROVIDER) return false;
    const p = providers.find((item) => item.id === c.provider);
    return p && p.authTypes.length === 0
      ? false
      : c.authType === "oauth"
        ? !c.hasOAuth
        : !c.hasApiKey;
  };

  const selected = draft ? providerConfigs.find((c) => c.id === draft.configId) : undefined;
  const info = draft ? providers.find((p) => p.id === draft.provider) : undefined;
  const authTypes = info?.authTypes ?? (["api_key"] as AuthType[]);
  const isCustom = draft?.provider === OPENAI_COMPATIBLE_PROVIDER;
  const canSave = Boolean(draft?.provider) && (!isCustom || Boolean(draft?.baseUrl.trim()));
  const usesOAuth = draft?.authType === "oauth" && authTypes.includes("oauth");
  const signedIn = Boolean(selected?.hasOAuth) || oauth.flow?.status === "success";
  const signingIn = Boolean(oauth.flow) && oauth.flow?.status !== "error" && !signedIn;

  const save = (signIn: boolean) =>
    saveAction.run(async () => {
      if (!draft || !canSave) return;
      try {
        await upsertProviderConfig({
          id: draft.configId,
          userId: activeUserId,
          label: draft.label.trim() || providerName(draft.provider),
          provider: draft.provider,
          authType: authTypes.includes(draft.authType) ? draft.authType : "api_key",
          apiKey: draft.authType === "api_key" && draft.apiKey ? draft.apiKey : undefined,
          baseUrl: draft.baseUrl.trim() || defaultBaseUrlForProvider(draft.provider) || undefined,
          api: isCustom ? draft.api : undefined,
          createdAt: selected?.createdAt ?? Date.now(),
          updatedAt: Date.now(),
        });
        patch({ apiKey: "" });
        if (signIn) await oauth.start(draft.configId);
        else close();
      } catch (error) {
        showError(i18n._("Unable to save provider"), error);
      }
    });

  const remove = (c: ProviderConfig) => {
    const length = modelRefs.filter((m) => m.providerConfigId === c.id).length;
    return confirmRun(
      [
        i18n._("Delete {label}?", { label: c.label }),
        i18n._(
          "This also removes {length} model entries. Affected agents and sessions will fall back automatically.",
          { length },
        ),
        i18n._("Delete provider"),
      ],
      async () => {
        await deleteProviderConfig(c.id);
        if (draft?.configId === c.id) close();
      },
      i18n._("Unable to delete provider"),
    );
  };

  const flow = oauth.flow;
  return (
    <section className="grid gap-4">
      {providerConfigs.length === 0 ? (
        <EmptyState
          className="min-h-48 border"
          icon={<KeyRoundIcon />}
          title={<Trans>No providers yet</Trans>}
          description={<Trans>Connect a model provider, then add its models in Models.</Trans>}
          action={
            <ActionBtn
              variant="default"
              size="default"
              icon={PlusIcon}
              label={<Trans>Add provider</Trans>}
              onClick={() => open()}
            />
          }
        />
      ) : (
        <>
          <ul className="grid gap-2">
            {providerConfigs.map((c) => {
              const name = providerName(c.provider);
              const modelCount = modelRefs.filter((m) => m.providerConfigId === c.id).length;
              const missing = needsCred(c);
              const details = [
                c.label === name ? null : name,
                c.baseUrl,
                i18n._("{modelCount, plural, one {# model} other {# models}}", { modelCount }),
              ].filter(Boolean);
              return (
                <li key={c.id}>
                  <ResourceListRow
                    onClick={() => open(c)}
                    title={
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-medium">{c.label}</span>
                        {missing ? (
                          <Badge
                            variant="outline"
                            className="border-destructive/40 text-destructive"
                          >
                            {c.authType === "oauth" ? (
                              <Trans>Not signed in</Trans>
                            ) : (
                              <Trans>No API key</Trans>
                            )}
                          </Badge>
                        ) : null}
                      </span>
                    }
                    subtitle={<span className="mt-0.5 block truncate">{details.join(" · ")}</span>}
                    actions={
                      modelCount === 0 && !missing ? (
                        <Button asChild variant="ghost" size="sm">
                          <Link to="/settings/models">
                            <Trans>Add models</Trans>
                          </Link>
                        </Button>
                      ) : null
                    }
                    onDelete={() => void remove(c)}
                    deleteTitle={i18n._("Delete provider")}
                  />
                </li>
              );
            })}
          </ul>
          <div>
            <ActionBtn
              variant="outline"
              icon={PlusIcon}
              label={<Trans>Add provider</Trans>}
              onClick={() => open()}
            />
          </div>
        </>
      )}

      <Dialog open={draft !== null} onOpenChange={(isOpen) => !isOpen && close()}>
        <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{selected ? i18n._("Edit provider") : i18n._("Add provider")}</DialogTitle>
          </DialogHeader>
          {draft ? (
            <form
              className="grid gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                if (signedIn && flow) close();
                else void save(usesOAuth && !selected?.hasOAuth);
              }}
            >
              <FieldList
                bare
                state={[draft, patch]}
                fields={[
                  {
                    as: "select",
                    id: "provider-type",
                    name: "provider",
                    label: <Trans>Provider</Trans>,
                    disabled: Boolean(selected),
                    placeholder: i18n._("Choose a provider"),
                    triggerClassName: "w-full",
                    options: providers.map((p) => ({ value: p.id, label: p.name })),
                    onChange: ((provider: string) => {
                      const next = providers.find((p) => p.id === provider);
                      patch({
                        provider,
                        authType: next?.authTypes[0] ?? "api_key",
                        baseUrl: defaultBaseUrlForProvider(provider),
                      });
                      oauth.reset();
                    }) as (v: never) => void,
                  },
                  ...(draft.provider
                    ? [
                        {
                          id: "provider-label",
                          name: "label",
                          label: <Trans>Name</Trans>,
                          placeholder: info?.name ?? draft.provider,
                        },
                        authTypes.length > 1 && (
                          <Segmented
                            key="auth-type"
                            className="w-full [&>*]:flex-1"
                            value={draft.authType}
                            onChange={(authType) => {
                              patch({ authType });
                              oauth.reset();
                            }}
                            options={[
                              { value: "api_key", label: <Trans>API key</Trans> },
                              { value: "oauth", label: <Trans>Sign in with account</Trans> },
                            ]}
                          />
                        ),
                        authTypes.length > 0 &&
                          !usesOAuth && {
                            id: "provider-api-key",
                            name: "apiKey",
                            label: <Trans>API key</Trans>,
                            type: "password",
                            autoComplete: "off",
                            placeholder: selected?.hasApiKey
                              ? i18n._("Saved · enter a new key to replace it")
                              : isCustom
                                ? i18n._("Optional")
                                : undefined,
                          },
                        usesOAuth && (
                          <div key="oauth" className="grid gap-3 rounded-md border p-3">
                            <div className="flex items-center justify-between gap-3">
                              <div className="min-w-0">
                                <div className="truncate text-sm font-medium">
                                  {oauthProviders.data?.find((p) => p.id === draft.provider)?.name}
                                </div>
                                <div className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
                                  {signedIn ? (
                                    <>
                                      <CheckCircle2Icon className="size-3.5 text-primary" />
                                      <Trans>Signed in</Trans>
                                    </>
                                  ) : flow && flow.status !== "error" ? (
                                    <Trans>Waiting for sign-in…</Trans>
                                  ) : (
                                    <Trans>Not signed in</Trans>
                                  )}
                                </div>
                              </div>
                              {selected?.hasOAuth && !flow ? (
                                <ActionBtn
                                  variant="outline"
                                  label={<Trans>Sign in again</Trans>}
                                  onClick={() => void oauth.start(draft.configId)}
                                />
                              ) : null}
                            </div>
                            {flow && flow.status !== "success" ? (
                              <>
                                {flow.auth ? (
                                  <ActionBtn
                                    variant="outline"
                                    size="default"
                                    icon={ExternalLinkIcon}
                                    label={<Trans>Open sign-in page</Trans>}
                                    onClick={() =>
                                      window.open(flow.auth?.url, "_blank", "noopener,noreferrer")
                                    }
                                  />
                                ) : null}
                                {flow.auth?.instructions ? (
                                  <p className="text-xs text-muted-foreground">
                                    {flow.auth.instructions}
                                  </p>
                                ) : null}
                                {flow.progress ? (
                                  <p className="text-xs text-muted-foreground">{flow.progress}</p>
                                ) : null}
                              </>
                            ) : null}
                            {flow?.prompt ? (
                              <div className="grid gap-2">
                                <p className="text-xs text-muted-foreground">
                                  {flow.prompt.message}
                                </p>
                                {flow.prompt.kind === "select" ? (
                                  <SelectField
                                    value={oauth.input}
                                    triggerClassName="w-full"
                                    onValueChange={oauth.setInput}
                                    options={(flow.prompt.options ?? []).map((o) => ({
                                      value: o.id,
                                      label: o.label,
                                    }))}
                                  />
                                ) : (
                                  <Input
                                    value={oauth.input}
                                    placeholder={flow.prompt.placeholder}
                                    onChange={(e) => oauth.setInput(e.target.value)}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") {
                                        e.preventDefault();
                                        void oauth.submit();
                                      }
                                    }}
                                  />
                                )}
                                <ActionBtn
                                  variant="secondary"
                                  size="default"
                                  label={<Trans>Continue</Trans>}
                                  onClick={() => void oauth.submit()}
                                  disabled={!flow.prompt.allowEmpty && !oauth.input}
                                />
                              </div>
                            ) : null}
                            {flow?.error ? (
                              <p className="text-xs text-destructive">{flow.error}</p>
                            ) : null}
                          </div>
                        ),
                        {
                          id: "provider-base-url",
                          name: "baseUrl",
                          label: <Trans>Base URL</Trans>,
                          required: isCustom,
                          placeholder: isCustom
                            ? "https://example.com/v1"
                            : (info?.defaultBaseUrl ?? i18n._("Provider default")),
                        },
                        isCustom && {
                          as: "select" as const,
                          id: "provider-api",
                          name: "api",
                          label: <Trans>API</Trans>,
                          triggerClassName: "w-full",
                          options: [
                            { value: "openai-completions", label: <Trans>Chat Completions</Trans> },
                            { value: "openai-responses", label: <Trans>Responses</Trans> },
                          ],
                        },
                      ]
                    : []),
                ]}
              />
              <DialogFooter>
                <Button type="button" variant="ghost" onClick={close}>
                  {signedIn && flow ? <Trans>Close</Trans> : <Trans>Cancel</Trans>}
                </Button>
                {signedIn && flow ? (
                  <Button type="submit">
                    <Trans>Done</Trans>
                  </Button>
                ) : (
                  <Button type="submit" disabled={!canSave || saveAction.busy || signingIn}>
                    {usesOAuth && !selected?.hasOAuth
                      ? !selected
                        ? i18n._("Add and sign in")
                        : i18n._("Save and sign in")
                      : !selected
                        ? i18n._("Add provider")
                        : i18n._("Save changes")}
                  </Button>
                )}
              </DialogFooter>
            </form>
          ) : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}
