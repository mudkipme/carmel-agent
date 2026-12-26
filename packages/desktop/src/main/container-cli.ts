import { createHash } from "node:crypto";
import type { RuntimeId } from "../shared/types.ts";
import { run, runChecked, type RunOptions } from "./process.ts";

export type Mount = { source: string; target: string; readOnly?: boolean };

export type ContainerSpec = {
  name: string;
  image: string;
  command: string[];
  user: string;
  workingDir?: string;
  env: string[];
  labels: Record<string, string>;
  mounts: Mount[];
  tmpfs: string[];
  memoryMb?: number;
  cpus?: number;
  pidsLimit?: number;
  dropCapabilities?: boolean;
  readOnlyRoot?: boolean;
  noNetwork?: boolean;
  /** Run a small init as PID 1 so that orphaned processes are reaped. */
  init?: boolean;
  extraArgs?: string[];
};

export type ContainerInfo = {
  id: string;
  createdAt: number;
  running: boolean;
  labels: Record<string, string>;
};

/**
 * What differs between the command lines of the supported runtimes. Podman,
 * Docker, and wslc share Docker's verbs and inspect format.
 */
type Dialect = {
  container: string[];
  init: boolean;
  readOnlyRoot: boolean;
  noNewPrivileges: boolean;
  pidsLimit: (limit: number) => string[];
  wholeCpus: boolean;
  maxNameLength: number;
  listByLabel: (label: string) => string[];
  remove: string[];
};

const dockerDialect: Dialect = {
  container: ["container"],
  init: true,
  readOnlyRoot: true,
  noNewPrivileges: true,
  pidsLimit: (limit) => ["--pids-limit", String(limit)],
  wholeCpus: false,
  maxNameLength: 200,
  listByLabel: (label) => ["list", "-a", "-q", "--no-trunc", "--filter", `label=${label}`],
  remove: ["rm", "-f", "-v"],
};

const dialects: Record<RuntimeId, Dialect> = {
  podman: dockerDialect,
  docker: dockerDialect,
  "apple-container": {
    ...dockerDialect,
    container: [],
    noNewPrivileges: false,
    // Each container is its own VM, so the per-user limit covers only that container.
    pidsLimit: (limit) => ["--ulimit", `nproc=${limit}:${limit}`],
    wholeCpus: true,
    maxNameLength: 63,
    listByLabel: (label) => ["list", "-a", "-q", "--label", label],
    remove: ["delete", "--force"],
  },
  wslc: {
    ...dockerDialect,
    init: false,
    readOnlyRoot: false,
    noNewPrivileges: false,
    // There is no per-container limit, and `--ulimit nproc` counts the user's
    // processes in every container of the shared VM.
    pidsLimit: () => [],
  },
};

// Bash collects orphans it inherits as PID 1, and `wait` lets it react to TERM.
const reapingInit = ["bash", "-c", "trap exit TERM INT; while :; do sleep 86400 & wait $!; done"];

export class ContainerCli {
  readonly runtime: RuntimeId;
  readonly command: string;
  private readonly dialect: Dialect;

  constructor(runtime: RuntimeId, command: string) {
    this.runtime = runtime;
    this.command = command;
    this.dialect = dialects[runtime];
  }

  async hasImage(image: string) {
    return (await run(this.command, ["image", "inspect", image])).code === 0;
  }

  async pullImage(image: string, options: Pick<RunOptions, "onLine" | "signal"> = {}) {
    await runChecked(this.command, ["image", "pull", image], {
      timeoutMs: 60 * 60_000,
      ...options,
    });
  }

  createArgs(spec: ContainerSpec): string[] {
    const { dialect } = this;
    const command =
      spec.init && !dialect.init && spec.command[0] === "sleep" ? reapingInit : spec.command;
    return [
      ...dialect.container,
      "create",
      "--name",
      this.containerName(spec.name),
      "--user",
      spec.user,
      ...(spec.workingDir ? ["--workdir", spec.workingDir] : []),
      ...spec.env.flatMap((entry) => ["--env", entry]),
      ...Object.entries(spec.labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
      ...spec.mounts.flatMap((m) => ["-v", `${m.source}:${m.target}${m.readOnly ? ":ro" : ""}`]),
      ...spec.tmpfs.flatMap((path) => ["--tmpfs", path]),
      ...(spec.memoryMb ? ["--memory", `${spec.memoryMb}M`] : []),
      ...(spec.cpus
        ? ["--cpus", String(dialect.wholeCpus ? Math.ceil(spec.cpus) : spec.cpus)]
        : []),
      ...(spec.pidsLimit ? dialect.pidsLimit(spec.pidsLimit) : []),
      ...(spec.dropCapabilities ? ["--cap-drop", "ALL"] : []),
      ...(spec.dropCapabilities && dialect.noNewPrivileges
        ? ["--security-opt", "no-new-privileges"]
        : []),
      ...(spec.readOnlyRoot && dialect.readOnlyRoot ? ["--read-only"] : []),
      ...(spec.noNetwork ? ["--network", "none"] : []),
      ...(spec.init && dialect.init ? ["--init"] : []),
      ...(spec.extraArgs ?? []),
      "--entrypoint",
      command[0]!,
      spec.image,
      ...command.slice(1),
    ];
  }

  async create(spec: ContainerSpec) {
    const output = await runChecked(this.command, this.createArgs(spec), { timeoutMs: 120_000 });
    return output.trim().split(/\r?\n/).at(-1)!.trim();
  }

  async start(id: string) {
    await runChecked(this.command, [...this.dialect.container, "start", id], {
      timeoutMs: 120_000,
    });
  }

  async stop(id: string, seconds: number) {
    await run(this.command, [...this.dialect.container, "stop", "-t", String(seconds), id], {
      timeoutMs: (seconds + 30) * 1000,
    });
  }

  async remove(id: string) {
    const { code } = await run(this.command, [
      ...this.dialect.container,
      ...this.dialect.remove,
      id,
    ]);
    return code === 0 || !(await this.inspect(id));
  }

  async inspect(id: string): Promise<ContainerInfo | undefined> {
    const { code, stdout } = await run(this.command, [...this.dialect.container, "inspect", id]);
    if (code !== 0) return undefined;
    const parsed: unknown = JSON.parse(stdout);
    const record = Array.isArray(parsed) ? parsed[0] : parsed;
    return record ? parseContainer(record as InspectRecord) : undefined;
  }

  async list(label: string): Promise<ContainerInfo[]> {
    const output = await runChecked(this.command, [
      ...this.dialect.container,
      ...this.dialect.listByLabel(label),
    ]);
    const ids = output.split(/\s+/).filter(Boolean);
    const containers = await Promise.all(ids.map((id) => this.inspect(id)));
    return containers.filter((c): c is ContainerInfo => Boolean(c));
  }

  execArgs(id: string, command: string[], user?: string) {
    return [
      ...this.dialect.container,
      "exec",
      "-i",
      ...(user ? ["--user", user] : []),
      id,
      ...command,
    ];
  }

  private containerName(name: string) {
    const { maxNameLength } = this.dialect;
    if (name.length <= maxNameLength) return name;
    const digest = createHash("sha256").update(name).digest("hex").slice(0, 12);
    return `${name.slice(0, maxNameLength - digest.length - 1)}-${digest}`;
  }
}

type InspectRecord = {
  Id?: string;
  Created?: string;
  State?: { Running?: boolean };
  Labels?: Record<string, string>;
  Config?: { Labels?: Record<string, string> | null };
  id?: string;
  status?: { state?: string };
  configuration?: { labels?: Record<string, string>; creationDate?: string };
};

// Docker reports nanoseconds, which not every engine's Date.parse accepts.
const parseTime = (value = "") => Date.parse(value.replace(/(\.\d{3})\d+/, "$1")) || 0;

export function parseContainer(record: InspectRecord): ContainerInfo {
  if (record.configuration)
    return {
      id: record.id ?? "",
      createdAt: parseTime(record.configuration.creationDate),
      running: record.status?.state === "running",
      labels: record.configuration.labels ?? {},
    };
  return {
    id: record.Id ?? "",
    createdAt: parseTime(record.Created),
    running: record.State?.Running === true,
    labels: record.Config?.Labels ?? record.Labels ?? {},
  };
}
