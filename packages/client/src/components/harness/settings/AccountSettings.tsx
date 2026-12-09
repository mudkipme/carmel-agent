import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { LogOutIcon } from "lucide-react";
import { useState } from "react";
import { ActionBtn } from "@/components/chat/ui-kit";
import { SectionHeader } from "@/components/harness/form-primitives";
import { Button } from "@/components/ui/button";
import { useAsyncAction } from "@/hooks/use-ui-helpers";
import { errorMessage } from "@/lib/errors";
import { useHarnessStore } from "@/store/harness-store";
import { FieldList } from "./FieldList";

export function AccountSettings() {
  const { i18n } = useLingui();
  const user = useHarnessStore((s) => s.users.find((u) => u.id === s.activeUserId));
  const { updateAccount, logout } = useHarnessStore.getState();
  const [draft, setDraft] = useState({
    email: user?.email ?? "",
    currentPassword: "",
    newPassword: "",
  });
  const [status, setStatus] = useState<string | null>(null);
  const action = useAsyncAction();
  const patch = (next: Partial<typeof draft>) => setDraft((cur) => ({ ...cur, ...next }));
  const tooShort = draft.newPassword.length > 0 && draft.newPassword.length < 8;

  const save = () =>
    action.run(async () => {
      setStatus(null);
      try {
        await updateAccount(
          draft.currentPassword,
          draft.email.trim(),
          draft.newPassword || undefined,
        );
        patch({ currentPassword: "", newPassword: "" });
        setStatus(
          draft.newPassword ? i18n._("Email and password updated.") : i18n._("Email updated."),
        );
      } catch (error) {
        setStatus(errorMessage(error, i18n._("Unable to update account.")));
      }
    });

  return (
    <div className="grid gap-6">
      <section className="grid gap-4">
        {user ? (
          <p className="text-sm text-muted-foreground">
            <Trans>Signed in as {user.username ?? user.name}</Trans>
          </p>
        ) : null}
        <ActionBtn
          variant="outline"
          size="default"
          className="justify-self-start"
          icon={LogOutIcon}
          label={<Trans>Sign out</Trans>}
          onClick={() => void logout()}
        />
      </section>
      <section className="grid gap-3 border-t pt-6">
        {user?.hasPassword === false ? (
          <SectionHeader
            title={i18n._("Single sign-on")}
            description={i18n._(
              "This account signs in through your identity provider, which also manages its name and email. Changes there apply the next time you sign in.",
            )}
          />
        ) : (
          <>
            <SectionHeader
              title={i18n._("Email & password")}
              description={i18n._(
                "Confirm your current password to change your email. Leave the new password blank to keep it.",
              )}
            />
            <FieldList
              state={[draft, patch]}
              fields={[
                {
                  id: "account-email",
                  name: "email",
                  label: <Trans>Email</Trans>,
                  type: "email",
                  autoComplete: "email",
                },
                {
                  id: "account-current-password",
                  name: "currentPassword",
                  label: <Trans>Current password</Trans>,
                  type: "password",
                  autoComplete: "current-password",
                },
                {
                  id: "account-new-password",
                  name: "newPassword",
                  label: <Trans>New password (optional)</Trans>,
                  type: "password",
                  autoComplete: "new-password",
                },
              ]}
            />
            {tooShort ? (
              <p className="text-sm text-destructive">
                <Trans>New password must be at least 8 characters.</Trans>
              </p>
            ) : null}
            {status ? <p className="text-sm text-muted-foreground">{status}</p> : null}
            <Button
              className="justify-self-start"
              onClick={() => void save()}
              disabled={action.busy || !draft.currentPassword || !draft.email.trim() || tooShort}
            >
              <Trans>Save changes</Trans>
            </Button>
          </>
        )}
      </section>
    </div>
  );
}
