import { useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import ClientApp from "@/App";
import { ActionDialogs } from "@/components/harness/ActionDialogs";
import { Toaster } from "@/components/ui/sonner";
import { clientHost } from "@/lib/client-host";
import type { AppState } from "../shared/types.ts";
import { AddEnvironment } from "./AddEnvironment.tsx";
import { EnvironmentContext, useDesktop } from "./desktop.ts";
import { EnvironmentRail } from "./EnvironmentRail.tsx";
import { EnvironmentSettingsPage } from "./EnvironmentSettings.tsx";
import { EnvironmentStatusPage } from "./EnvironmentStatusPage.tsx";
import { RunnerNotice } from "./RunnerNotice.tsx";

export type Page = "environment" | "settings" | "add";

export function App({ initialState }: { initialState: AppState }) {
  const desktop = useDesktop();
  const { t } = useLingui();
  const [state, setState] = useState(initialState);
  const [page, setPage] = useState<Page>("environment");

  useEffect(() => {
    void desktop.setMenuLabels({
      edit: t`Edit`,
      view: t`View`,
      reload: t`Reload`,
      window: t`Window`,
      quit: t`Quit`,
      confirmQuit: t`Quit Carmel Agent?`,
      cancel: t`Cancel`,
      close: t`Close`,
    });
  }, [desktop, t]);

  useEffect(() => {
    const unsubscribe = desktop.onStateChanged(setState);
    void desktop.getState(undefined).then(setState);
    return unsubscribe;
  }, [desktop]);

  // The client keeps the state of one server, so another one needs a new page.
  const server = serverKey(state);
  useEffect(() => {
    if (server === serverKey(initialState)) return;
    window.history.replaceState(null, "", window.location.pathname);
    window.location.reload();
  }, [initialState, server]);
  const active = findActive({ ...state, activeId: initialState.activeId });

  const shownPage = active ? page : "add";
  // The client's own settings include those of a local server while it runs.
  const openSettings = (section: string) => {
    const opened =
      active?.kind === "local" &&
      active.status.state === "running" &&
      clientHost.openSettings?.(section);
    setPage(opened ? "environment" : "settings");
  };

  return (
    <div className="flex h-screen bg-background text-sm text-foreground">
      {active && (
        <EnvironmentRail
          environments={state.environments}
          active={active}
          page={shownPage}
          onOpen={(id) => {
            setPage("environment");
            if (id !== active.id) void desktop.activate({ id });
          }}
          onAdd={() => setPage("add")}
          onSettings={() => openSettings("models")}
        />
      )}
      <main className="flex min-w-0 flex-1 flex-col">
        {active?.status.state === "running" && (
          <div className={shownPage === "environment" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
            {active.runner && (
              <RunnerNotice runner={active.runner} onSettings={() => openSettings("server")} />
            )}
            {/* Containment keeps the client's fixed elements off the rail. */}
            <div className="min-h-0 flex-1 overflow-y-auto contain-layout [--app-height:100%]">
              <EnvironmentContext value={active}>
                <ClientApp />
              </EnvironmentContext>
            </div>
            <ActionDialogs />
            <Toaster />
          </div>
        )}
        {shownPage === "environment" && active && active.status.state !== "running" && (
          <EnvironmentStatusPage environment={active} onSettings={() => setPage("settings")} />
        )}
        {shownPage === "settings" && active && (
          <EnvironmentSettingsPage environment={active} onDone={() => setPage("environment")} />
        )}
        {shownPage === "add" && <AddEnvironment onAdded={() => setPage("environment")} />}
      </main>
    </div>
  );
}

const findActive = ({ environments, activeId }: AppState) =>
  environments.find(({ id }) => id === activeId);

const serverKey = (state: AppState) => {
  const active = findActive(state);
  return active?.kind === "remote" ? `${active.id} ${active.url}` : active?.id;
};
