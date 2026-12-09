import type { IncomingMessage, Server } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { readAuthenticatedSession, readSessionCookie } from "./auth.ts";
import { incomingRequestHost, incomingRequestUrl, isAllowedBrowserOrigin } from "./security.ts";

export type WsAuthSession = NonNullable<ReturnType<typeof readAuthenticatedSession>>;

export function attachAuthenticatedSocket<T = undefined>(
  server: Server,
  options: {
    path: string;
    maxPayload?: number;
    perMessageDeflate?: boolean;
    authorize?: (ctx: {
      url: URL;
      session: WsAuthSession;
      request: IncomingMessage;
    }) => { ok: true; value: T } | { ok: false; status: number };
    onConnection: (ctx: {
      ws: WebSocket;
      url: URL;
      session: WsAuthSession;
      refresh: () => WsAuthSession | undefined;
      value: T;
    }) => void;
    closeOnServerClose?: boolean;
  },
) {
  const wss = new WebSocketServer({
    noServer: true,
    ...(options.maxPayload !== undefined ? { maxPayload: options.maxPayload } : {}),
    ...(options.perMessageDeflate !== undefined
      ? { perMessageDeflate: options.perMessageDeflate }
      : {}),
  });
  server.on("upgrade", (request, socket, head) => {
    const url = incomingRequestUrl(request);
    if (url?.pathname !== options.path) return;
    const reject = (status: number) =>
      socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n\r\n`);
    const origin = request.headers.origin;
    if (!origin || !isAllowedBrowserOrigin(origin, incomingRequestHost(request)))
      return reject(403);
    const token = readSessionCookie(request.headers.cookie);
    const session = readAuthenticatedSession(token);
    if (!session) return reject(401);
    const auth = options.authorize
      ? options.authorize({ url, session, request })
      : { ok: true as const, value: undefined as T };
    if (!auth.ok) return reject(auth.status);
    wss.handleUpgrade(request, socket, head, (ws) =>
      options.onConnection({
        ws,
        url,
        session,
        refresh: () => readAuthenticatedSession(token),
        value: auth.value,
      }),
    );
  });
  if (options.closeOnServerClose) {
    server.once("close", () => {
      for (const client of wss.clients) client.close(1001, "Server shutting down");
      wss.close();
    });
  }
  return wss;
}

export function startWsHeartbeat(ws: WebSocket, onTick: () => boolean, onDrop: () => void) {
  let alive = true;
  const timer = setInterval(() => {
    if (!onTick()) return;
    if (!alive) return onDrop();
    alive = false;
    ws.ping();
  }, 15_000);
  timer.unref();
  ws.on("pong", () => {
    alive = true;
  });
  return () => clearInterval(timer);
}

export function sendBoundedJson(ws: WebSocket, message: unknown) {
  if (ws.readyState !== ws.OPEN) return false;
  if (ws.bufferedAmount > 16 * 1024 * 1024) {
    ws.close(1013, "Connection is too slow");
    return false;
  }
  ws.send(JSON.stringify(message));
  return true;
}
