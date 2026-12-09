import type { BrowserServerMessage } from "@carmel-agent/shared";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { WebSocket } from "ws";
import { parseBrowserInput } from "./browser-protocol.ts";
import { errorMessage } from "./errors.ts";
import { browserControl } from "./runtime/browser-control.ts";
import { connectBrowser, type BrowserConnection } from "./runtime/sandbox/browser-sessions.ts";
import { readVisibleAgent } from "./services/agent-access.ts";
import { readAgentEnvironment } from "./services/environments.ts";
import { attachAuthenticatedSocket, sendBoundedJson, startWsHeartbeat } from "./ws-auth.ts";

export function attachBrowserSocket(server: Server, connect = connectBrowser) {
  return attachAuthenticatedSocket(server, {
    path: "/api/browser",
    maxPayload: 128 * 1024,
    perMessageDeflate: false,
    authorize({ url, session }) {
      const agent = readVisibleAgent(session.user.id, url.searchParams.get("agent") ?? "");
      if (!agent) return { ok: false, status: 404 };
      return agent.permissions.bash ? { ok: true, value: agent } : { ok: false, status: 403 };
    },
    onConnection({ ws, session, refresh, value: agent }) {
      void openBrowser(
        ws,
        agent,
        session.user.id,
        session.user.username ?? session.user.name,
        () => Boolean(refresh()),
        connect,
      ).catch(() => ws.close(1011, "Browser unavailable"));
    },
  });
}

async function openBrowser(
  ws: WebSocket,
  agent: NonNullable<ReturnType<typeof readVisibleAgent>>,
  userId: string,
  name: string,
  authenticated: () => boolean,
  connect: typeof connectBrowser,
) {
  const id = randomUUID();
  const environment = readAgentEnvironment(agent);
  const control = browserControl(environment.id);
  const permitted = () => {
    const current = readVisibleAgent(userId, agent.id);
    return (
      authenticated() &&
      Boolean(current?.permissions.bash) &&
      current?.environmentId === environment.id
    );
  };
  const controller = new AbortController();
  let bridge: BrowserConnection | undefined;
  let connected = false;
  let commandId = 0;
  let closed = false;
  let pointer = { x: 0, y: 0 };
  const pendingCommands = new Set<number>();
  const pendingClipboard = new Set<string>();
  const keys = new Map<string, { key?: string; code?: string; windowsVirtualKeyCode?: number }>();
  const buttons = new Set<"left" | "middle" | "right">();
  const send = (message: BrowserServerMessage) => void sendBoundedJson(ws, message);
  const sendControl = () =>
    send({ type: "control", state: control.state, hasControl: control.canInput(id) });
  const command = (args: string[]) => {
    const next = ++commandId;
    pendingCommands.add(next);
    bridge?.send({ type: "command", id: next, args });
  };
  const resetInput = () => {
    for (const key of keys.values())
      bridge?.send({ type: "input_keyboard", eventType: "keyUp", ...key });
    for (const button of buttons)
      bridge?.send({ type: "input_mouse", eventType: "mouseReleased", ...pointer, button });
    keys.clear();
    buttons.clear();
  };
  const unsubscribe = control.subscribe(sendControl);
  const close = () => {
    if (closed) return;
    closed = true;
    resetInput();
    control.detach(id);
    unsubscribe();
    stopHeartbeat();
    controller.abort();
    bridge?.close();
    if (ws.readyState === ws.OPEN) ws.close();
  };
  const stopHeartbeat = startWsHeartbeat(ws, () => (permitted() ? true : (close(), false)), close);
  ws.on("close", close);
  ws.on("error", close);
  ws.on("message", (raw) => {
    const message = parseBrowserInput(raw.toString());
    if (!message || closed) return;
    if (!permitted()) return close();
    try {
      if (message.type === "ack") return void bridge?.send(message);
      if (!connected) throw new Error("Wait for the browser to connect.");
      if (message.type === "take_control") return void control.take(id, name);
      if (!control.canInput(id))
        throw new Error("Take control before interacting with the browser.");
      if (message.type === "release_input") return void resetInput();
      if (message.type === "resume") {
        if (pendingCommands.size || pendingClipboard.size)
          throw new Error("Wait for the browser action to finish before resuming.");
        resetInput();
        return void control.resume(id);
      }
      if (message.type === "clipboard") {
        if (pendingClipboard.size) throw new Error("Wait for the clipboard action to finish.");
        resetInput();
        pendingClipboard.add(message.requestId);
        return void bridge?.send(message);
      }
      if (message.type === "navigate") command(["open", message.url]);
      else if (message.type === "tab") command(["tab", message.id]);
      else if (["back", "forward", "reload"].includes(message.type)) command([message.type]);
      else {
        if (message.type === "input_keyboard") {
          const k = message.code ?? message.key ?? "";
          if (message.eventType === "keyDown")
            keys.set(k, {
              key: message.key,
              code: message.code,
              windowsVirtualKeyCode: message.windowsVirtualKeyCode,
            });
          else if (message.eventType === "keyUp") keys.delete(k);
        }
        if (message.type === "input_mouse") {
          pointer = { x: message.x, y: message.y };
          if (message.eventType === "mousePressed") buttons.add(message.button ?? "left");
          else if (message.eventType === "mouseReleased") buttons.delete(message.button ?? "left");
        }
        bridge?.send(message);
      }
    } catch (error) {
      send(
        message.type === "clipboard"
          ? { type: "clipboard_result", requestId: message.requestId, error: errorMessage(error) }
          : { type: "error", message: errorMessage(error) },
      );
    }
  });
  sendControl();
  try {
    bridge = await connect(
      environment,
      (message) => {
        if (message.type === "clipboard_result") {
          if (!pendingClipboard.delete(message.requestId) || closed || !control.canInput(id))
            return;
          return permitted() ? send(message) : close();
        }
        if (message.type === "command_done") return void pendingCommands.delete(message.id);
        if (message.type === "ready") connected = true;
        if (message.type === "status" && !message.connected) connected = false;
        send(message);
      },
      close,
      controller.signal,
    );
    if (closed) bridge.close();
  } catch (error) {
    send({ type: "error", message: errorMessage(error) });
    close();
  }
}
