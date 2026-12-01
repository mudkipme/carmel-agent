import { Trans } from "@lingui/react/macro";
import { PanelLeftCloseIcon, PanelLeftIcon, SettingsIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getDefaultSidebarWidth } from "./sidebar-utils";

/**
 * Chrome-only stand-in for the harness while the first API call is in flight:
 * the sidebar and header frames render, the panels stay empty until data lands.
 */
export function HarnessSkeleton() {
  return (
    <main
      role="status"
      aria-busy="true"
      className="relative flex h-[var(--app-height)] min-h-0 overflow-hidden bg-background text-foreground"
    >
      <span className="sr-only">
        <Trans>Loading Carmel Agent</Trans>
      </span>
      <aside
        className="hidden min-h-0 shrink-0 flex-col border-r bg-sidebar pt-[var(--safe-top)] pb-[var(--safe-bottom)] lg:flex"
        style={{ width: getDefaultSidebarWidth() }}
      >
        <div className="flex h-[var(--header-height)] shrink-0 items-center gap-2 px-3">
          <img
            src="/apple-touch-icon.png"
            alt="Carmel Agent"
            className="size-6 rounded"
            draggable={false}
          />
          <Button size="icon-sm" variant="ghost" className="ml-auto" disabled>
            <PanelLeftCloseIcon />
          </Button>
        </div>
      </aside>

      <section className="flex min-w-0 flex-1 flex-col pr-[var(--safe-right)]">
        <header className="flex h-[calc(var(--header-height)+var(--safe-top))] shrink-0 items-center justify-between gap-3 border-b bg-background px-3 pt-[var(--safe-top)]">
          <Button size="icon-sm" variant="ghost" className="lg:hidden" disabled>
            <PanelLeftIcon />
          </Button>
          <Button size="icon-sm" variant="ghost" className="ml-auto" disabled>
            <SettingsIcon />
          </Button>
        </header>
        <div className="min-h-0 flex-1" />
      </section>
    </main>
  );
}
