import { I18nProvider } from "@lingui/react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { applyThemePreference } from "@/lib/theme";
import { App } from "./App.tsx";
import { DesktopContext } from "./desktop.ts";
import { connectDesktop } from "./electrobun.ts";
import { i18n } from "./i18n.ts";

applyThemePreference();

createRoot(document.getElementById("root")!).render(
  <I18nProvider i18n={i18n}>
    <DesktopContext value={connectDesktop()}>
      <App />
    </DesktopContext>
  </I18nProvider>,
);
