import type { ApiTransport } from "@/lib/client-host";
import type { ApiCommand, ApiEvent } from "../shared/api-protocol.ts";

const uploadChunkSize = 1024 * 1024;
const pagePrefix = "page:";
const emptyStatuses = [204, 205, 304];

type Receiver = { receive: (event: ApiEvent) => void; disconnect: () => void };

/** Sends the client's API requests and sockets through the app. */
export class BridgeTransport implements ApiTransport {
  readonly download: ApiTransport["download"];
  private readonly send: (command: ApiCommand) => void;
  private readonly receivers = new Map<string, Receiver>();
  private readonly page = crypto.randomUUID();
  private count = 0;

  constructor(options: {
    send: (command: ApiCommand) => void;
    download: ApiTransport["download"];
  }) {
    this.send = options.send;
    this.download = options.download;
    // Nothing waits for what an earlier page started.
    this.send({ type: "reset", prefix: pagePrefix });
  }

  receive(event: ApiEvent) {
    this.receivers.get(event.id)?.receive(event);
  }

  /** Ends everything that waits for a server that is gone. */
  disconnect() {
    for (const receiver of this.receivers.values()) receiver.disconnect();
  }

  fetch: ApiTransport["fetch"] = (path, { method = "GET", headers, body, signal, ...init }) =>
    new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const id = this.nextId();
      const upload =
        body instanceof Blob ? this.upload(id, body, init.onUploadProgress) : undefined;
      let content: ReadableStreamDefaultController<Uint8Array> | undefined;
      const finish = () => {
        this.receivers.delete(id);
        signal?.removeEventListener("abort", abort);
      };
      const fail = (error: unknown) => {
        finish();
        reject(error);
        content?.error(error);
      };
      const abort = () => {
        this.send({ type: "abort", id });
        fail(signal!.reason);
      };
      signal?.addEventListener("abort", abort);

      this.receivers.set(id, {
        disconnect: () => fail(new TypeError("The server stopped.")),
        receive: (event) => {
          if (event.type === "pull") upload?.();
          else if (event.type === "response") {
            const stream = new ReadableStream<Uint8Array>({
              start: (controller) => void (content = controller),
              cancel: () => {
                finish();
                this.send({ type: "abort", id });
              },
            });
            resolve(
              new Response(emptyStatuses.includes(event.status) ? null : stream, {
                status: event.status,
                headers: event.headers,
              }),
            );
          } else if (event.type === "chunk") content?.enqueue(fromBase64(event.data));
          else if (event.type === "end") {
            finish();
            content?.close();
          } else if (event.type === "error") fail(new TypeError(event.message));
        },
      });
      this.send({
        type: "request",
        id,
        method,
        path,
        headers: Object.fromEntries(new Headers(headers)),
        ...(upload ? { upload: true } : typeof body === "string" ? { body } : {}),
      });
    });

  connect: ApiTransport["connect"] = (path) => {
    const id = this.nextId();
    const socket = new BridgeSocket({
      send: (data) => this.send({ type: "send", id, data }),
      close: (code, reason) => this.send({ type: "close", id, code, reason }),
      onEnd: () => this.receivers.delete(id),
    });
    this.receivers.set(id, socket);
    this.send({ type: "open", id, path });
    return socket as unknown as WebSocket;
  };

  /** Returns what sends the next chunk. */
  private upload(id: string, file: Blob, onProgress?: (fraction: number) => void) {
    let offset = 0;
    let pending = Promise.resolve();
    const next = async () => {
      if (offset > file.size || !this.receivers.has(id)) return;
      onProgress?.(file.size ? offset / file.size : 1);
      const data = file.slice(offset, offset + uploadChunkSize);
      offset = data.size ? offset + data.size : Infinity;
      this.send(
        data.size ? { type: "chunk", id, data: await toBase64(data) } : { type: "end", id },
      );
    };
    return () => void (pending = pending.then(next));
  }

  private nextId() {
    return `${pagePrefix}${this.page}:${++this.count}`;
  }
}

/** The parts of `WebSocket` that the client uses. */
class BridgeSocket implements Receiver {
  readyState: number = WebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  readonly send: (data: string) => void;
  private readonly options: {
    send: (data: string) => void;
    close: (code?: number, reason?: string) => void;
    onEnd: () => void;
  };

  constructor(options: BridgeSocket["options"]) {
    this.options = options;
    this.send = options.send;
  }

  close(code?: number, reason?: string) {
    if (this.readyState >= WebSocket.CLOSING) return;
    this.readyState = WebSocket.CLOSING;
    this.options.close(code, reason);
  }

  receive(event: ApiEvent) {
    if (event.type === "opened") {
      this.readyState = WebSocket.OPEN;
      this.onopen?.();
    } else if (event.type === "message") this.onmessage?.({ data: event.data });
    else if (event.type === "closed") this.end(event.code, event.reason);
    else if (event.type === "error") this.disconnect();
  }

  disconnect() {
    this.end(1006, "");
  }

  private end(code: number, reason: string) {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.options.onEnd();
    this.onclose?.({ code, reason });
  }
}

const fromBase64 = (data: string) => Uint8Array.from(atob(data), (char) => char.charCodeAt(0));

const toBase64 = (data: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve((reader.result as string).split(",", 2)[1]!);
    reader.onerror = () => reject(reader.error!);
    reader.readAsDataURL(data);
  });
