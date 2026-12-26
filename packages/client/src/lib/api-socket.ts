import { clientHost } from "./client-host.ts";

export function openApiSocket(path: string) {
  if (clientHost.transport) return clientHost.transport.connect(path);
  const url = new URL(path, window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return new WebSocket(url);
}
