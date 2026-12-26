import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lingui } from "@lingui/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { electrobunViteAliases } from "./.hutch/devkit/api/config/electrobun-vite.ts";

const root = import.meta.dirname;

/** The page for generated views, with the policy that a server sends as a header. */
const viewFrame: Plugin = {
  name: "view-frame",
  generateBundle() {
    const page = readFileSync(resolve(root, "../server/src/generative-ui/frame.html"), "utf8");
    const policy =
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'";
    this.emitFile({
      type: "asset",
      fileName: "ui-frame.html",
      source: page.replace(
        "<head>",
        `<head><meta http-equiv="Content-Security-Policy" content="${policy}" />`,
      ),
    });
  },
};

export default defineConfig({
  root: resolve(root, "src/view"),
  publicDir: resolve(root, "../client/public"),
  plugins: [
    lingui({ macroTransform: true, configPath: resolve(root, "lingui.vite.config.ts") }),
    react(),
    tailwindcss(),
    viewFrame,
  ],
  resolve: {
    alias: [
      ...electrobunViteAliases(resolve(root, ".hutch/devkit")),
      { find: /^@\//, replacement: `${resolve(root, "../client/src")}/` },
    ],
    dedupe: ["react", "react-dom", "@lingui/core", "@lingui/react", "sonner"],
  },
  build: { outDir: resolve(root, "dist"), emptyOutDir: true, modulePreload: { polyfill: false } },
});
