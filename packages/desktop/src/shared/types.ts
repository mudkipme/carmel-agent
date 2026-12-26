export const runtimeIds = ["podman", "docker", "apple-container", "wslc"] as const;
export type RuntimeId = (typeof runtimeIds)[number];

export type RemoteEnvironment = { id: string; kind: "remote"; name: string; url: string };
export type LocalEnvironment = {
  id: string;
  kind: "local";
  name: string;
  /** Runs commands, the browser, and Knowledge. The server itself works without one. */
  runtime?: RuntimeId;
  port: number;
  /** Extra `NAME=value` lines for the server, as the user typed them. */
  variables: string;
};
export type Environment = RemoteEnvironment | LocalEnvironment;

export type ErrorCode =
  | "command-failed"
  | "docker-permission"
  | "docker-user-namespaces"
  | "duplicate-server"
  | "install-verification"
  | "invalid-url"
  | "invalid-variables"
  | "no-package-manager"
  | "port-unavailable"
  | "requires-apple-silicon"
  | "requires-macos-26"
  | "requires-non-root"
  | "restart-required"
  | "runtime-missing"
  | "runtime-not-running"
  | "server-stopped"
  | "server-timeout"
  | "unrecognized-server"
  | "unreachable";

export type AppError = { code: ErrorCode; detail?: string };

export type EnvironmentStatus =
  | { state: "stopped" }
  | { state: "starting" }
  | { state: "running" }
  | { state: "stopping" }
  | { state: "failed"; error: AppError };

/** Whether a local server's container runtime can be used. */
export type RunnerStatus =
  | { state: "preparing"; step: "runtime" | "image"; detail?: string }
  | { state: "ready" }
  | { state: "failed"; error: AppError };

export type RuntimeStatus = {
  id: RuntimeId;
  isDefault: boolean;
  /** `stopped` runtimes are started, and `missing` ones installed, during setup. */
  state: "ready" | "stopped" | "missing" | "unsupported";
  version?: string;
  reason?: ErrorCode;
  /** What setup runs, with administrator rights, to install a missing runtime. */
  installs?: string;
};

export type EnvironmentView = Environment & {
  origin: string;
  status: EnvironmentStatus;
  runner?: RunnerStatus;
};

export type AppState = { environments: EnvironmentView[]; activeId?: string };

export type Result<T = void> = { ok: true; value: T } | { ok: false; error: AppError };

export type MenuLabels = { edit: string; view: string; reload: string; window: string };

export type DesktopRequests = {
  getState: { params: undefined; response: AppState };
  detectRuntimes: { params: undefined; response: RuntimeStatus[] };
  addLocal: { params: { name: string; runtime?: RuntimeId }; response: Result<string> };
  addRemote: {
    params: { name: string; url: string; force?: boolean };
    response: Result<string>;
  };
  updateEnvironment: {
    params: {
      id: string;
      name: string;
      url?: string;
      variables?: string;
      runtime?: RuntimeId | null;
    };
    response: Result;
  };
  removeEnvironment: { params: { id: string }; response: Result };
  activate: { params: { id: string }; response: undefined };
  start: { params: { id: string }; response: undefined };
  stop: { params: { id: string }; response: undefined };
  prepareRunner: {
    params: { id: string; install?: boolean; update?: boolean };
    response: undefined;
  };
  setMenuLabels: { params: MenuLabels; response: undefined };
  openExternal: { params: { url: string }; response: undefined };
  openDataDir: { params: { id: string }; response: undefined };
};

export type DesktopRPC = {
  bun: { requests: DesktopRequests; messages: Record<never, never> };
  webview: {
    requests: Record<never, never>;
    messages: { stateChanged: AppState; reloadActive: undefined };
  };
};
