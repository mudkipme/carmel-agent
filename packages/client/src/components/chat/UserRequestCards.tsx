import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type { SessionSecret, UserRequest } from "@carmel-agent/shared";
import { KeyRoundIcon, MessageCircleQuestionIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { FormField } from "@/components/harness/form-primitives";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useAsyncAction } from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { statusLabel } from "@/lib/labels";
import { AgentRequestCard } from "./AgentRequestCard";

type CardBase = {
  disabled: boolean;
  canManageAgentSecrets: boolean;
  sharedAgent: boolean;
  onChanged: () => Promise<void>;
  onContinue: () => Promise<unknown>;
};

export function UserRequestCards({ requests, ...rest }: CardBase & { requests: UserRequest[] }) {
  if (!requests.length) return null;
  return (
    <div className="flex flex-col gap-3">
      {requests.map((r) => (
        <UserRequestCard key={r.id} request={r} {...rest} />
      ))}
    </div>
  );
}

function UserRequestCard({
  request,
  disabled,
  canManageAgentSecrets,
  sharedAgent,
  onChanged,
  onContinue,
}: CardBase & { request: UserRequest }) {
  const { i18n } = useLingui();
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [existing, setExisting] = useState<SessionSecret>();
  const { busy, error, setError, run } = useAsyncAction();
  const pending = request.status === "pending";
  const isSecret = request.kind === "secret";
  const locked = disabled || busy;
  const inputId = `request-${request.id}`;

  useEffect(() => {
    if (!pending) setSecretValue("");
    if (!isSecret || !pending) return;
    let cancelled = false;
    void api
      .listSessionSecrets(request.sessionId)
      .then((s) => !cancelled && setExisting(s.find((x) => x.name === request.secret?.name)))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isSecret, pending, request.secret?.name, request.sessionId]);

  const act = (action: () => Promise<unknown>, resume = false) =>
    run(async () => {
      try {
        await action();
        setSecretValue("");
        await onChanged();
        if (resume) await onContinue();
      } catch (err) {
        setError(errorMessage(err, i18n._("Unable to respond to this request.")));
      }
    });

  const extraButtons: Array<{
    key: string;
    variant: "default" | "outline" | "ghost";
    label: ReactNode;
    onClick: () => void;
  }> = [];
  if (pending) {
    if (existing)
      extraButtons.push({
        key: "saved",
        variant: "outline",
        label: <Trans>Use saved credential</Trans>,
        onClick: () => void act(() => api.useRequestedSecret(request.sessionId, request.id), true),
      });
    extraButtons.push({
      key: "decline",
      variant: "ghost",
      label: <Trans>Decline</Trans>,
      onClick: () => void act(() => api.cancelUserRequest(request.sessionId, request.id), true),
    });
  } else {
    if (request.delivery === "pending")
      extraButtons.push({
        key: "resume",
        variant: "default",
        label: <Trans>Resume agent</Trans>,
        onClick: () => void act(onContinue),
      });
    if (request.credential && canManageAgentSecrets) {
      const isSess = request.credential.scope === "session";
      extraButtons.push({
        key: "scope",
        variant: "outline",
        label: isSess ? i18n._("Save to environment") : i18n._("Use in this session only"),
        onClick: () =>
          void act(() =>
            (isSess ? api.promoteSessionSecret : api.demoteEnvironmentSecret)(
              request.sessionId,
              request.credential!.id,
            ),
          ),
      });
    }
    if (request.credential && (request.credential.scope === "session" || canManageAgentSecrets))
      extraButtons.push({
        key: "revoke",
        variant: "ghost",
        label: <Trans>Revoke credential</Trans>,
        onClick: () =>
          void act(() => api.revokeSessionSecret(request.sessionId, request.credential!.id)),
      });
  }

  const opts = request.question?.options.map((o) => (
    <ToggleGroupItem key={o.id} value={o.id} aria-label={o.label} title={o.description}>
      {o.label}
    </ToggleGroupItem>
  ));

  return (
    <AgentRequestCard
      label={
        isSecret
          ? i18n._("Credential request: {value}", { value: request.secret?.name })
          : i18n._("Question from agent")
      }
      kind={request.kind}
      icon={
        isSecret ? (
          <KeyRoundIcon aria-hidden="true" />
        ) : (
          <MessageCircleQuestionIcon aria-hidden="true" />
        )
      }
      title={isSecret ? request.secret?.name : request.question?.question}
      status={
        pending
          ? i18n._("Waiting for you")
          : request.status === "answered"
            ? i18n._("Answered")
            : statusLabel(request.status)
      }
      description={
        isSecret
          ? request.secret?.reason
          : pending
            ? i18n._("Choose an option or enter your answer.")
            : i18n._("Your response is saved with this conversation.")
      }
      actions={
        <>
          {pending && (
            <Button
              type="submit"
              form={inputId}
              size="sm"
              disabled={locked || (isSecret ? !secretValue : !selected.length && !text.trim())}
            >
              {isSecret ? i18n._("Provide credential") : i18n._("Submit answer")}
            </Button>
          )}
          {extraButtons.map((b) => (
            <Button key={b.key} variant={b.variant} size="sm" disabled={locked} onClick={b.onClick}>
              {b.label}
            </Button>
          ))}
        </>
      }
    >
      {pending ? (
        <form
          id={inputId}
          onSubmit={(e) => {
            e.preventDefault();
            if (!locked)
              void act(
                () =>
                  isSecret
                    ? api.provideRequestedSecret(request.sessionId, request.id, secretValue)
                    : api.answerQuestion(request.sessionId, request.id, { selected, text }),
                true,
              );
          }}
        >
          <FieldGroup>
            {isSecret ? (
              <FormField
                htmlFor={`${inputId}-secret`}
                label={<Trans>Secret value</Trans>}
                description={
                  <Trans>
                    Available to this session’s shell. The submitted value is stored separately and
                    is not sent as a chat message.
                  </Trans>
                }
              >
                <Textarea
                  id={`${inputId}-secret`}
                  className="max-h-48 font-mono"
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  value={secretValue}
                  disabled={locked}
                  aria-invalid={Boolean(error)}
                  maxLength={65536}
                  onChange={(e) => setSecretValue(e.target.value)}
                />
              </FormField>
            ) : (
              <>
                {request.question!.options.length > 0 && (
                  <Field>
                    <FieldLabel>
                      <Trans>Options</Trans>
                    </FieldLabel>
                    {request.question!.multiple ? (
                      <ToggleGroup
                        type="multiple"
                        variant="outline"
                        spacing={2}
                        value={selected}
                        onValueChange={setSelected}
                        disabled={locked}
                        className="flex-wrap"
                        aria-label={i18n._("Answer options")}
                      >
                        {opts}
                      </ToggleGroup>
                    ) : (
                      <ToggleGroup
                        type="single"
                        variant="outline"
                        spacing={2}
                        value={selected[0] ?? ""}
                        onValueChange={(v) => setSelected(v ? [v] : [])}
                        disabled={locked}
                        className="flex-wrap"
                        aria-label={i18n._("Answer options")}
                      >
                        {opts}
                      </ToggleGroup>
                    )}
                  </Field>
                )}
                {request.question!.allowFreeText && (
                  <FormField htmlFor={`${inputId}-text`} label={<Trans>Your answer</Trans>}>
                    <Textarea
                      id={`${inputId}-text`}
                      value={text}
                      onChange={(e) => setText(e.target.value)}
                      disabled={locked}
                      maxLength={12000}
                      aria-invalid={Boolean(error)}
                    />
                  </FormField>
                )}
              </>
            )}
          </FieldGroup>
        </form>
      ) : isSecret ? (
        <p className="text-sm text-muted-foreground">
          {request.credential
            ? i18n._("Credential provided · {value}", {
                value:
                  request.credential.scope === "agent"
                    ? i18n._("Saved to environment")
                    : i18n._("This session only"),
              })
            : request.status === "answered"
              ? i18n._("Credential revoked.")
              : i18n._("No credential was provided.")}
        </p>
      ) : request.answer ? (
        <p className="text-sm whitespace-pre-wrap">
          {[
            ...request.answer.selected.map(
              (id) => request.question!.options.find((o) => o.id === id)?.label,
            ),
            request.answer.text,
          ]
            .filter(Boolean)
            .join("\n")}
        </p>
      ) : null}
      {sharedAgent && isSecret && request.credential?.scope === "agent" && (
        <p className="mt-2 text-sm text-muted-foreground">
          <Trans>People who can run this shared agent can use this credential.</Trans>
        </p>
      )}
      {error && (
        <Alert variant="destructive" className="mt-3">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </AgentRequestCard>
  );
}
