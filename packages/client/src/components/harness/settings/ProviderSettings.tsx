import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import {
  CheckCircle2Icon,
  ExternalLinkIcon,
  KeyRoundIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { Link } from "react-router-dom";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useProviderConfigEditor, type ProviderAuthType } from "@/hooks/use-provider-config-editor";
import {
  OPENAI_COMPATIBLE_PROVIDER,
  type ModelRef,
  type OAuthProviderSummary,
  type OpenAICompatibleApi,
  type ProviderConfig,
} from "@carmel-agent/shared";

type Editor = ReturnType<typeof useProviderConfigEditor>;

export function ProviderSettings({
  providerConfigs,
  modelRefs,
  oauthProviders,
}: {
  providerConfigs: ProviderConfig[];
  modelRefs: ModelRef[];
  oauthProviders: OAuthProviderSummary[];
}) {
  const { i18n } = useLingui();
  const editor = useProviderConfigEditor(providerConfigs, modelRefs);

  return (
    <section className="grid gap-4">
      {providerConfigs.length === 0 ? (
        <Empty className="min-h-48 border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <KeyRoundIcon />
            </EmptyMedia>
            <EmptyTitle>
              <Trans>No providers yet</Trans>
            </EmptyTitle>
            <EmptyDescription>
              <Trans>Connect a model provider, then add its models in Models.</Trans>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button onClick={() => editor.open()}>
              <PlusIcon data-icon="inline-start" />
              <Trans>Add provider</Trans>
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <>
          <ul className="grid gap-2">
            {providerConfigs.map((config) => (
              <ProviderRow
                key={config.id}
                config={config}
                providerName={editor.providerName(config.provider)}
                modelCount={
                  modelRefs.filter((model) => model.providerConfigId === config.id).length
                }
                needsCredential={needsCredential(config, editor)}
                onEdit={() => editor.open(config)}
                onDelete={() => void editor.remove(config)}
              />
            ))}
          </ul>
          <div>
            <Button variant="outline" size="sm" onClick={() => editor.open()}>
              <PlusIcon data-icon="inline-start" />
              <Trans>Add provider</Trans>
            </Button>
          </div>
        </>
      )}

      <Dialog open={editor.isOpen} onOpenChange={(open) => !open && editor.close()}>
        <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {editor.selectedConfig ? i18n._("Edit provider") : i18n._("Add provider")}
            </DialogTitle>
          </DialogHeader>
          <ProviderForm editor={editor} oauthProviders={oauthProviders} />
        </DialogContent>
      </Dialog>
    </section>
  );
}

function needsCredential(config: ProviderConfig, editor: Editor) {
  if (config.provider === OPENAI_COMPATIBLE_PROVIDER) return false;
  const info = editor.providers.find((item) => item.id === config.provider);
  if (info && info.authTypes.length === 0) return false;
  return config.authType === "oauth" ? !config.hasOAuth : !config.hasApiKey;
}

function ProviderRow({
  config,
  providerName,
  modelCount,
  needsCredential,
  onEdit,
  onDelete,
}: {
  config: ProviderConfig;
  providerName: string;
  modelCount: number;
  needsCredential: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { i18n } = useLingui();
  const details = [
    config.label === providerName ? null : providerName,
    config.baseUrl,
    i18n._("{modelCount, plural, one {# model} other {# models}}", { modelCount }),
  ].filter(Boolean);

  return (
    <li className="flex min-w-0 items-center gap-2 rounded-md border bg-card p-1 pr-2">
      <button
        type="button"
        className="min-w-0 flex-1 rounded-sm px-2 py-1.5 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
        onClick={onEdit}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium">{config.label}</span>
          {needsCredential ? (
            <Badge variant="outline" className="border-destructive/40 text-destructive">
              {config.authType === "oauth" ? (
                <Trans>Not signed in</Trans>
              ) : (
                <Trans>No API key</Trans>
              )}
            </Badge>
          ) : null}
        </span>
        <span className="mt-0.5 block truncate text-xs text-muted-foreground">
          {details.join(" · ")}
        </span>
      </button>
      {modelCount === 0 && !needsCredential ? (
        <Button asChild variant="ghost" size="sm">
          <Link to="/settings/models">
            <Trans>Add models</Trans>
          </Link>
        </Button>
      ) : null}
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        title={i18n._("Delete provider")}
        onClick={onDelete}
      >
        <Trash2Icon />
      </Button>
    </li>
  );
}

function ProviderForm({
  editor,
  oauthProviders,
}: {
  editor: Editor;
  oauthProviders: OAuthProviderSummary[];
}) {
  const { i18n } = useLingui();
  const { selectedConfig, provider, providerInfo, authTypes, authType, oauth } = editor;
  const isNew = !selectedConfig;
  const usesOAuth = authType === "oauth" && authTypes.includes("oauth");
  const signedIn = Boolean(selectedConfig?.hasOAuth) || oauth.flow?.status === "success";
  const signingIn = Boolean(oauth.flow) && oauth.flow?.status !== "error" && !signedIn;

  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (signedIn && oauth.flow) editor.close();
        else void editor.save({ signIn: usesOAuth && !selectedConfig?.hasOAuth });
      }}
    >
      <Field>
        <FieldLabel htmlFor="provider-type">
          <Trans>Provider</Trans>
        </FieldLabel>
        <Select value={provider} disabled={!isNew} onValueChange={editor.selectProvider}>
          <SelectTrigger id="provider-type" className="w-full">
            <SelectValue placeholder={i18n._("Choose a provider")} />
          </SelectTrigger>
          <SelectContent className="max-h-72">
            <SelectGroup>
              {editor.providers.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.name}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </Field>

      {provider ? (
        <>
          <Field>
            <FieldLabel htmlFor="provider-label">
              <Trans>Name</Trans>
            </FieldLabel>
            <Input
              id="provider-label"
              value={editor.label}
              placeholder={providerInfo?.name ?? provider}
              onChange={(event) => editor.setLabel(event.target.value)}
            />
          </Field>

          {authTypes.length > 1 ? (
            <ToggleGroup
              type="single"
              variant="outline"
              className="w-full"
              value={authType}
              onValueChange={(value) => {
                if (!value) return;
                editor.setAuthType(value as ProviderAuthType);
                oauth.reset();
              }}
            >
              <ToggleGroupItem value="api_key" className="flex-1">
                <Trans>API key</Trans>
              </ToggleGroupItem>
              <ToggleGroupItem value="oauth" className="flex-1">
                <Trans>Sign in with account</Trans>
              </ToggleGroupItem>
            </ToggleGroup>
          ) : null}

          {authTypes.length > 0 && !usesOAuth ? (
            <Field>
              <FieldLabel htmlFor="provider-api-key">
                <Trans>API key</Trans>
              </FieldLabel>
              <Input
                id="provider-api-key"
                type="password"
                autoComplete="off"
                value={editor.apiKey}
                placeholder={
                  selectedConfig?.hasApiKey
                    ? i18n._("Saved · enter a new key to replace it")
                    : editor.isOpenAICompatible
                      ? i18n._("Optional")
                      : undefined
                }
                onChange={(event) => editor.setApiKey(event.target.value)}
              />
            </Field>
          ) : null}

          {usesOAuth ? (
            <OAuthPanel
              editor={editor}
              accountName={oauthProviders.find((item) => item.id === provider)?.name}
              signedIn={signedIn}
            />
          ) : null}

          <Field>
            <FieldLabel htmlFor="provider-base-url">
              <Trans>Base URL</Trans>
            </FieldLabel>
            <Input
              id="provider-base-url"
              value={editor.baseUrl}
              required={editor.isOpenAICompatible}
              placeholder={
                editor.isOpenAICompatible
                  ? "https://example.com/v1"
                  : (providerInfo?.defaultBaseUrl ?? i18n._("Provider default"))
              }
              onChange={(event) => editor.setBaseUrl(event.target.value)}
            />
          </Field>

          {editor.isOpenAICompatible ? (
            <Field>
              <FieldLabel htmlFor="provider-api">
                <Trans>API</Trans>
              </FieldLabel>
              <Select
                value={editor.api}
                onValueChange={(value) => editor.setApi(value as OpenAICompatibleApi)}
              >
                <SelectTrigger id="provider-api" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="openai-completions">
                      <Trans>Chat Completions</Trans>
                    </SelectItem>
                    <SelectItem value="openai-responses">
                      <Trans>Responses</Trans>
                    </SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
          ) : null}
        </>
      ) : null}

      <DialogFooter>
        <Button type="button" variant="ghost" onClick={editor.close}>
          {signedIn && oauth.flow ? <Trans>Close</Trans> : <Trans>Cancel</Trans>}
        </Button>
        {signedIn && oauth.flow ? (
          <Button type="submit">
            <Trans>Done</Trans>
          </Button>
        ) : (
          <Button type="submit" disabled={!editor.canSave || editor.saving || signingIn}>
            {usesOAuth && !selectedConfig?.hasOAuth
              ? isNew
                ? i18n._("Add and sign in")
                : i18n._("Save and sign in")
              : isNew
                ? i18n._("Add provider")
                : i18n._("Save changes")}
          </Button>
        )}
      </DialogFooter>
    </form>
  );
}

function OAuthPanel({
  editor,
  accountName,
  signedIn,
}: {
  editor: Editor;
  accountName?: string;
  signedIn: boolean;
}) {
  const { oauth, configId, selectedConfig } = editor;
  const flow = oauth.flow;

  return (
    <div className="grid gap-3 rounded-md border p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate text-sm font-medium">{accountName}</div>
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
        {selectedConfig?.hasOAuth && configId && !flow ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void oauth.start(configId)}
          >
            <Trans>Sign in again</Trans>
          </Button>
        ) : null}
      </div>
      {flow?.auth && flow.status !== "success" ? (
        <Button
          type="button"
          variant="outline"
          onClick={() => window.open(flow.auth?.url, "_blank", "noopener,noreferrer")}
        >
          <ExternalLinkIcon data-icon="inline-start" />
          <Trans>Open sign-in page</Trans>
        </Button>
      ) : null}
      {flow?.auth?.instructions && flow.status !== "success" ? (
        <p className="text-xs text-muted-foreground">{flow.auth.instructions}</p>
      ) : null}
      {flow?.progress && flow.status !== "success" ? (
        <p className="text-xs text-muted-foreground">{flow.progress}</p>
      ) : null}
      {flow?.prompt ? (
        <div className="grid gap-2">
          <p className="text-xs text-muted-foreground">{flow.prompt.message}</p>
          {flow.prompt.kind === "select" ? (
            <Select value={oauth.input} onValueChange={oauth.setInput}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {flow.prompt.options?.map((option) => (
                    <SelectItem key={option.id} value={option.id}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          ) : (
            <Input
              value={oauth.input}
              placeholder={flow.prompt.placeholder}
              onChange={(event) => oauth.setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                void oauth.submit();
              }}
            />
          )}
          <Button
            type="button"
            variant="secondary"
            onClick={() => void oauth.submit()}
            disabled={!flow.prompt.allowEmpty && !oauth.input}
          >
            <Trans>Continue</Trans>
          </Button>
        </div>
      ) : null}
      {flow?.error ? <p className="text-xs text-destructive">{flow.error}</p> : null}
    </div>
  );
}
