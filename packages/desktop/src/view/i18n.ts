import { i18n } from "@lingui/core";
import { resolveLocale } from "@/lib/locale";
import { messages as en } from "./locales/en/messages.po";
import { messages as ja } from "./locales/ja/messages.po";
import { messages as zhHans } from "./locales/zh-Hans/messages.po";
import { messages as zhHant } from "./locales/zh-Hant/messages.po";

i18n.load({ en, ja, "zh-Hans": zhHans, "zh-Hant": zhHant });
const locale = resolveLocale(navigator.languages);
document.documentElement.lang = locale;
i18n.activate(locale);

export { i18n };
