import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { LogInIcon, ShieldCheckIcon } from "lucide-react";
import { FormEvent, useState } from "react";
import { FormField } from "@/components/harness/form-primitives";
import { OidcLoginButton } from "@/components/harness/OidcLoginButton";
import { LanguagePicker } from "@/components/harness/settings/LanguagePicker";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { FieldGroup, FieldSeparator } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { useHarnessStore } from "@/store/harness-store";

export function AuthScreen({ mode }: { mode: "login" | "setup" }) {
  const { i18n } = useLingui();
  const isSetup = mode === "setup";
  const login = useHarnessStore((s) => s.login);
  const setup = useHarnessStore((s) => s.setup);
  const error = useHarnessStore((s) => s.error);
  const authOptions = useHarnessStore((s) => s.authOptions);
  const passwordLogin = authOptions?.passwordLogin ?? true;
  const oidc = authOptions?.oidc;
  const [draft, setDraft] = useState({ username: "", email: "", password: "" });
  const [submitting, setSubmitting] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitting(true);
    try {
      if (isSetup) {
        await setup({
          username: draft.username,
          password: draft.password,
          email: draft.email || undefined,
        });
      } else {
        await login(draft.username, draft.password);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const ssoName = oidc?.providerName ?? i18n._("single sign-on");
  const description = isSetup
    ? passwordLogin
      ? i18n._("Create the first account. It will be the administrator.")
      : i18n._("The first person to sign in with {value} becomes the administrator.", {
          value: ssoName,
        })
    : passwordLogin
      ? i18n._("Sign in with a server-created account.")
      : i18n._("Sign in with {value}.", { value: ssoName });

  return (
    <main
      className={`flex min-h-[var(--app-height)] items-center justify-center p-4 ${isSetup ? "bg-muted/40" : "bg-muted"}`}
    >
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>{isSetup ? <Trans>Welcome to Carmel Agent</Trans> : "Carmel Agent"}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <LanguagePicker />
          {oidc ? (
            <OidcLoginButton
              providerName={oidc.providerName}
              label={
                isSetup
                  ? i18n._("Continue with {providerName}", { providerName: oidc.providerName })
                  : undefined
              }
              variant={passwordLogin ? "outline" : "default"}
            />
          ) : null}
          {oidc && passwordLogin ? (
            <FieldSeparator className="[&>span]:bg-card">
              <Trans>or</Trans>
            </FieldSeparator>
          ) : null}
          {passwordLogin ? (
            <form className="flex flex-col gap-4" onSubmit={submit}>
              <FieldGroup>
                <FormField label={<Trans>Username</Trans>} htmlFor={`${mode}-username`}>
                  <Input
                    id={`${mode}-username`}
                    value={draft.username}
                    autoComplete="username"
                    onChange={(e) => setDraft((d) => ({ ...d, username: e.target.value }))}
                  />
                </FormField>
                {isSetup ? (
                  <FormField label={<Trans>Email</Trans>} htmlFor="setup-email">
                    <Input
                      id="setup-email"
                      value={draft.email}
                      type="email"
                      autoComplete="email"
                      onChange={(e) => setDraft((d) => ({ ...d, email: e.target.value }))}
                    />
                  </FormField>
                ) : null}
                <FormField label={<Trans>Password</Trans>} htmlFor={`${mode}-password`}>
                  <Input
                    id={`${mode}-password`}
                    value={draft.password}
                    type="password"
                    autoComplete={isSetup ? "new-password" : "current-password"}
                    onChange={(e) => setDraft((d) => ({ ...d, password: e.target.value }))}
                  />
                </FormField>
              </FieldGroup>
              {error ? <p className="text-sm text-destructive">{error}</p> : null}
              <Button
                type="submit"
                disabled={
                  !draft.username ||
                  (isSetup ? draft.password.length < 8 : !draft.password) ||
                  submitting
                }
              >
                {isSetup ? (
                  <ShieldCheckIcon data-icon="inline-start" />
                ) : (
                  <LogInIcon data-icon="inline-start" />
                )}
                {isSetup
                  ? submitting
                    ? i18n._("Creating account")
                    : i18n._("Create admin account")
                  : submitting
                    ? i18n._("Signing in")
                    : i18n._("Sign in")}
              </Button>
              {isSetup ? (
                <p className="text-xs text-muted-foreground">
                  <Trans>Password must be at least 8 characters.</Trans>
                </p>
              ) : null}
            </form>
          ) : error ? (
            <p className="text-sm text-destructive">{error}</p>
          ) : null}
        </CardContent>
      </Card>
    </main>
  );
}
