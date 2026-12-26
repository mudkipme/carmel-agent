import { defineConfig } from "@lingui/cli";

export default defineConfig({
  locales: ["en", "ja", "zh-Hans", "zh-Hant"],
  sourceLocale: "en",
  fallbackLocales: { default: "en" },
  catalogs: [
    { path: "<rootDir>/src/view/locales/{locale}/messages", include: ["<rootDir>/src/view"] },
  ],
});
