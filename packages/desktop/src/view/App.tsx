import { useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import type { AppState } from "../shared/types.ts";
import { AddEnvironment } from "./AddEnvironment.tsx";
import { useDesktop } from "./desktop.ts";
import { EnvironmentRail } from "./EnvironmentRail.tsx";
import { EnvironmentSettings } from "./EnvironmentSettings.tsx";
import { EnvironmentStatusPage } from "./EnvironmentStatusPage.tsx";
import { HostedPage, type HostedPageHandle } from "./HostedPage.tsx";

export type Page = "environment" | "settings" | "add";

export function App() {
  const desktop = useDesktop();
  const { t } = useLingui();
  const [state, setState] = useState<AppState>();
  const [page, setPage] = useState<Page>("environment");
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const activePage = useRef<HostedPageHandle>(null);

  useEffect(() => {
    desktop.onStateChanged(setState);
    desktop.onReload(() => activePage.current?.reload());
    void desktop.getState(undefined).then(setState);
    void desktop.setMenuLabels({
      edit: t`Edit`,
      view: t`View`,
      reload: t`Reload`,
      window: t`Window`,
    });
  }, [desktop, t]);

  const active = state?.environments.find(({ id }) => id === state.activeId);
  const activeId = active?.id;
  // Pages load when first opened and then stay loaded, so switching is instant.
  useEffect(() => {
    if (activeId) setOpened((current) => new Set(current).add(activeId));
  }, [activeId]);

  if (!state) return null;
  const shownPage = active ? page : "add";

  return (
    <div className="flex h-screen bg-background text-sm text-foreground">
      {active && (
        <EnvironmentRail
          environments={state.environments}
          active={active}
          page={shownPage}
          onOpen={(id) => {
            setPage("environment");
            if (id !== activeId) void desktop.activate({ id });
          }}
          onPage={setPage}
          onReload={() => activePage.current?.reload()}
        />
      )}
      <main className="relative min-w-0 flex-1">
        {state.environments
          .filter(({ id, status }) => status.state === "running" && opened.has(id))
          .map((environment) => {
            const visible = shownPage === "environment" && environment.id === activeId;
            return (
              <HostedPage
                key={`${environment.id} ${environment.origin}`}
                ref={visible ? activePage : undefined}
                environment={environment}
                visible={visible}
              />
            );
          })}
        {shownPage === "environment" && active && active.status.state !== "running" && (
          <EnvironmentStatusPage environment={active} onSettings={() => setPage("settings")} />
        )}
        {shownPage === "settings" && active && (
          <EnvironmentSettings
            key={active.id}
            environment={active}
            onDone={() => setPage("environment")}
          />
        )}
        {shownPage === "add" && <AddEnvironment onAdded={() => setPage("environment")} />}
      </main>
    </div>
  );
}
