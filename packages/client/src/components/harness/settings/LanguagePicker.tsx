import { useLingui } from "@lingui/react";
import { SelectField } from "@/components/harness/form-primitives";
import { setLanguagePreference, useLanguagePreference } from "@/lib/i18n";
import { isLanguagePreference } from "@/lib/locale";

const localeOptions = [
  ["en", "English"],
  ["ja", "日本語"],
  ["zh-Hans", "简体中文"],
  ["zh-Hant", "繁體中文"],
].map(([value, name]) => ({ value, label: <span lang={value}>{name}</span> }));

export function LanguagePicker() {
  const { i18n } = useLingui();
  return (
    <SelectField
      label={i18n._("Language")}
      value={useLanguagePreference()}
      triggerClassName="w-full sm:max-w-sm"
      onValueChange={(value) => isLanguagePreference(value) && setLanguagePreference(value)}
      options={[{ value: "system", label: i18n._("System") }, ...localeOptions]}
    />
  );
}
