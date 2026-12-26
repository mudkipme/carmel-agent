import type { MessageDescriptor } from "@lingui/core";
import type { LucideIcon } from "lucide-react";
import type { ComponentType } from "react";

export type ProviderSignIn = { code: string; codeVerifier: string } | { error?: string };

/** Reaches the server's API when the page has no HTTP connection to it. */
export type ApiTransport = {
  fetch: (
    path: string,
    init: RequestInit & { onUploadProgress?: (fraction: number) => void },
  ) => Promise<Response>;
  connect: (path: string) => WebSocket;
  download: (path: string) => void;
};

type ClientHost = {
  /** The server's own address, for programs that call its API. */
  serverOrigin: string;
  /** Where links to this client open in a browser, if they do. */
  webOrigin?: string;
  /** Signs in with the identity provider outside this page. */
  signInWithProvider?: () => Promise<ProviderSignIn>;
  transport?: ApiTransport;
  /** Where the page for generated views is, if not on the server. */
  viewFrameUrl?: string;
  /** Keeps routes in the URL's hash, for a page that is a single file. */
  hashRoutes?: boolean;
  /** Tells apart what is stored for servers that share this page's address. */
  storageScope?: string;
  /** The server has only one user, so nothing about accounts is shown. */
  singleUser?: boolean;
  /** The app's own section in the settings. */
  settingsSection?: {
    id: string;
    label: MessageDescriptor;
    icon: LucideIcon;
    component: ComponentType;
  };
  /** Set by the client. Returns false while the settings cannot be shown. */
  openSettings?: (section: string) => boolean;
};

const pageOrigin = typeof window === "undefined" ? "" : window.location.origin;

/** An app that bundles this client, such as the desktop app, changes these before loading it. */
export const clientHost: ClientHost = { serverOrigin: pageOrigin, webOrigin: pageOrigin };
