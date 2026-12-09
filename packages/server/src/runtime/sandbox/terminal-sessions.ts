import type { Duplex } from "node:stream";
import { readEnvironmentSecretEnv } from "../../services/environment-secrets.ts";
import { sandboxEnv } from "./bash-operations.ts";
import {
  ensureEnvironmentContainer,
  holdEnvironmentContainer,
  releaseEnvironmentContainer,
  type EnvironmentRecord,
} from "./container-manager.ts";
import {
  attachExecTty,
  isSandboxConfigured,
  resizeExec,
  sandboxUnavailableMessage,
} from "./runtime-client.ts";
import { errorMessage } from "../../errors.ts";

const maxBufferBytes = 256 * 1024;
const graceMs = 2 * 60_000;

type Subscriber = { onData: (chunk: string) => void; onClose: (reason: string) => void };
type TerminalSession = {
  environmentId: string;
  userId: string;
  execId: string;
  socket: Duplex;
  buffer: Buffer;
  subscribers: Set<Subscriber>;
  detachedAt?: number;
  closing: boolean;
};
export type TerminalHandle = {
  write: (data: string) => void;
  resize: (rows: number, cols: number) => void;
  detach: () => void;
};

const sessions = new Map<string, TerminalSession>();
const starting = new Map<string, Promise<TerminalSession>>();
let sweeper: ReturnType<typeof setInterval> | undefined;

export async function attachTerminal(
  environment: EnvironmentRecord,
  userId: string,
  workingDir: string,
  subscriber: Subscriber,
  size: { rows: number; cols: number },
): Promise<TerminalHandle> {
  if (!isSandboxConfigured()) throw new Error(sandboxUnavailableMessage());
  const key = `${environment.id}\0${userId}`;
  let session = sessions.get(key);
  if (!session) {
    let pending = starting.get(key);
    if (!pending) {
      pending = startSession(environment, userId, key, workingDir, size).finally(() =>
        starting.delete(key),
      );
      starting.set(key, pending);
    }
    session = await pending;
  }
  session.subscribers.add(subscriber);
  session.detachedAt = undefined;
  if (session.buffer.length) subscriber.onData(session.buffer.toString("utf8"));
  void resizeExec(session.execId, size.rows, size.cols);
  return {
    write: (data) => {
      if (!session.closing) session.socket.write(data);
    },
    resize: (rows, cols) => {
      if (!session.closing) void resizeExec(session.execId, rows, cols);
    },
    detach: () => {
      session.subscribers.delete(subscriber);
      if (session.subscribers.size === 0) session.detachedAt = Date.now();
    },
  };
}

export function closeEnvironmentTerminals(
  environmentId: string,
  reason = "The environment was changed.",
) {
  for (const [k, s] of sessions) if (s.environmentId === environmentId) closeSession(k, s, reason);
}

export function shutdownTerminals() {
  if (sweeper) clearInterval(sweeper);
  sweeper = undefined;
  for (const [k, s] of sessions) closeSession(k, s, "The server is shutting down.");
}

async function startSession(
  environment: EnvironmentRecord,
  userId: string,
  key: string,
  workingDir: string,
  size: { rows: number; cols: number },
): Promise<TerminalSession> {
  const containerId = await ensureEnvironmentContainer(environment);
  const { execId, socket } = await attachExecTty(containerId, {
    cmd: ["bash", "-l"],
    workingDir,
    env: sandboxEnv(undefined, readEnvironmentSecretEnv(environment.id)),
  });
  const session: TerminalSession = {
    environmentId: environment.id,
    userId,
    execId,
    socket,
    buffer: Buffer.alloc(0),
    subscribers: new Set(),
    closing: false,
  };
  sessions.set(key, session);
  holdEnvironmentContainer(environment.id);
  if (!sweeper) {
    sweeper = setInterval(() => {
      const cutoff = Date.now() - graceMs;
      for (const [k, s] of sessions)
        if (!s.subscribers.size && s.detachedAt !== undefined && s.detachedAt <= cutoff)
          closeSession(k, s, "The terminal timed out.");
    }, 30_000);
    sweeper.unref?.();
  }
  socket.on("data", (chunk: Buffer) => {
    const combined = Buffer.concat([session.buffer, chunk]);
    session.buffer =
      combined.length <= maxBufferBytes
        ? combined
        : combined.subarray(combined.length - maxBufferBytes);
    const text = chunk.toString("utf8");
    for (const sub of session.subscribers) sub.onData(text);
  });
  socket.on("close", () => closeSession(key, session, "The shell exited."));
  socket.on("error", (e) => closeSession(key, session, errorMessage(e)));
  void resizeExec(execId, size.rows, size.cols);
  return session;
}

function closeSession(key: string, session: TerminalSession, reason: string) {
  if (session.closing) return;
  session.closing = true;
  sessions.delete(key);
  releaseEnvironmentContainer(session.environmentId);
  for (const sub of session.subscribers) sub.onClose(reason);
  session.subscribers.clear();
  session.socket.destroy();
}
