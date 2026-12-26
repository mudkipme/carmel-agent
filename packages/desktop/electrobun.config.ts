import type { ElectrobunConfig } from "electrobun";
import packageJson from "./package.json" with { type: "json" };

export default {
  app: {
    name: "Carmel Agent",
    identifier: "io.github.mudkipme.carmel-agent",
    version: process.env.CARMEL_DESKTOP_VERSION || packageJson.version,
  },
  build: {
    mainProcess: "bun",
    bun: { entrypoint: "src/main/index.ts" },
    copy: {
      dist: "views/main",
      "dist-server": "server",
    },
    watchIgnore: ["dist/**", "dist-server/**"],
    mac: {
      bundleMode: "expanded",
      bundleCEF: false,
      icons: "icons/icon.iconset",
      codesign: Boolean(process.env.ELECTROBUN_DEVELOPER_ID),
      notarize: Boolean(process.env.ELECTROBUN_APPLEAPIKEYPATH),
    },
    linux: { bundleCEF: false, icon: "icons/icon.png" },
    win: { bundleCEF: false, icon: "icons/icon.ico" },
  },
  scripts: { postBuild: "scripts/post-build.ts" },
  // The page uses the app's own bridge, so nothing has to listen on another port.
  runtime: { rpcTransport: "native" },
  release: { generatePatch: false },
} satisfies ElectrobunConfig;
