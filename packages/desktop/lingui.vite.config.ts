import { defineConfig } from "@lingui/cli";
import config from "./lingui.config.ts";

// The page also contains the client, whose messages are extracted in its own package.
export default defineConfig({
  ...config,
  catalogs: [
    ...config.catalogs!,
    {
      path: "<rootDir>/../client/src/locales/{locale}/messages",
      include: ["<rootDir>/../client/src"],
    },
  ],
});
