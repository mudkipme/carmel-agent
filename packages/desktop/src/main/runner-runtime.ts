import type { LocalEnvironment, RuntimeId } from "../shared/types.ts";
import { ContainerCli } from "./container-cli.ts";
import { runnerImage } from "./local-server.ts";
import type { RuntimeConnection } from "./runtime-connection.ts";
import { getRuntime, prepareRuntime, runtimeCommand, type Runtime } from "./runtimes.ts";

export type RunnerReport = (step: "runtime" | "image", detail?: string) => void;

/** The container runtime behind a local server's runners. */
export class RunnerRuntime {
  private readonly runtime: Runtime;
  private readonly environment: LocalEnvironment;
  private cli?: ContainerCli;

  constructor(id: RuntimeId, environment: LocalEnvironment) {
    this.runtime = getRuntime(id);
    this.environment = environment;
  }

  /** Connects only if nothing has to be started or downloaded first. */
  async connectIfReady(): Promise<RuntimeConnection | undefined> {
    if ((await this.runtime.detect()).state !== "ready") return undefined;
    const cli = new ContainerCli(this.runtime.id, runtimeCommand(this.runtime));
    if (!(await cli.hasImage(runnerImage(this.environment)))) return undefined;
    return this.connect(cli);
  }

  async prepare({
    install,
    update,
    report,
    signal,
  }: {
    install: boolean;
    update: boolean;
    report: RunnerReport;
    signal: AbortSignal;
  }): Promise<RuntimeConnection> {
    report("runtime");
    const cli = await prepareRuntime(this.runtime, {
      install,
      report: (detail) => report("runtime", detail),
    });
    signal.throwIfAborted();
    const image = runnerImage(this.environment);
    if (!image.startsWith("localhost/") && (update || !(await cli.hasImage(image)))) {
      report("image", image);
      await cli.pullImage(image, { signal, onLine: (line) => report("image", line) });
    }
    signal.throwIfAborted();
    return this.connect(cli);
  }

  /** Removes what a server that did not shut down properly left behind. */
  async removeRunners() {
    if (!this.cli) return;
    for (const label of ["carmel.managed", "carmel.knowledge"])
      for (const { id } of await this.cli.list(`${label}.${this.environment.id}=1`))
        await this.cli.remove(id);
  }

  private async connect(cli: ContainerCli): Promise<RuntimeConnection> {
    if (!this.cli) {
      this.cli = cli;
      await this.removeRunners();
    }
    // Runtimes in a virtual machine are used through their command line.
    return this.runtime.socketPath
      ? { socket: this.runtime.socketPath }
      : { runtime: cli.runtime, command: cli.command };
  }
}
