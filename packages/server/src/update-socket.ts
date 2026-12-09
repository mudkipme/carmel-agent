import type { UpdateServerMessage } from "@carmel-agent/shared";
import type { Server } from "node:http";
import type { WebSocket } from "ws";
import { agentRunSubscription } from "./runtime/run-stream.ts";
import {
  authRevision,
  stateEpoch,
  subscribeAuthChanges,
  subscribeStateChanges,
  topicsFor,
} from "./state-changes.ts";
import {
  attachAuthenticatedSocket,
  sendBoundedJson,
  startWsHeartbeat,
  type WsAuthSession,
} from "./ws-auth.ts";

export function attachUpdateSocket(server: Server) {
  return attachAuthenticatedSocket(server, {
    path: "/api/updates",
    maxPayload: 16 * 1024,
    perMessageDeflate: false,
    closeOnServerClose: true,
    onConnection: ({ ws, session, refresh }) => openUpdates(ws, session, refresh),
  });
}

function openUpdates(
  ws: WebSocket,
  initial: WsAuthSession,
  refresh: () => WsAuthSession | undefined,
) {
  let user = initial.user;
  let checkedRevision = authRevision();
  let expiresAt = initial.expiresAt;
  const authenticated = () => {
    const current = authRevision();
    if (checkedRevision === current && Date.now() < expiresAt) return true;
    const refreshed = refresh();
    if (!refreshed) return false;
    user = refreshed.user;
    checkedRevision = current;
    expiresAt = refreshed.expiresAt;
    return true;
  };
  const closeUnauth = () => ws.close(1008, "Authentication required");
  const runs = new Map<string, () => void>();
  const dropRun = (id: string) => {
    runs.get(id)?.();
    runs.delete(id);
  };
  const send = (message: UpdateServerMessage) => {
    if (ws.readyState !== ws.OPEN) return false;
    if (!authenticated()) return (closeUnauth(), false);
    return sendBoundedJson(ws, message);
  };
  let revision = 0;
  const unsubscribe = subscribeStateChanges((changes) => {
    const topics = topicsFor(changes, user);
    if (topics.length) send({ type: "state_changed", revision: ++revision, topics });
  });
  const unsubscribeAuth = subscribeAuthChanges(() => {
    if (ws.readyState === ws.OPEN && !authenticated()) closeUnauth();
  });
  const stopHeartbeat = startWsHeartbeat(
    ws,
    () => (authenticated() ? true : (closeUnauth(), false)),
    () => ws.terminate(),
  );
  ws.on("close", () => {
    stopHeartbeat();
    unsubscribe();
    unsubscribeAuth();
    for (const stop of runs.values()) stop();
    runs.clear();
  });
  ws.on("error", () => ws.terminate());
  ws.on("message", (raw) => {
    if (!authenticated()) return closeUnauth();
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return ws.close(1008, "Invalid update message");
    }
    if (!msg || typeof msg.id !== "string" || msg.id.length > 128)
      return ws.close(1008, "Invalid subscription");
    const { id } = msg;
    if (msg.type === "unwatch_run") return dropRun(id);
    if (
      msg.type !== "watch_run" ||
      typeof msg.runId !== "string" ||
      !Number.isSafeInteger(msg.after) ||
      msg.after < 0
    )
      return ws.close(1008, "Invalid subscription");
    dropRun(id);
    const sub = agentRunSubscription(user.id, msg.runId, msg.after);
    if (!send({ type: "run_open", id, status: sub.status }) || sub.status !== 200) return;
    const stop = sub.subscribe({
      enqueue: (envelope) => send({ type: "run_event", id, envelope }),
      close: () => {
        runs.delete(id);
        send({ type: "run_close", id });
      },
    });
    if (ws.readyState === ws.OPEN) runs.set(id, stop);
    else stop();
  });
  send({ type: "ready", epoch: stateEpoch, revision });
}
