import { msg } from "@lingui/core/macro";
import { I18nProvider } from "@lingui/react";
import { ServerIcon } from "lucide-react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { clientHost } from "@/lib/client-host";
import { applyThemePreference } from "@/lib/theme";
import { BridgeTransport } from "./api-transport.ts";
import { DesktopContext } from "./desktop.ts";
import { showFinishedDownloads, startDownload } from "./downloads.ts";
import { connectDesktop } from "./electrobun.ts";
import { ServerSettingsSection } from "./EnvironmentSettings.tsx";
import { i18n } from "./i18n.ts";

applyThemePreference();

const desktop = connectDesktop();
const state = await desktop.getState(undefined);
const active = state.environments.find(({ id }) => id === state.activeId);
clientHost.hashRoutes = true;
if (active) {
  const { id: environmentId } = active;
  const transport = new BridgeTransport({
    send: (command) => desktop.sendApi({ environmentId, command }),
    download: (path) => startDownload(desktop, environmentId, path),
  });
  desktop.onApiEvent((event) => transport.receive(event));
  desktop.onStateChanged(({ environments }) => {
    if (environments.find(({ id }) => id === environmentId)?.status.state !== "running")
      transport.disconnect();
  });
  const url = active.kind === "remote" ? active.url : undefined;
  Object.assign(clientHost, {
    transport,
    viewFrameUrl: "/ui-frame.html",
    hashRoutes: true,
    storageScope: environmentId,
    serverOrigin: url ?? "",
    webOrigin: url,
    ...(active.kind === "local" && {
      singleUser: true,
      settingsSection: {
        id: "server",
        label: msg`Server`,
        icon: ServerIcon,
        component: ServerSettingsSection,
      },
    }),
    signInWithProvider: () => desktop.signInWithProvider({ id: environmentId }),
  } satisfies typeof clientHost);
}
showFinishedDownloads(desktop);

// WebKitGTK does not report `window.open` to the app.
window.open = (url) => {
  if (url && navigator.userActivation?.isActive !== false)
    void desktop.openExternal({ url: new URL(url, window.location.href).href });
  return null;
};

// The client reads `clientHost` while it loads.
const { App } = await import("./App.tsx");
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <I18nProvider i18n={i18n}>
      <DesktopContext value={desktop}>
        <App initialState={state} />
      </DesktopContext>
    </I18nProvider>
  </StrictMode>,
);
