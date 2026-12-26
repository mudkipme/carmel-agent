import { useLingui } from "@lingui/react";
import { useContext, useEffect, useRef, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { confirmAction } from "@/lib/action-dialogs";
import { clientHost } from "@/lib/client-host";
import { useResolvedTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { GenerativeUiContext } from "./generative-ui-context";

const MAX_HEIGHT = 2400;
const MAX_SUGGESTION_LENGTH = 4000;
const THEME_VARIABLES = [
  "--background",
  "--foreground",
  "--muted",
  "--muted-foreground",
  "--secondary",
  "--border",
  "--primary",
  "--primary-foreground",
  "--destructive",
  "--ring",
  "--radius",
  "--font-interface",
  "--font-monospace",
  ...["red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink"].map(
    (color) => `--color-${color}`,
  ),
  ...Array.from({ length: 8 }, (_, index) => `--chart-${index + 1}`),
];

/** The frame has no network, so the chat hands it the chart library when a view draws one. */
async function loadScripts(html: string) {
  if (!/\bnew\s+Chart\b/.test(html)) return [];
  const scripts = await Promise.all([
    // Relative because the package does not export its single-file build.
    import("../../../node_modules/chart.js/dist/chart.umd.min.js?raw"),
    import("./chart-setup.js?raw"),
  ]);
  return scripts.map((script) => script.default);
}

function readTheme() {
  const styles = getComputedStyle(document.documentElement);
  return {
    dark: document.documentElement.classList.contains("dark"),
    variables: Object.fromEntries(
      THEME_VARIABLES.map((name) => [name, styles.getPropertyValue(name).trim()]),
    ),
  };
}

// Clicks inside the frame count as activation of this page too, so a view cannot act unprompted.
const userIsInteracting = () => navigator.userActivation?.isActive ?? true;

/** Runs agent-written HTML in an opaque-origin frame whose own policy blocks all network access. */
export function GenerativeUiFrame({ html }: { html: string }) {
  const { i18n } = useLingui();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(0);
  const theme = useResolvedTheme();
  const onSuggestMessage = useContext(GenerativeUiContext)?.onSuggestMessage;
  const suggestRef = useRef(onSuggestMessage);
  suggestRef.current = onSuggestMessage;
  const readOnly = !onSuggestMessage;

  useEffect(() => {
    const post = (type: string, data: object) =>
      // The frame's origin is opaque, so no specific target origin can match it.
      frameRef.current?.contentWindow?.postMessage({ ...data, type: `carmel-ui:${type}` }, "*");
    const openLink = async (value: unknown) => {
      const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : undefined;
      if (url?.protocol !== "https:" && url?.protocol !== "http:") return;
      if (
        await confirmAction({
          title: i18n._("Open this link?"),
          description: url.href,
          actionLabel: i18n._("Open"),
        })
      )
        window.open(url.href, "_blank", "noopener,noreferrer");
    };
    const onMessage = (event: MessageEvent) => {
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const data = event.data as {
        type?: unknown;
        height?: unknown;
        text?: unknown;
        url?: unknown;
      } | null;
      switch (data?.type) {
        case "carmel-ui:ready":
          // Without the library the rest of the view still works.
          return void loadScripts(html)
            .catch(() => [])
            .then((scripts) => post("render", { html, readOnly, scripts, theme: readTheme() }));
        case "carmel-ui:resize":
          if (typeof data.height === "number" && data.height > 0)
            setHeight(Math.min(data.height, MAX_HEIGHT));
          return;
        case "carmel-ui:suggest":
          if (typeof data.text === "string" && data.text.trim() && userIsInteracting())
            suggestRef.current?.(data.text.trim().slice(0, MAX_SUGGESTION_LENGTH));
          return;
        case "carmel-ui:link":
          if (userIsInteracting()) void openLink(data.url);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [html, readOnly, i18n]);

  useEffect(() => {
    frameRef.current?.contentWindow?.postMessage(
      { type: "carmel-ui:theme", theme: readTheme() },
      "*",
    );
  }, [theme]);

  return (
    <div className="relative min-w-0">
      {!height && <GenerativeUiPlaceholder />}
      <iframe
        ref={frameRef}
        // A new document is the only way to drop the previous view's scripts.
        key={`${readOnly}:${html}`}
        src={clientHost.viewFrameUrl ?? "/api/public/ui-frame"}
        sandbox="allow-scripts allow-forms"
        referrerPolicy="no-referrer"
        loading="lazy"
        title={i18n._("Interactive view")}
        className={cn("block w-full border-0", !height && "absolute inset-0 opacity-0")}
        style={{ height: height || undefined, colorScheme: theme }}
      />
    </div>
  );
}

export function GenerativeUiPlaceholder() {
  const { i18n } = useLingui();
  return (
    <Skeleton
      role="status"
      aria-label={i18n._("Preparing interactive view")}
      className="h-32 w-full"
    />
  );
}
