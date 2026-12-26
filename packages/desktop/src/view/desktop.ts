import { createContext, use } from "react";
import type { AppState, DesktopRequests } from "../shared/types.ts";

/** The main process, as the interface sees it. */
export type Desktop = {
  [Name in keyof DesktopRequests]: (
    params: DesktopRequests[Name]["params"],
  ) => Promise<DesktopRequests[Name]["response"]>;
} & {
  onStateChanged: (listener: (state: AppState) => void) => void;
  onReload: (listener: () => void) => void;
};

export const DesktopContext = createContext<Desktop | undefined>(undefined);

export function useDesktop() {
  const desktop = use(DesktopContext);
  if (!desktop) throw new Error("The desktop bridge is not available.");
  return desktop;
}
