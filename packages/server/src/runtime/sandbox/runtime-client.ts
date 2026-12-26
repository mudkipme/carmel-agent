import { request as httpRequest, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDesktop } from "../../desktop.ts";

const apiVersion = "v1.41";
const defaultMaxJsonLineBytes = 16 * 1024 * 1024;

export type CreateContainerSpec = Record<string, unknown>;
export type ManagedContainer = { Id: string; Created: number; Labels?: Record<string, string> };
export type ExecSpec = { cmd: string[]; workingDir: string; env: string[] };
export type ContainerExecResult = { exitCode: number | null };
export type JsonLineHandlers = {
  onMessage: (message: unknown) => void;
  onError?: (error: Error) => void;
  onClose?: () => void;
  onDispose?: () => void;
  maxBytes?: number;
};
export type JsonLineChannel = {
  send: (message: unknown) => Promise<void>;
  trySend: (message: unknown, maxBufferedBytes?: number) => boolean;
  close: () => Promise<void>;
};

export function resolveRuntimeSocketPath(): string | undefined {
  const explicit = process.env.CARMEL_PODMAN_SOCKET?.trim();
  if (explicit) return explicit;
  const dockerHost = process.env.DOCKER_HOST?.trim();
  if (dockerHost?.startsWith("unix://")) return dockerHost.slice(7);
  return [
    process.env.XDG_RUNTIME_DIR
      ? join(process.env.XDG_RUNTIME_DIR, "podman", "podman.sock")
      : undefined,
    "/run/podman/podman.sock",
    "/var/run/docker.sock",
  ].find((p): p is string => Boolean(p && existsSync(p)));
}

const instanceId = process.env.CARMEL_INSTANCE_ID?.trim();
/**
 * Every container carrying a server's label is removed when that server starts,
 * so servers sharing one runtime need labels of their own.
 */
export const instanceLabel = (label: string) => (instanceId ? `${label}.${instanceId}` : label);

export const isSandboxConfigured = () => {
  const p = resolveRuntimeSocketPath();
  return Boolean(p && (p.startsWith("\\\\.\\pipe\\") || existsSync(p)));
};

export const sandboxUnavailableMessage = () =>
  isDesktop()
    ? "The bash sandbox is unavailable: no container runtime is ready. " +
      "Set one up under Server settings in the Carmel Agent app."
    : socketUnavailableMessage;

const socketUnavailableMessage =
  "The bash sandbox is unavailable: no reachable Podman (or Docker) socket was found. " +
  "Start the rootless Podman socket (`systemctl --user enable --now podman.socket`) or set " +
  "CARMEL_PODMAN_SOCKET to its path. Bash is disabled until a socket is reachable.";

type ReqOpts = {
  method: string;
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  signal?: AbortSignal;
  apiVersion?: string;
};

const requireSocketPath = () => {
  const socketPath = resolveRuntimeSocketPath();
  if (!socketPath) throw new Error(sandboxUnavailableMessage());
  return socketPath;
};

async function runtimeRequest(opts: ReqOpts): Promise<IncomingMessage> {
  const socketPath = requireSocketPath();
  const qs = opts.query
    ? new URLSearchParams(
        Object.entries(opts.query)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => [k, String(v)]),
      ).toString()
    : "";
  const payload = opts.body === undefined ? undefined : Buffer.from(JSON.stringify(opts.body));
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        method: opts.method,
        path: `/${opts.apiVersion ?? apiVersion}${opts.path}${qs ? `?${qs}` : ""}`,
        headers: {
          host: "localhost",
          ...(payload
            ? { "content-type": "application/json", "content-length": String(payload.length) }
            : {}),
        },
        signal: opts.signal,
      },
      resolve,
    );
    req.on("error", reject);
    req.end(payload);
  });
}

async function readBody(res: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf-8");
}

async function docker(opts: ReqOpts, allowed: number[], context: string) {
  const res = await runtimeRequest(opts);
  if (!allowed.includes(res.statusCode ?? 0))
    throw new Error(
      `${context} failed with ${res.statusCode ?? 0}: ${(await readBody(res)).slice(0, 500)}`,
    );
  return res;
}

const readJson = async <T>(res: IncomingMessage): Promise<T | undefined> => {
  const text = await readBody(res);
  return text ? (JSON.parse(text) as T) : undefined;
};

const dockerJson = async <T>(opts: ReqOpts, allowed: number[], context: string) =>
  readJson<T>(await docker(opts, allowed, context));

const dockerStatus = async (opts: ReqOpts) => {
  const res = await runtimeRequest(opts);
  res.resume();
  return res.statusCode ?? 0;
};

export async function runtimeInfo<T>(path: "/version" | "/info" | "/libpod/info"): Promise<T> {
  const info = await dockerJson<T>(
    {
      method: "GET",
      path,
      signal: AbortSignal.timeout(10000),
      ...(path === "/libpod/info" ? { apiVersion: "v4.0.0" } : {}),
    },
    [200],
    "Inspecting sandbox runtime",
  );
  if (!info) throw new Error("Sandbox runtime returned empty metadata.");
  return info;
}

export function createStreamDemuxer(
  onPayload: (stream: number, chunk: Buffer) => void,
  maxPayloadBytes = Infinity,
) {
  let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  return (chunk: Buffer) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    while (buf.length >= 8) {
      const len = buf.readUInt32BE(4);
      if (len > maxPayloadBytes) throw new Error("Container stream frame exceeds its size limit.");
      if (buf.length < 8 + len) break;
      onPayload(buf[0] ?? 0, buf.subarray(8, 8 + len));
      buf = buf.subarray(8 + len);
    }
  };
}

export function parseImageRef(image: string) {
  const colon = image.lastIndexOf(":");
  return colon > image.lastIndexOf("/")
    ? { name: image.slice(0, colon), tag: image.slice(colon + 1) }
    : { name: image, tag: "latest" };
}

export const imageExists = async (image: string) =>
  (await dockerStatus({ method: "GET", path: `/images/${encodeURIComponent(image)}/json` })) ===
  200;

export async function pullImage(image: string) {
  const { name, tag } = parseImageRef(image);
  for await (const _ of await docker(
    { method: "POST", path: "/images/create", query: { fromImage: name, tag } },
    [200],
    `Pulling image ${image}`,
  ))
    void _;
}

export async function createContainer(name: string, spec: CreateContainerSpec) {
  const data = await dockerJson<{ Id: string }>(
    { method: "POST", path: "/containers/create", query: { name }, body: spec },
    [201],
    "Creating container",
  );
  if (!data?.Id) throw new Error("Container create response did not include an id.");
  return data.Id;
}

export async function startContainer(id: string) {
  (
    await docker(
      { method: "POST", path: `/containers/${id}/start` },
      [204, 304],
      "Starting container",
    )
  ).resume();
}

export async function isContainerRunning(id: string) {
  const res = await runtimeRequest({ method: "GET", path: `/containers/${id}/json` });
  if (res.statusCode === 404) return (res.resume(), false);
  return Boolean((await readJson<{ State?: { Running?: boolean } }>(res))?.State?.Running);
}

export async function removeContainer(id: string): Promise<boolean> {
  await dockerStatus({ method: "POST", path: `/containers/${id}/stop`, query: { t: 2 } }).catch(
    () => {},
  );
  try {
    const s = await dockerStatus({
      method: "DELETE",
      path: `/containers/${id}`,
      query: { force: true, v: true },
    });
    return s === 204 || s === 404;
  } catch {
    return false;
  }
}

export const listManagedContainers = async (label: string): Promise<ManagedContainer[]> =>
  (await dockerJson<ManagedContainer[]>(
    {
      method: "GET",
      path: "/containers/json",
      query: { all: true, filters: JSON.stringify({ label: [label] }) },
    },
    [200],
    "Listing managed containers",
  )) ?? [];

async function createExec(
  containerId: string,
  spec: ExecSpec,
  opts: { attachStdin?: boolean; tty?: boolean; signal?: AbortSignal; context: string },
) {
  const exec = await dockerJson<{ Id: string }>(
    {
      method: "POST",
      path: `/containers/${containerId}/exec`,
      body: {
        ...(opts.attachStdin ? { AttachStdin: true } : {}),
        AttachStdout: true,
        AttachStderr: true,
        Tty: opts.tty ?? false,
        Cmd: spec.cmd,
        WorkingDir: spec.workingDir,
        Env: spec.env,
      },
      signal: opts.signal,
    },
    [201],
    opts.context,
  );
  if (!exec?.Id) throw new Error(`${opts.context} response did not include an id.`);
  return exec.Id;
}

export async function execInContainer(
  containerId: string,
  spec: ExecSpec,
  options: {
    onStdout: (chunk: Buffer) => void;
    onStderr: (chunk: Buffer) => void;
    signal?: AbortSignal;
  },
): Promise<ContainerExecResult> {
  const execId = await createExec(containerId, spec, { context: "Creating exec" });
  const res = await docker(
    {
      method: "POST",
      path: `/exec/${execId}/start`,
      body: { Detach: false, Tty: false },
      signal: options.signal,
    },
    [200],
    "Starting exec",
  );
  const demux = createStreamDemuxer((s, c) =>
    s === 2 ? options.onStderr(c) : s === 1 ? options.onStdout(c) : undefined,
  );
  try {
    for await (const chunk of res) demux(chunk as Buffer);
  } catch (error) {
    if (options.signal?.aborted) return { exitCode: null };
    throw error;
  }
  const inspect = await readJson<{ ExitCode?: number | null }>(
    await runtimeRequest({ method: "GET", path: `/exec/${execId}/json` }),
  );
  return { exitCode: typeof inspect?.ExitCode === "number" ? inspect.ExitCode : null };
}

export const attachExecTty = (containerId: string, spec: ExecSpec) =>
  attachExec(containerId, spec, true);
export const attachExecStdio = (containerId: string, spec: ExecSpec, signal?: AbortSignal) =>
  attachExec(containerId, spec, false, signal);

async function attachExec(
  containerId: string,
  spec: ExecSpec,
  tty: boolean,
  signal?: AbortSignal,
): Promise<{ execId: string; socket: Duplex }> {
  const execId = await createExec(containerId, spec, {
    attachStdin: true,
    tty,
    signal,
    context: "Creating terminal exec",
  });
  const socketPath = requireSocketPath();
  const socket = await new Promise<Duplex>((resolve, reject) => {
    const req = httpRequest({
      socketPath,
      method: "POST",
      path: `/${apiVersion}/exec/${execId}/start`,
      headers: {
        host: "localhost",
        "content-type": "application/json",
        Connection: "Upgrade",
        Upgrade: "tcp",
      },
      signal,
    });
    req.on(
      "upgrade",
      (_res, upgraded, head) => (head.length && upgraded.unshift(head), resolve(upgraded)),
    );
    req.on("response", async (res) =>
      reject(
        new Error(
          `Terminal exec was not upgraded (${res.statusCode}): ${(await readBody(res)).slice(0, 300)}`,
        ),
      ),
    );
    req.on("error", reject);
    req.end(JSON.stringify({ Detach: false, Tty: tty }));
  });
  return { execId, socket };
}

export async function resizeExec(execId: string, rows: number, cols: number) {
  const s = await dockerStatus({
    method: "POST",
    path: `/exec/${execId}/resize`,
    query: { h: Math.max(1, Math.floor(rows)), w: Math.max(1, Math.floor(cols)) },
  });
  return s === 200 || s === 201;
}

export function bridgeMuxJsonLines(socket: Duplex, handlers: JsonLineHandlers): JsonLineChannel {
  const maxBytes = handlers.maxBytes ?? defaultMaxJsonLineBytes;
  const decoder = new StringDecoder("utf8");
  let pending = "",
    closed = false;
  let closing: Promise<void> | undefined;

  const close = () =>
    (closing ??= (async () => {
      closed = true;
      if (!socket.destroyed) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => (socket.destroy(), resolve()), 1000);
          t.unref?.();
          socket.end(() => (clearTimeout(t), socket.destroy(), resolve()));
        });
      }
      handlers.onDispose?.();
      handlers.onClose?.();
    })());

  const fail = (error: unknown) => {
    if (closed) return;
    handlers.onError?.(error instanceof Error ? error : new Error(String(error)));
    void close();
  };

  const checkSize = (text: string) => {
    if (Buffer.byteLength(text) > maxBytes) throw new Error("Sandbox message exceeds size limit.");
  };
  const demux = createStreamDemuxer((stream, chunk) => {
    if (stream !== 1) return;
    pending += decoder.write(chunk);
    for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      checkSize(line);
      if (line.trim()) handlers.onMessage(JSON.parse(line));
    }
    checkSize(pending);
  }, maxBytes);

  socket.on("data", (chunk: Buffer) => {
    try {
      demux(chunk);
    } catch (e) {
      fail(e);
    }
  });
  socket.on("error", fail);
  socket.on("close", () => void close());

  return {
    send: async (message) => {
      if (closed || socket.destroyed) throw new Error("Sandbox stream is closed.");
      await new Promise<void>((resolve, reject) =>
        socket.write(`${JSON.stringify(message)}\n`, (e) => (e ? reject(e) : resolve())),
      );
    },
    trySend: (message, maxBuf = Infinity) =>
      closed || socket.destroyed || socket.writableLength >= maxBuf
        ? false
        : (socket.write(`${JSON.stringify(message)}\n`), true),
    close,
  };
}
