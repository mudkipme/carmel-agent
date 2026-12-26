import { resolve } from "node:path";
import { lingui } from "@lingui/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { electrobunViteAliases } from "./.hutch/devkit/api/config/electrobun-vite.ts";

const root = import.meta.dirname;

export default defineConfig({
  root: resolve(root, "src/view"),
  base: "./",
  plugins: [lingui({ macroTransform: true }), react(), tailwindcss()],
  resolve: {
    alias: [
      ...electrobunViteAliases(resolve(root, ".hutch/devkit")),
      { find: /^@\//, replacement: `${resolve(root, "../client/src")}/` },
    ],
    dedupe: ["react", "react-dom", "@lingui/core", "@lingui/react"],
  },
  build: { outDir: resolve(root, "dist"), emptyOutDir: true },
});
