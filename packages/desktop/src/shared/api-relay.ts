import type { ApiCommand, ApiEvent } from "./api-protocol.ts";

type RelaySocket = Pick<WebSocket, "send" | "close" | "addEventListener">;

type ApiRelayOptions = {
  request: (path: string, init: RequestInit) => Promise<Response>;
  connect: (path: string) => RelaySocket;
  /** May return a promise to slow a response down. */
  send: (event: ApiEvent) => void | Promise<void>;
};

type Exchange = {
  cancel: () => void;
  body?: ReadableStreamDefaultController<Uint8Array>;
  socket?: RelaySocket;
};

// These describe the encoding of a body that is passed on decoded.
const transferHeaders = ["content-encoding", "content-length", "transfer-encoding", "set-cookie"];

/** Carries out the page's commands where the server can be reached. */
export class ApiRelay {
  private readonly options: ApiRelayOptions;
  private readonly exchanges = new Map<string, Exchange>();

  constructor(options: ApiRelayOptions) {
    this.options = options;
  }

  handle(command: ApiCommand) {
    if (command.type === "reset") return this.reset(command.prefix);
    if (command.type === "request") return void this.request(command);
    if (command.type === "open") return this.open(command);
    const exchange = this.exchanges.get(command.id);
    if (!exchange) return;
    if (command.type === "chunk") exchange.body?.enqueue(Buffer.from(command.data, "base64"));
    else if (command.type === "end") exchange.body?.close();
    else if (command.type === "abort") exchange.cancel();
    else if (command.type === "send") exchange.socket?.send(command.data);
    else exchange.socket?.close(command.code, command.reason);
  }

  reset(prefix = "") {
    for (const [id, { cancel }] of this.exchanges)
      if (id.startsWith(prefix)) {
        this.exchanges.delete(id);
        cancel();
      }
  }

  private async request({
    id,
    method,
    path,
    headers,
    body,
    upload,
  }: Extract<ApiCommand, { type: "request" }>) {
    const { send } = this.options;
    const controller = new AbortController();
    const exchange: Exchange = { cancel: () => controller.abort() };
    this.exchanges.set(id, exchange);
    try {
      const stream =
        upload &&
        new ReadableStream<Uint8Array>({
          start: (streamController) => void (exchange.body = streamController),
          pull: () => void send({ type: "pull", id }),
          cancel: () => void (exchange.body = undefined),
        });
      const response = await this.options.request(path, {
        method,
        headers,
        body: stream || body,
        signal: controller.signal,
        redirect: "manual",
        ...(stream && { duplex: "half" }),
      } as RequestInit);
      const responseHeaders = new Headers(response.headers);
      for (const name of transferHeaders) responseHeaders.delete(name);
      await send({
        type: "response",
        id,
        status: response.status,
        headers: Object.fromEntries(responseHeaders),
      });
      const reader = response.body?.getReader();
      // A response from the same process does not follow the request's signal.
      const cancel = () => void reader?.cancel().catch(() => {});
      controller.signal.addEventListener("abort", cancel);
      if (controller.signal.aborted) cancel();
      for (;;) {
        const { value, done = true } = (await reader?.read()) ?? {};
        controller.signal.throwIfAborted();
        if (done) break;
        await send({ type: "chunk", id, data: Buffer.from(value!).toString("base64") });
      }
      await send({ type: "end", id });
    } catch (error) {
      if (!controller.signal.aborted)
        await send({ type: "error", id, message: (error as Error).message });
    } finally {
      this.exchanges.delete(id);
    }
  }

  private open({ id, path }: Extract<ApiCommand, { type: "open" }>) {
    const { send } = this.options;
    const socket = this.options.connect(path);
    this.exchanges.set(id, { cancel: () => socket.close(), socket });
    socket.addEventListener("open", () => void send({ type: "opened", id }));
    socket.addEventListener(
      "message",
      ({ data }) => void send({ type: "message", id, data: String(data) }),
    );
    socket.addEventListener("error", () => {});
    socket.addEventListener("close", ({ code, reason }) => {
      if (this.exchanges.delete(id)) void send({ type: "closed", id, code, reason });
    });
  }
}
