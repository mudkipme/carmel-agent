import { useLingui } from "@lingui/react/macro";
import type { AppError, RuntimeId } from "../shared/types.ts";

export const runtimeNames: Record<RuntimeId, string> = {
  podman: "Podman",
  docker: "Docker",
  "apple-container": "Apple Container",
  wslc: "WSL Containers",
};

export function useMessages() {
  const { t } = useLingui();
  return {
    error: ({ code }: AppError) => {
      switch (code) {
        case "command-failed":
          return t`Something went wrong.`;
        case "docker-permission":
          return t`Your user cannot access the Docker socket.`;
        case "docker-user-namespaces":
          return t`Rootless Docker and Docker with userns-remap are not supported.`;
        case "duplicate-server":
          return t`This server has already been added.`;
        case "install-verification":
          return t`The downloaded installer could not be verified.`;
        case "invalid-url":
          return t`Enter a valid server address.`;
        case "invalid-variables":
          return t`Write each variable as NAME=value.`;
        case "no-package-manager":
          return t`Install Podman with your system's package manager, then try again.`;
        case "port-unavailable":
          return t`No free port was found.`;
        case "requires-apple-silicon":
          return t`Requires a Mac with Apple silicon.`;
        case "requires-macos-26":
          return t`Requires macOS 26 or later.`;
        case "requires-non-root":
          return t`Start Carmel Agent as a normal user instead of root.`;
        case "restart-required":
          return t`Restart Windows to finish installing WSL, then try again.`;
        case "runtime-missing":
          return t`The container runtime is not installed.`;
        case "runtime-not-running":
          return t`The container runtime is not running. Start it, then try again.`;
        case "server-stopped":
          return t`The server stopped unexpectedly.`;
        case "server-timeout":
          return t`The server did not become ready in time.`;
        case "unrecognized-server":
          return t`This address does not look like Carmel Agent.`;
        case "unreachable":
          return t`The server could not be reached.`;
      }
    },
  };
}
