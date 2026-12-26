import { Electroview } from "electrobun/view";
import type { ApiEvent } from "../shared/api-protocol.ts";
import type { AppState, DesktopRPC } from "../shared/types.ts";
import type { Desktop, DownloadResult } from "./desktop.ts";

export function connectDesktop(): Desktop {
  const stateListeners = new Set<(state: AppState) => void>();
  let apiEvent = (_event: ApiEvent) => {};
  let downloaded = (_result: DownloadResult) => {};
  const rpc = Electroview.defineRPC<DesktopRPC>({
    // Removing an environment waits for its server to shut down.
    maxRequestTime: 180_000,
    handlers: {
      requests: {},
      messages: {
        stateChanged: (state) => {
          for (const listener of stateListeners) listener(state);
        },
        api: (event) => apiEvent(event),
        downloaded: (result) => downloaded(result),
        reloadActive: () => window.location.reload(),
      },
    },
  });
  new Electroview({ rpc });
  return Object.assign(rpc.request, {
    onStateChanged: (listener: (state: AppState) => void) => {
      stateListeners.add(listener);
      return () => void stateListeners.delete(listener);
    },
    onApiEvent: (listener: typeof apiEvent) => void (apiEvent = listener),
    onDownloaded: (listener: typeof downloaded) => void (downloaded = listener),
    sendApi: rpc.send.api,
    download: rpc.send.download,
  }) as unknown as Desktop;
}
