import { Electroview } from "electrobun/view";
import type { AppState, DesktopRPC } from "../shared/types.ts";
import type { Desktop } from "./desktop.ts";

export function connectDesktop(): Desktop {
  let stateChanged = (_state: AppState) => {};
  let reload = () => {};
  const rpc = Electroview.defineRPC<DesktopRPC>({
    // Removing an environment waits for its server to shut down.
    maxRequestTime: 180_000,
    handlers: {
      requests: {},
      messages: {
        stateChanged: (state) => stateChanged(state),
        reloadActive: () => reload(),
      },
    },
  });
  new Electroview({ rpc });
  return Object.assign(rpc.request, {
    onStateChanged: (listener: typeof stateChanged) => void (stateChanged = listener),
    onReload: (listener: typeof reload) => void (reload = listener),
  }) as unknown as Desktop;
}
