import type { Duplex } from "node:stream";
import {
  McpConnectionClosedError,
  parseJsonRpcMessage,
  type JsonRpcMessage,
  type McpTransport,
  type McpTransportCloseListener,
  type McpTransportErrorListener,
  type McpTransportMessageListener,
} from "@earendil-works/pi-mcp";
import type { SandboxJsonLineHandlers } from "./container-manager.ts";
import { bridgeMuxJsonLines, type JsonLineChannel } from "./runtime-client.ts";

type SocketOpener = () => Promise<Duplex>;
type ChannelOpener = (handlers: SandboxJsonLineHandlers) => Promise<JsonLineChannel>;

export class SandboxMcpTransport implements McpTransport {
  private channel?: JsonLineChannel;
  private closed = false;
  private closeEmitted = false;
  private released = false;
  private closing?: Promise<void>;
  private readonly messages = new Set<McpTransportMessageListener>();
  private readonly errors = new Set<McpTransportErrorListener>();
  private readonly closes = new Set<McpTransportCloseListener>();
  private readonly open: SocketOpener | ChannelOpener;
  private readonly release?: () => void;

  constructor(open: ChannelOpener);
  constructor(open: SocketOpener, release: () => void);
  constructor(open: SocketOpener | ChannelOpener, release?: () => void) {
    this.open = open;
    this.release = release;
  }

  private listen<T>(set: Set<T>, listener: T) {
    set.add(listener);
    return () => void set.delete(listener);
  }
  onMessage(l: McpTransportMessageListener) {
    return this.listen(this.messages, l);
  }
  onError(l: McpTransportErrorListener) {
    return this.listen(this.errors, l);
  }
  onClose(l: McpTransportCloseListener) {
    return this.listen(this.closes, l);
  }

  async start() {
    if (this.closed) throw new McpConnectionClosedError();
    const handlers: SandboxJsonLineHandlers = {
      isCancelled: () => this.closed,
      onMessage: (raw) => {
        const msg = parseJsonRpcMessage(raw);
        for (const l of this.messages) l(msg);
      },
      onError: (err) => {
        for (const l of this.errors) l(err);
        void this.close();
      },
      onClose: () => {
        this.closed = true;
        this.emitClose();
      },
    };
    if (this.release) {
      const socket = await (this.open as SocketOpener)();
      if (this.closed) {
        socket.destroy();
        this.releaseOnce();
        throw new McpConnectionClosedError();
      }
      this.channel = bridgeMuxJsonLines(socket, {
        ...handlers,
        onDispose: () => this.releaseOnce(),
      });
      return;
    }
    try {
      this.channel = await (this.open as ChannelOpener)(handlers);
    } catch (error) {
      if (this.closed) throw new McpConnectionClosedError();
      throw error;
    }
  }

  async send(message: JsonRpcMessage) {
    if (this.closed || !this.channel) throw new McpConnectionClosedError();
    await this.channel.send(message);
  }

  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    return (this.closing = this.channel
      ? this.channel.close()
      : Promise.resolve().then(() => {
          this.releaseOnce();
          this.emitClose();
        }));
  }

  private releaseOnce() {
    if (!this.released) {
      this.released = true;
      this.release?.();
    }
  }
  private emitClose() {
    if (!this.closeEmitted) {
      this.closeEmitted = true;
      for (const l of this.closes) l();
    }
  }
}

export const sandboxMcpCommand = (command: string, args: string[]) => [
  "node",
  "-e",
  `const { spawn } = require("node:child_process");
const child = spawn(process.argv[1], process.argv.slice(2), { stdio: ["pipe", "inherit", "inherit"], detached: true });
let closing = false;
function stop() {
  if (closing) return;
  closing = true;
  process.stdin.unpipe(child.stdin); child.stdin.end();
  if (!child.pid) return process.exit(1);
  try { process.kill(-child.pid, "SIGTERM"); } catch {}
  setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} process.exit(0); }, 2000);
}
process.stdin.pipe(child.stdin);
for (const e of ["end", "error"]) process.stdin.on(e, stop);
child.stdin.on("error", stop);
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, stop);
child.on("error", () => { process.stderr.write("MCP command could not be started.\\n"); stop(); });
child.on("exit", stop);`,
  "--",
  command,
  ...args,
];
