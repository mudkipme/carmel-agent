import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { duplexPair } from "node:stream";
import { pathToFileURL } from "node:url";
import type { Server } from "node:http";
import { WebSocket } from "ws";
import { ContainerCli } from "../main/container-cli.ts";
import type { HostInput, HostOutput } from "../main/local-server.ts";
import { run } from "../main/process.ts";
import { hostUser, type RuntimeConnection } from "../main/runtime-connection.ts";
import { ApiRelay } from "../shared/api-relay.ts";
import execProgram from "./exec.py";
import { createRuntimeApi } from "./runtime-api.ts";

// Runs the bundled server in its own Node.js process, which the desktop app talks
// to in lines of JSON over stdin and stdout. The server does not listen on a port.
// Closing stdin stops it, which also covers an app that crashed.
const [serverEntry, initialConnection] = process.argv.slice(2);

const write = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
process.stdout.on("error", () => {});

const send = (message: HostOutput) =>
  new Promise<void>((resolve) => write(`${JSON.stringify(message)}\n`, () => resolve()));

async function connect(connection: RuntimeConnection) {
  process.env.CARMEL_PODMAN_SOCKET =
    "socket" in connection
      ? connection.socket
      : await serveRuntimeApi(new ContainerCli(connection.runtime, connection.command));
}

async function serveRuntimeApi(cli: ContainerCli) {
  const [uid, gid] = hostUser();
  const api = createRuntimeApi({
    cli,
    execProgram,
    user: `${uid}:${gid}`,
    extraRunnerArgs: (await isRootlessPodman(cli))
      ? [`--userns=keep-id:uid=${uid},gid=${gid}`]
      : [],
  });
  const socket = privateSocketPath();
  await new Promise<void>((resolve, reject) => {
    api.once("error", reject);
    api.listen(socket, resolve);
  });
  return socket;
}

async function isRootlessPodman(cli: ContainerCli) {
  if (cli.runtime !== "podman") return false;
  const { stdout } = await run(cli.command, ["info", "--format", "{{.Host.Security.Rootless}}"]);
  return stdout.trim() === "true";
}

function privateSocketPath() {
  if (process.platform === "win32") return `\\\\.\\pipe\\carmel-agent-${randomUUID()}`;
  // The data folder's path can exceed the limit for socket names on macOS.
  const dir = mkdtempSync(join(tmpdir(), "carmel-agent-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "runtime.sock");
}

const reportFailure = (error: unknown) =>
  console.error("Unable to connect the container runtime:", error);

let relay: ApiRelay | undefined;

createInterface({ input: process.stdin })
  .on("line", (line) => {
    const message = JSON.parse(line) as HostInput;
    if ("api" in message) relay?.handle(message.api);
    else void connect(message.runtime).catch(reportFailure);
  })
  .on("close", () => {
    if (!process.emit("SIGTERM", "SIGTERM")) process.exit(0);
  });

if (initialConnection) await connect(JSON.parse(initialConnection)).catch(reportFailure);
const { fetch, server } = (await import(pathToFileURL(serverEntry!).href)) as {
  fetch: (request: Request) => Response | Promise<Response>;
  server: Server;
};
const origin = "http://localhost";
relay = new ApiRelay({
  request: async (path, init) => fetch(new Request(origin + path, init)),
  connect: (path) => {
    const [client, incoming] = duplexPair();
    server.emit("connection", incoming);
    return new WebSocket(`ws://localhost${path}`, {
      origin,
      perMessageDeflate: false,
      createConnection: () => client,
    } as object) as unknown as globalThis.WebSocket;
  },
  send: (event) => send({ api: event }),
});
await send({ ready: true });
