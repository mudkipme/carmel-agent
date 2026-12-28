import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import {
  DatabaseIcon,
  KeyRoundIcon,
  KeySquareIcon,
  MonitorIcon,
  TextSearchIcon,
  UserIcon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { SelectField } from "@/components/harness/form-primitives";
import { AccountSettings } from "@/components/harness/settings/AccountSettings";
import { ApiKeySettings } from "@/components/harness/settings/ApiKeySettings";
import { EmbeddingSettings } from "@/components/harness/settings/EmbeddingSettings";
import { LanguagePicker } from "@/components/harness/settings/LanguagePicker";
import { ModelSettings } from "@/components/harness/settings/ModelSettings";
import { ProviderSettings } from "@/components/harness/settings/ProviderSettings";
import { UserSettings } from "@/components/harness/settings/UserSettings";
import { Button } from "@/components/ui/button";
import { clientHost } from "@/lib/client-host";
import { setThemePreference, useThemePreference, type ThemePreference } from "@/lib/theme";
import { useHarnessStore } from "@/store/harness-store";
import { SettingsLayout } from "./SettingsLayout";

function AppearanceSettings() {
  const { i18n } = useLingui();
  const [value, setValue] = useState<ThemePreference>(useThemePreference());
  const [saved, setSaved] = useState<string | null>(null);
  return (
    <div className="grid gap-4">
      <LanguagePicker />
      <SelectField
        id="appearance-theme"
        label={<Trans>Theme</Trans>}
        value={value}
        triggerClassName="w-full sm:max-w-sm"
        onValueChange={(next) => {
          setValue(next as ThemePreference);
          setSaved(null);
        }}
        options={[
          { value: "system", label: <Trans>System</Trans> },
          { value: "light", label: <Trans>Light</Trans> },
          { value: "dark", label: <Trans>Dark</Trans> },
        ]}
      />
      {saved ? (
        <p role="status" className="text-sm text-muted-foreground">
          {saved}
        </p>
      ) : null}
      <Button
        type="button"
        className="justify-self-start"
        onClick={() => {
          setThemePreference(value);
          setSaved(i18n._("Appearance saved."));
        }}
      >
        <Trans>Save appearance</Trans>
      </Button>
    </div>
  );
}

/** Of no use on a server with one user that only this app can reach. */
const sharedServerSections = ["api-keys", "users", "account"];
const allSections = [
  ["models", /*i18n*/ "Models", DatabaseIcon, false, ModelSettings],
  ["providers", /*i18n*/ "Providers", KeyRoundIcon, true, ProviderSettings],
  ["embeddings", /*i18n*/ "Embeddings", TextSearchIcon, true, EmbeddingSettings],
  ["api-keys", /*i18n*/ "API Keys", KeySquareIcon, false, ApiKeySettings],
  ["appearance", /*i18n*/ "Appearance", MonitorIcon, false, AppearanceSettings],
  ["users", /*i18n*/ "Users", UsersIcon, true, UserSettings],
  ["account", /*i18n*/ "Account", UserIcon, false, AccountSettings],
] as const;

export function SettingsPage() {
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const { section } = useParams();
  const isAdmin = useHarnessStore(
    (s) => s.users.find((u) => u.id === s.activeUserId)?.role === "admin",
  );
  const host = clientHost.settingsSection;
  const sections = [
    ...allSections
      .filter(
        ([id, , , adminOnly]) =>
          (!adminOnly || isAdmin) && !(clientHost.singleUser && sharedServerSections.includes(id)),
      )
      .map(([id, label, icon, , component]) => ({ id, label: i18n._(label), icon, component })),
    ...(host ? [{ ...host, label: i18n._(host.label) }] : []),
  ];
  const current = sections.find(({ id }) => id === section) ?? sections[0]!;
  const Active = current.component;

  useEffect(() => {
    if (section !== current.id) navigate(`/settings/${current.id}`, { replace: true });
  }, [navigate, section, current.id]);

  return (
    <SettingsLayout
      title={i18n._("Settings")}
      backLabel={i18n._("Back to harness")}
      onBack={() => navigate("/")}
      activeSection={current.id}
      sections={sections.map(({ id, label, icon }) => ({ id, label, icon, to: `/settings/${id}` }))}
    >
      <Active />
    </SettingsLayout>
  );
}
