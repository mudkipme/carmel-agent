import { i18n } from "@/lib/i18n";
import { messages as en } from "./locales/en/messages.po";
import { messages as ja } from "./locales/ja/messages.po";
import { messages as zhHans } from "./locales/zh-Hans/messages.po";
import { messages as zhHant } from "./locales/zh-Hant/messages.po";

// Adds to the client's catalogs, which follow its language setting.
i18n.load({ en, ja, "zh-Hans": zhHans, "zh-Hant": zhHant });

export { i18n };
