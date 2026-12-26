import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { ContainerCli } from "../main/container-cli.ts";
import { run } from "../main/process.ts";
import { hostUser, type RuntimeConnection } from "../main/runtime-connection.ts";
import execProgram from "./exec.py";
import { createRuntimeApi } from "./runtime-api.ts";

// Runs the bundled server in its own Node.js process. The desktop app sends a
// line of JSON when a container runtime becomes available, and closing stdin
// stops the server, which also covers an app that crashed.
const [serverEntry, initialConnection] = process.argv.slice(2);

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

createInterface({ input: process.stdin })
  .on("line", (line) => void connect(JSON.parse(line)).catch(reportFailure))
  .on("close", () => {
    if (!process.emit("SIGTERM", "SIGTERM")) process.exit(0);
  });

if (initialConnection) await connect(JSON.parse(initialConnection)).catch(reportFailure);
await import(pathToFileURL(serverEntry!).href);
