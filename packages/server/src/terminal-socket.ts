import type { Server } from "node:http";
import type { WebSocket } from "ws";
import { agents } from "./db/schema.ts";
import { errorMessage } from "./errors.ts";
import { resolveAgentWorkspace } from "./runtime/sandbox/container-manager.ts";
import { attachTerminal } from "./runtime/sandbox/terminal-sessions.ts";
import { byId } from "./services/db-helpers.ts";
import { readOwnedEnvironment, type EnvironmentRecord } from "./services/environments.ts";
import { attachAuthenticatedSocket } from "./ws-auth.ts";

export const terminalSocketPath = "/api/terminal";

const positiveInt = (value: string | null, fallback: number) => {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export function attachTerminalSocket(server: Server) {
  return attachAuthenticatedSocket(server, {
    path: terminalSocketPath,
    authorize({ url, session }) {
      const agent = byId(agents, url.searchParams.get("agent") ?? "");
      const environment =
        agent?.ownerUserId === session.user.id
          ? readOwnedEnvironment(session.user.id, agent.environmentId)
          : undefined;
      if (!agent || !environment) return { ok: false, status: 404 };
      return agent.permissions.bash
        ? { ok: true, value: { agent, environment } }
        : { ok: false, status: 403 };
    },
    onConnection({ ws, url, session, value: { agent, environment } }) {
      const { containerPath } = resolveAgentWorkspace(agent, environment);
      void openTerminal(ws, environment, session.user.id, containerPath, {
        rows: positiveInt(url.searchParams.get("rows"), 24),
        cols: positiveInt(url.searchParams.get("cols"), 80),
      });
    },
  });
}

async function openTerminal(
  ws: WebSocket,
  environment: EnvironmentRecord,
  userId: string,
  workingDir: string,
  size: { rows: number; cols: number },
) {
  const send = (message: unknown) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  };
  let handle: Awaited<ReturnType<typeof attachTerminal>>;
  try {
    handle = await attachTerminal(
      environment,
      userId,
      workingDir,
      {
        onData: (data) => send({ type: "output", data }),
        onClose: (reason) => {
          send({ type: "exit", reason });
          ws.close();
        },
      },
      size,
    );
  } catch (error) {
    send({ type: "error", message: errorMessage(error) });
    return ws.close();
  }
  if (ws.readyState !== ws.OPEN) return handle.detach();
  send({ type: "ready" });
  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString()) as {
        type?: unknown;
        data?: unknown;
        rows?: unknown;
        cols?: unknown;
      };
      if (msg.type === "input" && typeof msg.data === "string") handle.write(msg.data);
      else if (msg.type === "resize" && Number.isFinite(msg.rows) && Number.isFinite(msg.cols))
        handle.resize(Number(msg.rows), Number(msg.cols));
    } catch {}
  });
  ws.on("close", () => handle.detach());
  ws.on("error", () => handle.detach());
}
