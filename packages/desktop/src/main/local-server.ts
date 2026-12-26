import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import type { LocalEnvironment } from "../shared/types.ts";
import { DesktopError } from "./errors.ts";
import { commandEnvironment, lastLines } from "./process.ts";
import { probeServer } from "./remote-server.ts";
import { hostUser, type RuntimeConnection } from "./runtime-connection.ts";

const stopTimeoutMs = 20_000;

type LocalServerOptions = {
  environment: LocalEnvironment;
  /** The bundled server and the Node.js that runs it; see `scripts/bundle-server.ts`. */
  programDir: string;
  /** Holds the secret key, the log, and the server's data. */
  dir: string;
  onPortChange: (port: number) => void;
  onFailure: (error: unknown) => void;
};

/** Runs a server as a child process, which ends with this app. */
export class LocalServer {
  private readonly options: LocalServerOptions;
  private child?: ChildProcess;
  private connection?: string;

  constructor(options: LocalServerOptions) {
    this.options = options;
  }

  private get logFile() {
    return join(this.options.dir, "server.log");
  }

  async start(connection: RuntimeConnection | undefined, signal: AbortSignal) {
    const { environment, programDir, dir, onPortChange, onFailure } = this.options;
    if (!(await isPortFree(environment.port))) onPortChange(await findFreePort());
    signal.throwIfAborted();
    mkdirSync(dir, { recursive: true });
    const log = openSync(this.logFile, "w", 0o600);
    this.connection = connection && JSON.stringify(connection);
    const child = spawn(
      join(programDir, process.platform === "win32" ? "node.exe" : "node"),
      [
        join(programDir, "host.mjs"),
        join(programDir, "packages", "server", "dist", "index.js"),
        ...(this.connection ? [this.connection] : []),
      ],
      { cwd: dir, env: this.serverEnvironment(), stdio: ["pipe", log, log], windowsHide: true },
    );
    closeSync(log);
    this.child = child;
    child.stdin!.on("error", () => {});
    let healthy = false;
    let spawnError: string | undefined;
    child.on("error", (error) => (spawnError = error.message));
    child.on("exit", () => {
      if (this.child !== child) return;
      this.child = undefined;
      if (healthy) onFailure(new DesktopError("server-stopped", this.recentLog()));
    });
    try {
      const deadline = Date.now() + 120_000;
      while ((await probeServer(localOrigin(environment.port))) !== "carmel") {
        signal.throwIfAborted();
        if (spawnError || !this.child)
          throw new DesktopError("server-stopped", spawnError ?? this.recentLog());
        if (Date.now() > deadline) throw new DesktopError("server-timeout", this.recentLog());
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      healthy = true;
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  /** Gives a running server a container runtime. */
  connect(connection: RuntimeConnection) {
    const message = JSON.stringify(connection);
    if (this.connection === message) return;
    this.connection = message;
    this.child?.stdin!.write(`${message}\n`);
  }

  async stop() {
    const { child } = this;
    this.child = undefined;
    if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.stdin!.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), stopTimeoutMs);
    await exited;
    clearTimeout(timer);
  }

  deleteData() {
    rmSync(this.options.dir, { recursive: true, force: true });
  }

  private serverEnvironment() {
    const { environment, dir, programDir } = this.options;
    const inherited = Object.entries(commandEnvironment).filter(
      ([name]) =>
        !/^(PATH|CARMEL_.*|PI_.*|NODE_OPTIONS|DATABASE_URL|CLIENT_DIST_DIR|DOCKER_HOST)$/i.test(
          name,
        ),
    );
    return {
      ...Object.fromEntries(inherited),
      PATH: [join(programDir, "bin"), commandEnvironment.PATH].join(delimiter),
      CARMEL_BASH_MEMORY_MB: "2048",
      CARMEL_BASH_CPUS: "2",
      ...Object.fromEntries(parseVariables(environment.variables)),
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: String(environment.port),
      CARMEL_DESKTOP: "1",
      CARMEL_AGENT_DATA_DIR: join(dir, "data"),
      CARMEL_SECRET_KEY: readSecretKey(dir),
      CARMEL_COOKIE_SECURE: "false",
      CARMEL_INSTANCE_ID: environment.id,
      CARMEL_BASH_IMAGE: runnerImage(environment),
      // Without a path, the server would look for a runtime by itself.
      CARMEL_PODMAN_SOCKET: "none",
      ...(process.platform === "win32"
        ? {}
        : { CARMEL_HOST_UID: String(hostUser()[0]), CARMEL_HOST_GID: String(hostUser()[1]) }),
      // Keeps the server apart from a user's own Pi.
      PI_CODING_AGENT_DIR: join(dir, "pi"),
    };
  }

  private recentLog() {
    try {
      return lastLines(readFileSync(this.logFile, "utf8"));
    } catch {
      return undefined;
    }
  }
}

export const localOrigin = (port: number) => `http://127.0.0.1:${port}`;

export const runnerImage = ({ variables }: LocalEnvironment) =>
  parseVariables(variables).get("CARMEL_BASH_IMAGE") ||
  process.env.CARMEL_BASH_IMAGE ||
  "ghcr.io/mudkipme/carmel-agent-runner:latest";

export function parseVariables(text: string) {
  const variables = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) throw new DesktopError("invalid-variables", line.trim());
    variables.set(match[1]!, match[2]!.trim());
  }
  return variables;
}

function readSecretKey(dir: string) {
  const file = join(dir, "secret.key");
  if (!existsSync(file)) {
    writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600 });
    chmodSync(file, 0o600);
  }
  return readFileSync(file, "utf8").trim();
}

function listen(port: number): Promise<number | undefined> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(undefined));
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" ? address?.port : undefined));
    });
  });
}

const isPortFree = async (port: number) => (await listen(port)) !== undefined;

export async function findFreePort() {
  const port = await listen(0);
  if (!port) throw new DesktopError("port-unavailable");
  return port;
}
