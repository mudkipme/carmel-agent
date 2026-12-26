import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex, Writable } from "node:stream";
import type { ContainerCli, ContainerSpec, Mount } from "../main/container-cli.ts";
import { commandEnvironment, run } from "../main/process.ts";

export type RuntimeApiOptions = {
  cli: ContainerCli;
  /** Source text of `exec.py`, which runs inside the runners. */
  execProgram: string;
  user: string;
  extraRunnerArgs?: string[];
};

type DockerSpec = {
  Image: string;
  User?: string;
  Cmd: string[];
  WorkingDir?: string;
  Labels?: Record<string, string>;
  Env?: string[];
  HostConfig?: {
    Init?: boolean;
    Binds?: string[];
    Tmpfs?: Record<string, string>;
    ReadonlyRootfs?: boolean;
    Memory?: number;
    NanoCpus?: number;
    PidsLimit?: number;
    CapDrop?: string[];
    NetworkMode?: string;
    DeviceRequests?: unknown[];
  };
};

type DockerExec = {
  Cmd: string[];
  WorkingDir?: string;
  Env?: string[];
  Tty?: boolean;
  AttachStdin?: boolean;
};

type TerminalSize = { rows: number; columns: number };

type Exec = {
  id: string;
  container: string;
  command: { cmd: string[]; cwd: string; env: string[]; tty: boolean; stdin: boolean };
  size?: TerminalSize;
  child?: ChildProcessWithoutNullStreams;
  exitCode?: number;
};

class NotFoundError extends Error {}

/** Sockets and other files that a shared host folder may not support go here. */
const runnerRuntimeDir = "/run/carmel";
const socketProbe =
  "import socket,tempfile,os;p=tempfile.mktemp(dir='/tmp');socket.socket(socket.AF_UNIX).bind(p);os.unlink(p)";

const python = (source: string) => [
  "/usr/bin/python3",
  "-IS",
  "-c",
  `import base64;exec(base64.b64decode('${Buffer.from(source).toString("base64")}'))`,
];

/**
 * Serves the part of the Docker API that the server uses, on top of a command
 * line, for runtimes that have no such API of their own.
 */
export function createRuntimeApi({
  cli,
  execProgram,
  user,
  extraRunnerArgs,
}: RuntimeApiOptions): Server {
  // Execs are created and started by separate requests, and their exit code is
  // read by a third one, so finished execs are kept for a while.
  const execs = new Map<string, Exec>();
  let socketsWorkInSharedFolders: boolean | undefined;

  const containerSpec = (name: string, spec: DockerSpec): ContainerSpec => {
    const host = spec.HostConfig ?? {};
    if (host.DeviceRequests?.length)
      throw new Error("GPU passthrough is not available with this container runtime.");
    return {
      name,
      image: spec.Image,
      command: spec.Cmd,
      user: spec.User || user,
      workingDir: spec.WorkingDir,
      env: spec.Env ?? [],
      labels: spec.Labels ?? {},
      mounts: (host.Binds ?? []).map(parseBind),
      tmpfs: [...new Set([...Object.keys(host.Tmpfs ?? {}), runnerRuntimeDir])],
      memoryMb: host.Memory ? Math.round(host.Memory / 1024 / 1024) : undefined,
      cpus: host.NanoCpus ? host.NanoCpus / 1e9 : undefined,
      pidsLimit: host.PidsLimit,
      dropCapabilities: host.CapDrop?.includes("ALL"),
      readOnlyRoot: host.ReadonlyRootfs,
      noNetwork: host.NetworkMode === "none",
      init: host.Init,
      extraArgs: extraRunnerArgs,
    };
  };

  async function start(id: string) {
    await cli.start(id);
    // Some runtimes cannot create Unix sockets in folders shared with the host,
    // which is where a runner's /tmp lives. Chromium needs one there.
    socketsWorkInSharedFolders ??=
      (await run(cli.command, cli.execArgs(id, python(socketProbe), user))).code === 0;
  }

  function startExec(exec: Exec, output: Writable, input?: Duplex) {
    const { command } = exec;
    const env =
      socketsWorkInSharedFolders === false
        ? [
            `TMPDIR=${runnerRuntimeDir}`,
            `AGENT_BROWSER_SOCKET_DIR=${runnerRuntimeDir}/agent-browser`,
            ...command.env,
          ]
        : command.env;
    const child = spawn(cli.command, cli.execArgs(exec.container, python(execProgram), user), {
      env: commandEnvironment,
      windowsHide: true,
    });
    exec.child = child;
    child.stdin.on("error", () => {});
    const spec = Buffer.from(JSON.stringify({ ...command, env }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(spec.length);
    child.stdin.write(Buffer.concat([length, spec]));
    if (exec.size) resize(exec, exec.size);
    if (!command.stdin) child.stdin.end();

    const forward = (stream: number, chunk: Buffer) => {
      if (output.destroyed) return;
      if (output.write(command.tty ? chunk : outputFrame(stream, chunk))) return;
      child.stdout.pause();
      child.stderr.pause();
    };
    const resume = () => {
      child.stdout.resume();
      child.stderr.resume();
    };
    child.stdout.on("data", (chunk: Buffer) => forward(1, chunk));
    child.stderr.on("data", (chunk: Buffer) => forward(2, chunk));
    child.on("error", (error) => forward(2, Buffer.from(`${error.message}\n`)));
    child.on("close", (code) => {
      exec.exitCode = code ?? 126;
      output.end();
      setTimeout(() => execs.delete(exec.id), 5 * 60_000).unref();
    });
    output.on("drain", resume);
    output.on("error", () => {});
    output.on("close", () => {
      // As with Docker, a command outlives its client, but nobody reads its output.
      child.stdin.end();
      resume();
    });
    input?.on("data", (chunk: Buffer) => {
      if (!child.stdin.writable) return;
      if (child.stdin.write(command.tty ? terminalFrame(0, chunk) : chunk)) return;
      input.pause();
      child.stdin.once("drain", () => input.resume());
    });
    input?.on("end", () => child.stdin.end());
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, "http://localhost");
    const path = url.pathname.replace(/^\/v[\d.]+/, "");
    const query = (name: string) => url.searchParams.get(name) ?? "";
    const reply = (status: number, value?: unknown) => {
      res.writeHead(status, value === undefined ? {} : { "content-type": "application/json" });
      res.end(value === undefined ? undefined : JSON.stringify(value));
    };
    const match = (method: string, pattern: RegExp) =>
      req.method === method ? pattern.exec(path)?.[1] : undefined;
    const request = `${req.method} ${path}`;
    let id: string | undefined;

    if (request === "GET /version")
      return reply(200, { Os: "linux", ApiVersion: "1.41", Components: [{ Name: "Engine" }] });
    if (request === "GET /info") return reply(200, { OSType: "linux", SecurityOptions: [] });
    if ((id = match("GET", /^\/images\/(.+)\/json$/))) {
      const image = decodeURIComponent(id);
      if (!(await cli.hasImage(image))) throw new NotFoundError(`No such image: ${image}`);
      return reply(200, { Id: image });
    }
    if (request === "POST /images/create") {
      const image = `${query("fromImage")}:${query("tag") || "latest"}`;
      await cli.pullImage(image);
      return reply(200, { status: `Pulled ${image}` });
    }
    if (request === "POST /containers/create") {
      const spec = containerSpec(query("name"), await readJson<DockerSpec>(req));
      return reply(201, { Id: await cli.create(spec), Warnings: [] });
    }
    if (request === "GET /containers/json") {
      const { label = [] } = JSON.parse(query("filters") || "{}") as { label?: string[] };
      const containers = await cli.list(label[0] ?? "");
      return reply(
        200,
        containers.map((c) => ({ Id: c.id, Created: c.createdAt / 1000, Labels: c.labels })),
      );
    }
    if ((id = match("POST", /^\/containers\/([^/]+)\/start$/))) {
      await start(id);
      return reply(204);
    }
    if ((id = match("POST", /^\/containers\/([^/]+)\/stop$/))) {
      await cli.stop(id, Number(query("t") || 10));
      return reply(204);
    }
    if ((id = match("GET", /^\/containers\/([^/]+)\/json$/))) {
      const container = await cli.inspect(id);
      if (!container) throw new NotFoundError(`No such container: ${id}`);
      return reply(200, { Id: container.id, State: { Running: container.running } });
    }
    if ((id = match("DELETE", /^\/containers\/([^/]+)$/))) {
      if (!(await cli.remove(id))) throw new Error(`Could not remove container ${id}.`);
      return reply(204);
    }
    if ((id = match("POST", /^\/containers\/([^/]+)\/exec$/))) {
      const body = await readJson<DockerExec>(req);
      const exec: Exec = {
        id: randomUUID().replaceAll("-", ""),
        container: id,
        command: {
          cmd: body.Cmd,
          cwd: body.WorkingDir || "/",
          env: body.Env ?? [],
          tty: Boolean(body.Tty),
          stdin: Boolean(body.AttachStdin),
        },
      };
      execs.set(exec.id, exec);
      return reply(201, { Id: exec.id });
    }
    if ((id = match("GET", /^\/exec\/([^/]+)\/json$/))) {
      const { child, exitCode } = findExec(id);
      return reply(200, {
        ID: id,
        Running: Boolean(child) && exitCode === undefined,
        ExitCode: exitCode ?? null,
      });
    }
    if ((id = match("POST", /^\/exec\/([^/]+)\/resize$/))) {
      const exec = findExec(id);
      exec.size = {
        rows: Math.min(65535, Number(query("h"))),
        columns: Math.min(65535, Number(query("w"))),
      };
      resize(exec, exec.size);
      return reply(200);
    }
    if ((id = match("POST", /^\/exec\/([^/]+)\/start$/))) {
      const exec = findExec(id);
      await readJson(req);
      res.writeHead(200, { "content-type": "application/vnd.docker.raw-stream" });
      res.flushHeaders();
      return startExec(exec, res);
    }
    throw new NotFoundError(`Unsupported runtime request: ${request}`);
  }

  function findExec(id: string) {
    const exec = execs.get(id);
    if (!exec) throw new NotFoundError(`No such exec: ${id}`);
    return exec;
  }

  const server = createServer({ requestTimeout: 0 }, (req, res) => {
    route(req, res).catch((error: Error) => {
      if (res.headersSent) return res.destroy();
      res.writeHead(error instanceof NotFoundError ? 404 : 500, {
        "content-type": "application/json",
      });
      res.end(JSON.stringify({ message: error.message }));
    });
  });

  // An interactive exec takes over its connection after the request's JSON body.
  server.on("upgrade", (req, socket: Duplex, head: Buffer) => {
    const id = /\/exec\/([^/]+)\/start$/.exec(new URL(req.url!, "http://localhost").pathname)?.[1];
    const exec = id && execs.get(id);
    if (!exec) return void socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
    let bodyLeft = Number(req.headers["content-length"] ?? 0);
    const skipBody = (chunk: Buffer) => {
      const skipped = Math.min(bodyLeft, chunk.length);
      bodyLeft -= skipped;
      if (bodyLeft > 0) return;
      socket.off("data", skipBody);
      req.off("data", skipBody);
      socket.write(
        "HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\n" +
          "Connection: Upgrade\r\nUpgrade: tcp\r\n\r\n",
      );
      startExec(exec, socket, socket);
      if (skipped < chunk.length) socket.unshift(chunk.subarray(skipped));
      socket.resume();
    };
    socket.on("error", () => {});
    // Newer Node.js versions deliver the body through the request instead.
    req.on("data", skipBody);
    socket.on("data", skipBody);
    skipBody(head);
  });
  return server;
}

function resize({ child, command }: Exec, { rows, columns }: TerminalSize) {
  if (!child?.stdin.writable || !command.tty) return;
  const payload = Buffer.alloc(4);
  payload.writeUInt16BE(rows, 0);
  payload.writeUInt16BE(columns, 2);
  child.stdin.write(terminalFrame(1, payload));
}

function outputFrame(stream: number, chunk: Buffer) {
  const header = Buffer.alloc(8);
  header.writeUInt8(stream, 0);
  header.writeUInt32BE(chunk.length, 4);
  return Buffer.concat([header, chunk]);
}

function terminalFrame(kind: 0 | 1, payload: Buffer) {
  const header = Buffer.alloc(5);
  header.writeUInt8(kind, 0);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

/** Reads from the end, because a Windows source contains a colon too. */
function parseBind(bind: string): Mount {
  const [mode = "", target = "", ...source] = bind.split(":").reverse();
  return {
    source: source.reverse().join(":"),
    target,
    readOnly: mode.split(",").includes("ro"),
  };
}

async function readJson<T>(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString() || "{}") as T;
}
