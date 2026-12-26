import type { WebviewTagElement } from "electrobun/view";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, type Ref } from "react";
import type { EnvironmentView } from "../shared/types.ts";
import { useDesktop } from "./desktop.ts";

export type HostedPageHandle = { reload: () => void };

// WebKitGTK does not report `window.open`, so pages ask for it through this message.
const pagePreload = `window.open = (url) => {
  if (url && navigator.userActivation?.isActive !== false)
    window.__electrobunSendToHost({ open: new URL(url, location.href).href });
  return null;
};`;

async function whenReady(view: WebviewTagElement) {
  while (view.webviewId === null) await new Promise((resolve) => setTimeout(resolve, 30));
}

/** A server's own web client, in a native view that stays above this page's content. */
export function HostedPage({
  environment,
  visible,
  ref,
}: {
  environment: EnvironmentView;
  visible: boolean;
  ref?: Ref<HostedPageHandle>;
}) {
  const desktop = useDesktop();
  const container = useRef<HTMLDivElement>(null);
  const viewRef = useRef<WebviewTagElement>(null);
  const { id, origin } = environment;

  useImperativeHandle(ref, () => ({ reload: () => viewRef.current?.reload() }), []);

  useLayoutEffect(() => {
    const view = document.createElement("electrobun-webview");
    view.className = "absolute inset-0 !size-full !bg-background";
    view.setAttribute("sandbox", "");
    view.setAttribute("partition", `persist:environment-${id}`);
    view.setAttribute("src", origin);
    view.setAttribute("preload", pagePreload);
    const open = (url: unknown) => {
      if (typeof url === "string") void desktop.openExternal({ url });
    };
    view.on("new-window-open", ({ detail }) => open(detail?.url));
    view.on("host-message", ({ detail }) => open(detail?.open));
    container.current!.append(view);
    viewRef.current = view;
    return () => {
      viewRef.current = null;
      const ready = view.webviewId !== null;
      // Electrobun 2.0.8 on Linux leaves a removed view's container behind, where it blocks clicks
      // unless it was hidden first. Passive effects clean up too late for that.
      if (ready) view.toggleHidden(true);
      view.remove();
      // A view that was still being created when it was removed closes only now.
      if (!ready)
        void whenReady(view).then(() => {
          view.toggleHidden(true);
          (view as WebviewTagElement & { disconnectedCallback(): void }).disconnectedCallback();
        });
    };
  }, [desktop, id, origin]);

  useEffect(() => {
    let current = true;
    const view = viewRef.current;
    if (view)
      void whenReady(view).then(() => {
        if (current) view.toggleHidden(!visible);
      });
    return () => {
      current = false;
    };
  }, [visible]);

  return <div ref={container} className={visible ? "" : "invisible"} />;
}
