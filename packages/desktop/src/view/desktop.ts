import { createContext, use } from "react";
import type { ApiEvent } from "../shared/api-protocol.ts";
import type { AppState, DesktopRequests, DesktopRPC, EnvironmentView } from "../shared/types.ts";

type Sent = DesktopRPC["bun"]["messages"];
export type DownloadResult = DesktopRPC["webview"]["messages"]["downloaded"];

/** The main process, as the interface sees it. */
export type Desktop = {
  [Name in keyof DesktopRequests]: (
    params: DesktopRequests[Name]["params"],
  ) => Promise<DesktopRequests[Name]["response"]>;
} & {
  /** Returns what removes the listener. */
  onStateChanged: (listener: (state: AppState) => void) => () => void;
  onApiEvent: (listener: (event: ApiEvent) => void) => void;
  onDownloaded: (listener: (result: DownloadResult) => void) => void;
  sendApi: (message: Sent["api"]) => void;
  download: (message: Sent["download"]) => void;
};

export const DesktopContext = createContext<Desktop | undefined>(undefined);

/** The environment whose page this is. */
export const EnvironmentContext = createContext<EnvironmentView | undefined>(undefined);

export function useDesktop() {
  const desktop = use(DesktopContext);
  if (!desktop) throw new Error("The desktop bridge is not available.");
  return desktop;
}
