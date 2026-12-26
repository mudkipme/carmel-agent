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
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import type { ApiCommand, ApiEvent } from "../shared/api-protocol.ts";
import type { LocalEnvironment } from "../shared/types.ts";
import { DesktopError } from "./errors.ts";
import { commandEnvironment, lastLines } from "./process.ts";
import { hostUser, type RuntimeConnection } from "./runtime-connection.ts";

const startTimeoutMs = 120_000;
const stopTimeoutMs = 20_000;

/** A line of JSON from the app to the program that hosts the server. */
export type HostInput = { runtime: RuntimeConnection } | { api: ApiCommand };
/** A line of JSON in the other direction. */
export type HostOutput = { ready: true } | { api: ApiEvent };

type LocalServerOptions = {
  environment: LocalEnvironment;
  /** The bundled server and the Node.js that runs it; see `scripts/bundle-server.ts`. */
  programDir: string;
  /** Holds the secret key, the log, and the server's data. */
  dir: string;
  onApiEvent: (event: ApiEvent) => void;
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
    const { programDir, dir, onApiEvent, onFailure } = this.options;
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
      { cwd: dir, env: this.serverEnvironment(), stdio: ["pipe", "pipe", log], windowsHide: true },
    );
    closeSync(log);
    this.child = child;
    child.stdin!.on("error", () => {});
    let ready = false;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new DesktopError("server-timeout", this.recentLog())),
          startTimeoutMs,
        );
        signal.addEventListener("abort", () => reject(signal.reason as Error));
        child.on("error", (error) => reject(new DesktopError("server-stopped", error.message)));
        child.on("exit", () => {
          clearTimeout(timer);
          if (this.child !== child) return;
          this.child = undefined;
          const error = new DesktopError("server-stopped", this.recentLog());
          if (ready) onFailure(error);
          else reject(error);
        });
        createInterface({ input: child.stdout! }).on("line", (line) => {
          const message = parseOutput(line);
          if (!message) return;
          if ("api" in message) return onApiEvent(message.api);
          clearTimeout(timer);
          ready = true;
          resolve();
        });
      });
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  handle(command: ApiCommand) {
    this.send({ api: command });
  }

  /** Gives a running server a container runtime. */
  connect(connection: RuntimeConnection) {
    const text = JSON.stringify(connection);
    if (this.connection === text) return;
    this.connection = text;
    this.send({ runtime: connection });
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

  private send(message: HostInput) {
    this.child?.stdin!.write(`${JSON.stringify(message)}\n`);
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
      CARMEL_DESKTOP: "1",
      CARMEL_AGENT_DATA_DIR: join(dir, "data"),
      CARMEL_SECRET_KEY: readSecretKey(dir),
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

/** Programs that the server starts can share its output, so other lines may appear. */
function parseOutput(line: string) {
  if (!line.startsWith("{")) return undefined;
  try {
    const message = JSON.parse(line) as HostOutput;
    return "ready" in message || "api" in message ? message : undefined;
  } catch {
    return undefined;
  }
}
