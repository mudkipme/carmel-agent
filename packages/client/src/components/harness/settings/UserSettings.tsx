import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { KeyRoundIcon, Trash2Icon, UserPlusIcon } from "lucide-react";
import { useState } from "react";
import type { User, UserRole } from "@carmel-agent/shared";
import { ActionBtn, IconBtn } from "@/components/chat/ui-kit";
import { SectionHeader, SelectField } from "@/components/harness/form-primitives";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useAsyncAction } from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { setResourceData } from "@/lib/resource-cache";
import { useHarnessStore } from "@/store/harness-store";
import { confirmRun } from "./actions";
import { FieldList, FormActions } from "./FieldList";

const emptyDraft = { username: "", email: "", password: "", role: "user" as UserRole };

export function UserSettings() {
  const { i18n } = useLingui();
  const currentUserId = useHarnessStore((s) => s.activeUserId);
  const usersRes = useRemoteResource({ key: "admin-users", load: () => api.listUsers() });
  const [draft, setDraft] = useState(emptyDraft);
  const patch = (next: Partial<typeof draft>) => setDraft((cur) => ({ ...cur, ...next }));
  const [reset, setReset] = useState<{ userId: string; password: string } | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const createAction = useAsyncAction();
  const setUsers = (fn: (cur: User[]) => User[]) =>
    setResourceData<User[]>("admin-users", (cur) => fn(cur ?? []));
  const roleOptions = [
    { value: "user", label: <Trans>User</Trans> },
    { value: "admin", label: <Trans>Admin</Trans> },
  ];

  const runOp = async (op: () => Promise<string | void>, fallback: string) => {
    setStatus(null);
    try {
      const msg = await op();
      if (msg) setStatus(msg);
    } catch (error) {
      setStatus(errorMessage(error, fallback));
    }
  };

  return (
    <div className="grid gap-6">
      <section className="grid gap-3">
        {usersRes.error ? <p className="text-sm text-destructive">{usersRes.error}</p> : null}
        <div className="grid gap-2 rounded-md border p-2">
          {(usersRes.data ?? []).map((user) => (
            <div key={user.id} className="grid gap-2 px-2 py-1.5">
              <div className="flex items-center justify-between gap-3 text-sm">
                <span className="min-w-0">
                  <span className="block truncate font-medium">{user.username ?? user.name}</span>
                  <span className="block truncate text-xs text-muted-foreground">{user.email}</span>
                </span>
                {user.id === currentUserId ? (
                  <Badge variant="default">
                    <Trans>{user.role} (you)</Trans>
                  </Badge>
                ) : (
                  <div className="flex shrink-0 items-center gap-2">
                    <SelectField
                      value={user.role}
                      triggerClassName="h-8 w-28"
                      options={roleOptions}
                      onValueChange={(v) =>
                        void runOp(async () => {
                          const u = await api.updateUserRole(user.id, v as UserRole);
                          setUsers((cur) => cur.map((item) => (item.id === user.id ? u : item)));
                        }, i18n._("Unable to update role."))
                      }
                    />
                    <IconBtn
                      icon={KeyRoundIcon}
                      iconClass="size-4"
                      label={i18n._("Reset password")}
                      onClick={() =>
                        setReset((cur) =>
                          cur?.userId === user.id ? null : { userId: user.id, password: "" },
                        )
                      }
                    />
                    <IconBtn
                      icon={Trash2Icon}
                      iconClass="size-4"
                      label={i18n._("Delete user")}
                      onClick={() =>
                        void confirmRun(
                          [
                            i18n._("Delete {value}?", { value: user.username ?? user.name }),
                            i18n._(
                              "Their agents and models will transfer to your account; their sessions will be deleted.",
                            ),
                            i18n._("Delete user"),
                          ],
                          () =>
                            runOp(async () => {
                              await api.deleteUser(user.id);
                              setUsers((cur) => cur.filter((u) => u.id !== user.id));
                            }, i18n._("Unable to delete user.")),
                        )
                      }
                    />
                  </div>
                )}
              </div>
              {reset?.userId === user.id ? (
                <div className="flex items-center gap-2">
                  <Input
                    value={reset.password}
                    type="password"
                    autoComplete="new-password"
                    placeholder={i18n._("New password")}
                    onChange={(e) => setReset({ userId: user.id, password: e.target.value })}
                  />
                  <FormActions
                    className="flex items-center gap-2"
                    disabled={reset.password.length < 8}
                    onCancel={() => setReset(null)}
                    submitLabel={<Trans>Set</Trans>}
                    onSubmit={() =>
                      void runOp(async () => {
                        await api.resetUserPassword(user.id, reset.password);
                        setReset(null);
                        return i18n._("Password reset.");
                      }, i18n._("Unable to reset password."))
                    }
                  />
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </section>
      <section className="grid gap-3 border-t pt-6">
        <SectionHeader title={i18n._("Create user")} />
        <FieldList
          bare
          state={[draft, patch]}
          fields={[
            { name: "username", label: <Trans>Username</Trans>, autoComplete: "off" },
            { name: "email", label: <Trans>Email</Trans>, type: "email", autoComplete: "off" },
            {
              name: "password",
              label: <Trans>Password</Trans>,
              type: "password",
              autoComplete: "new-password",
            },
            {
              as: "select",
              name: "role",
              label: <Trans>Role</Trans>,
              triggerClassName: "w-full",
              options: roleOptions,
            },
          ]}
        />
        {status ? <p className="text-sm text-muted-foreground">{status}</p> : null}
        <ActionBtn
          variant="default"
          size="default"
          icon={UserPlusIcon}
          label={<Trans>Create user</Trans>}
          disabled={
            createAction.busy ||
            !draft.username.trim() ||
            !draft.email.trim() ||
            draft.password.length < 8
          }
          onClick={() =>
            void createAction.run(() =>
              runOp(async () => {
                const created = await api.createUser(draft);
                setUsers((cur) => [...cur, created]);
                setDraft(emptyDraft);
                return i18n._("Created {username}.", { username: created.username });
              }, i18n._("Unable to create user.")),
            )
          }
        />
        <p className="text-xs text-muted-foreground">
          <Trans>Password must be at least 8 characters.</Trans>
        </p>
      </section>
    </div>
  );
}
