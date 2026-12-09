import { parseBrowserOutput } from "../../browser-protocol.ts";
import { sandboxEnv } from "./bash-operations.ts";
import { browserBridgeScript } from "./browser-bridge.ts";
import {
  containerWorkspace,
  openSandboxJsonLines,
  type EnvironmentRecord,
} from "./container-manager.ts";
import type { JsonLineChannel } from "./runtime-client.ts";

export type BrowserConnection = { send: (message: unknown) => void; close: () => void };
const connections = new Map<string, Set<BrowserConnection>>();
const generations = new Map<string, number>();

export async function connectBrowser(
  environment: EnvironmentRecord,
  onMessage: (message: NonNullable<ReturnType<typeof parseBrowserOutput>>) => void,
  onClose: () => void,
  signal?: AbortSignal,
): Promise<BrowserConnection> {
  const generation = generations.get(environment.id) ?? 0;
  let closed = false;
  let channel: JsonLineChannel | undefined;
  const finish = () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", finish);
    connections.get(environment.id)?.delete(connection);
    if (!connections.get(environment.id)?.size) connections.delete(environment.id);
    void channel?.close();
    onClose();
  };
  const connection: BrowserConnection = {
    send: (message) => {
      if (!closed) channel?.trySend(message, 1024 * 1024);
    },
    close: finish,
  };
  signal?.addEventListener("abort", finish, { once: true });
  try {
    channel = await openSandboxJsonLines(
      environment,
      {
        cmd: ["node", "-e", browserBridgeScript],
        workingDir: containerWorkspace,
        env: sandboxEnv({ AGENT_BROWSER_SESSION: "carmel" }),
      },
      {
        signal,
        isCancelled: () => closed || (generations.get(environment.id) ?? 0) !== generation,
        onMessage(raw) {
          const msg = parseBrowserOutput(raw);
          if (msg) onMessage(msg);
        },
        onError: finish,
        onClose: finish,
      },
    );
    const viewers = connections.get(environment.id) ?? new Set();
    viewers.add(connection);
    connections.set(environment.id, viewers);
    return connection;
  } catch (error) {
    finish();
    throw error;
  }
}

export function closeEnvironmentBrowsers(environmentId: string) {
  generations.set(environmentId, (generations.get(environmentId) ?? 0) + 1);
  for (const conn of connections.get(environmentId) ?? []) conn.close();
}

export function shutdownBrowsers() {
  for (const id of connections.keys()) closeEnvironmentBrowsers(id);
}
