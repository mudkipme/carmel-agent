import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type {
  AppState,
  Environment,
  EnvironmentStatus,
  LocalEnvironment,
  RunnerStatus,
  RuntimeId,
} from "../shared/types.ts";
import { EnvironmentStore } from "./environment-store.ts";
import { DesktopError, toAppError } from "./errors.ts";
import { findFreePort, LocalServer, localOrigin, parseVariables } from "./local-server.ts";
import { parseServerUrl, probeServer } from "./remote-server.ts";
import { RunnerRuntime } from "./runner-runtime.ts";

type Session = {
  status: EnvironmentStatus;
  server?: LocalServer;
  /** Settles when the current start or stop does. */
  operation?: Promise<void>;
  cancel?: AbortController;
  /** Keeps an environment the user stopped from starting again when it is opened. */
  stoppedByUser?: boolean;
  runner?: { runtime: RunnerRuntime; status: RunnerStatus; operation?: Promise<void> };
};

type DesktopAppOptions = {
  dataDir: string;
  programDir: string;
  onChange: (state: AppState) => void;
};

export class DesktopApp {
  private readonly options: DesktopAppOptions;
  private readonly store: EnvironmentStore;
  private readonly sessions = new Map<string, Session>();

  constructor(options: DesktopAppOptions) {
    this.options = options;
    this.store = new EnvironmentStore(join(options.dataDir, "environments.json"));
  }

  get state(): AppState {
    return {
      activeId: this.store.activeId,
      environments: this.store.environments.map((environment) => ({
        ...environment,
        origin: originOf(environment),
        status: this.session(environment.id).status,
        runner: this.session(environment.id).runner?.status,
      })),
    };
  }

  openActive() {
    if (this.store.activeId) this.activate(this.store.activeId);
  }

  async addLocal({ name, runtime }: { name: string; runtime?: RuntimeId }) {
    const environment: LocalEnvironment = {
      id: newId(),
      kind: "local",
      name: name.trim(),
      runtime,
      port: await findFreePort(),
      variables: "",
    };
    this.store.add(environment);
    this.start(environment.id, { install: true });
    return environment.id;
  }

  async addRemote({ name, url, force }: { name: string; url: string; force?: boolean }) {
    const origin = parseServerUrl(url);
    this.assertNewOrigin(origin);
    const probe = await probeServer(origin);
    if (probe !== "carmel" && !force)
      throw new DesktopError(probe === "other" ? "unrecognized-server" : "unreachable", origin);
    const environment: Environment = {
      id: newId(),
      kind: "remote",
      name: name.trim() || new URL(origin).host,
      url: origin,
    };
    this.store.add(environment);
    this.start(environment.id);
    return environment.id;
  }

  update({
    id,
    name,
    url,
    variables,
    runtime,
  }: {
    id: string;
    name: string;
    url?: string;
    variables?: string;
    runtime?: RuntimeId | null;
  }) {
    const current = this.find(id);
    const renamed = name.trim() || current.name;
    if (current.kind === "remote") {
      const origin = url === undefined ? current.url : parseServerUrl(url);
      if (origin !== current.url) this.assertNewOrigin(origin);
      this.store.replace({ ...current, name: renamed, url: origin });
      if (origin !== current.url) this.start(id);
    } else {
      const next: LocalEnvironment = {
        ...current,
        name: renamed,
        variables: variables ?? current.variables,
        runtime: runtime === undefined ? current.runtime : (runtime ?? undefined),
      };
      parseVariables(next.variables);
      this.store.replace(next);
      const runtimeChanged = next.runtime !== current.runtime;
      if (
        (runtimeChanged || next.variables !== current.variables) &&
        this.session(id).status.state === "running"
      )
        this.start(id, { install: runtimeChanged });
    }
    this.emit();
  }

  async remove(id: string) {
    const environment = this.find(id);
    await this.stop(id);
    if (environment.kind === "local") this.createServer(environment).deleteData();
    this.sessions.delete(id);
    this.store.remove(id);
    this.emit();
    this.openActive();
  }

  activate(id: string) {
    this.find(id);
    this.store.activate(id);
    const { status, stoppedByUser } = this.session(id);
    if (status.state === "stopped" && !stoppedByUser) this.start(id);
    else this.emit();
  }

  /** Starts a local server or connects to a remote one, restarting it if it is running. */
  start(id: string, { install = false } = {}) {
    const environment = this.find(id);
    const session = this.session(id);
    if (session.status.state === "starting" || session.status.state === "stopping") return;
    session.cancel?.abort();
    const cancel = new AbortController();
    session.cancel = cancel;
    session.stoppedByUser = false;
    this.setStatus(id, { state: "starting" });
    session.operation = (async () => {
      try {
        if (environment.kind === "remote") {
          if ((await probeServer(environment.url)) === "unreachable")
            throw new DesktopError("unreachable", environment.url);
        } else {
          await this.stopServer(session);
          await this.startServer(environment, session, cancel.signal);
        }
        this.setStatus(id, { state: "running" });
        if (session.runner?.status.state === "preparing") this.prepareRunner(id, { install });
      } catch (error) {
        await this.stopServer(session);
        this.setStatus(
          id,
          cancel.signal.aborted
            ? { state: "stopped" }
            : { state: "failed", error: toAppError(error) },
        );
      }
    })();
  }

  async stop(id: string) {
    const environment = this.find(id);
    const session = this.session(id);
    session.stoppedByUser = true;
    session.cancel?.abort();
    await session.operation;
    if (environment.kind === "local") {
      this.setStatus(id, { state: "stopping" });
      session.operation = (async () => {
        try {
          await this.stopServer(session);
          this.setStatus(id, { state: "stopped" });
        } catch (error) {
          this.setStatus(id, { state: "failed", error: toAppError(error) });
        }
      })();
      await session.operation;
    } else this.setStatus(id, { state: "stopped" });
  }

  /** Makes the container runtime available to a running server, in the background. */
  prepareRunner(id: string, { install = false, update = false } = {}) {
    const session = this.session(id);
    const { runner, server, cancel } = session;
    if (!runner || !server || runner.operation) return;
    const setStatus = (status: RunnerStatus) => {
      if (session.runner !== runner) return;
      runner.status = status;
      this.emit();
    };
    runner.operation = runner.runtime
      .prepare({
        install,
        update,
        signal: cancel!.signal,
        report: (step, detail) => setStatus({ state: "preparing", step, detail }),
      })
      .then((connection) => {
        server.connect(connection);
        setStatus({ state: "ready" });
      })
      .catch((error: unknown) => setStatus({ state: "failed", error: toAppError(error) }))
      .finally(() => (runner.operation = undefined));
  }

  async shutdown() {
    await Promise.all([...this.sessions.keys()].map((id) => this.stop(id)));
  }

  environmentDir(id: string) {
    return join(this.options.dataDir, "environments", id);
  }

  private async startServer(environment: LocalEnvironment, session: Session, signal: AbortSignal) {
    const runtime = environment.runtime && new RunnerRuntime(environment.runtime, environment);
    const connection = await runtime?.connectIfReady().catch(() => undefined);
    signal.throwIfAborted();
    if (runtime)
      session.runner = {
        runtime,
        status: connection ? { state: "ready" } : { state: "preparing", step: "runtime" },
      };
    session.server = this.createServer(environment);
    await session.server.start(connection, signal);
  }

  private async stopServer(session: Session) {
    const { server, runner } = session;
    session.server = undefined;
    session.runner = undefined;
    await server?.stop();
    await runner?.runtime.removeRunners().catch((error: unknown) => {
      console.warn("Unable to remove a server's containers:", error);
    });
  }

  private createServer(environment: LocalEnvironment) {
    const { id } = environment;
    return new LocalServer({
      environment,
      programDir: this.options.programDir,
      dir: this.environmentDir(id),
      onPortChange: (port) => {
        environment.port = port;
        this.store.replace({ ...(this.find(id) as LocalEnvironment), port });
      },
      onFailure: (error) => {
        void this.stopServer(this.session(id));
        this.setStatus(id, { state: "failed", error: toAppError(error) });
      },
    });
  }

  private find(id: string) {
    const environment = this.store.find(id);
    if (!environment) throw new Error(`Unknown environment: ${id}`);
    return { ...environment };
  }

  private session(id: string) {
    let session = this.sessions.get(id);
    if (!session) this.sessions.set(id, (session = { status: { state: "stopped" } }));
    return session;
  }

  private setStatus(id: string, status: EnvironmentStatus) {
    this.session(id).status = status;
    this.emit();
  }

  private assertNewOrigin(origin: string) {
    if (this.store.environments.some((e) => originOf(e) === origin))
      throw new DesktopError("duplicate-server", origin);
  }

  private emit() {
    this.options.onChange(this.state);
  }
}

const newId = () => randomBytes(5).toString("hex");

const originOf = (environment: Environment) =>
  environment.kind === "remote" ? environment.url : localOrigin(environment.port);
