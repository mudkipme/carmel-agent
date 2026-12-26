import type { ApiCommand, ApiEvent } from "../shared/api-protocol.ts";
import { ApiRelay } from "../shared/api-relay.ts";
import type { CookieStore } from "./cookie-store.ts";

/** Uses a remote server's API with the cookies of its environment. */
export class RemoteConnection {
  private readonly relay: ApiRelay;

  constructor({
    id,
    origin,
    cookies,
    onApiEvent,
  }: {
    id: string;
    origin: string;
    cookies: CookieStore;
    onApiEvent: (event: ApiEvent) => void;
  }) {
    // The server accepts changes only from its own origin.
    const ownHeaders = () => ({ origin, cookie: cookies.header(id) });
    this.relay = new ApiRelay({
      request: async (path, init) => {
        const response = await fetch(origin + path, {
          ...init,
          headers: { ...(init.headers as Record<string, string>), ...ownHeaders() },
          timeout: false,
        } as RequestInit);
        cookies.receive(id, response.headers.getSetCookie());
        return response;
      },
      connect: (path) =>
        new WebSocket(origin.replace(/^http/, "ws") + path, {
          headers: ownHeaders(),
        } as unknown as string[]),
      send: onApiEvent,
    });
  }

  handle(command: ApiCommand) {
    this.relay.handle(command);
  }

  close() {
    this.relay.reset();
  }
}
