import { rmSync } from "node:fs";
import { posix, resolve } from "node:path";
import type { AgentMount } from "@carmel-agent/shared";
import { eq } from "drizzle-orm";
import { db } from "../../db/index.ts";
import { environments } from "../../db/schema.ts";
import { errorMessage } from "../../errors.ts";
import { knowledgeShellResources, type KnowledgeShellResources } from "../../knowledge/shell.ts";
import { agentFolderName, dataDir, ensureDir, resolveDataPath } from "../../paths.ts";
import {
  containerHome,
  containerWorkspace,
  prepareRunnerScript,
  runnerEnvironment,
} from "./environment.ts";
import {
  buildEnvironmentMounts,
  normalizeMountEntries,
  prepareNestedMountpoints,
  relativeInside,
} from "./mountpoints.ts";
import {
  attachExecStdio,
  bridgeMuxJsonLines,
  createContainer,
  execInContainer,
  imageExists,
  isContainerRunning,
  isSandboxConfigured,
  listManagedContainers,
  pullImage,
  removeContainer,
  sandboxUnavailableMessage,
  startContainer,
  type ExecSpec,
  type JsonLineChannel,
  type JsonLineHandlers,
  type ManagedContainer,
} from "./runtime-client.ts";
import { resolveSandboxIdentity, type SandboxIdentity } from "./runtime-identity.ts";

export { containerHome, containerWorkspace } from "./environment.ts";
export type EnvironmentRecord = typeof environments.$inferSelect;
export type AgentWorkspace = { hostPath: string; containerPath: string; mounted: boolean };
export type SandboxJsonLineHandlers = Omit<JsonLineHandlers, "onDispose"> & {
  signal?: AbortSignal;
  isCancelled?: () => boolean;
};

const managedLabel = "carmel.managed";
const environmentLabel = "carmel.environment";
const positiveNumber = (v: string | undefined, fallback: number, int = false) => {
  const n = int ? Number.parseInt(v ?? "", 10) : Number.parseFloat(v ?? "");
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const config = {
  image: process.env.CARMEL_BASH_IMAGE?.trim() || "ghcr.io/mudkipme/carmel-agent-runner:latest",
  memoryBytes: positiveNumber(process.env.CARMEL_BASH_MEMORY_MB, 512, true) * 1024 * 1024,
  nanoCpus: Math.round(positiveNumber(process.env.CARMEL_BASH_CPUS, 1) * 1e9),
  pidsLimit: positiveNumber(process.env.CARMEL_BASH_PIDS_LIMIT, 512, true),
  idleTtlMs: positiveNumber(process.env.CARMEL_BASH_IDLE_MINUTES, 15, true) * 60_000,
  gpuDevices: (process.env.CARMEL_BASH_GPU ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  selinuxRelabel: process.env.CARMEL_BASH_SELINUX_RELABEL !== "false",
};

type ContainerEntry = {
  containerId: string;
  lastUsedAt: number;
  signature: string;
  tmpPath: string;
};
const containers = new Map<string, ContainerEntry>();
const containerHolds = new Map<string, number>();
const pendingStarts = new Map<string, Promise<string>>();
const pendingStops = new Map<string, Promise<void>>();
let imageReady: Promise<void> | undefined;
let reaper: ReturnType<typeof setInterval> | undefined;

const clearTmp = (p: string) => rmSync(p, { recursive: true, force: true });
const hasRunner = (id: string) =>
  containers.has(id) || pendingStarts.has(id) || pendingStops.has(id);
export const resolveEnvironmentWorkspacePath = (e: EnvironmentRecord) =>
  resolveDataPath(`${e.storageDir}/workspace`);
export const resolveEnvironmentTmpDirPath = (e: EnvironmentRecord) =>
  resolveDataPath(`${e.storageDir}/tmp`);
export const resolveEnvironmentHomeDirPath = (e: EnvironmentRecord) =>
  resolveDataPath(`${e.storageDir}/home`);
export const isEnvironmentContainerHeld = (id: string) => (containerHolds.get(id) ?? 0) > 0;
export const holdEnvironmentContainer = (id: string) =>
  void containerHolds.set(id, (containerHolds.get(id) ?? 0) + 1);

export function releaseEnvironmentContainer(id: string) {
  const held = (containerHolds.get(id) ?? 0) - 1;
  if (held > 0) containerHolds.set(id, held);
  else containerHolds.delete(id);
  const entry = containers.get(id);
  if (entry && held <= 0) entry.lastUsedAt = Date.now();
}

export async function ensureEnvironmentContainer(environment: EnvironmentRecord): Promise<string> {
  if (!isSandboxConfigured()) throw new Error(sandboxUnavailableMessage());
  await pendingStops.get(environment.id);
  const [identity, knowledge] = await Promise.all([
    resolveSandboxIdentity(),
    knowledgeShellResources(),
  ]);
  const signature = containerSignature(environment, identity, knowledge);
  const existing = containers.get(environment.id);
  if (existing) {
    if (existing.signature === signature && (await isContainerRunning(existing.containerId))) {
      if (pendingStops.has(environment.id) || containers.get(environment.id) !== existing)
        return ensureEnvironmentContainer(environment);
      existing.lastUsedAt = Date.now();
      return existing.containerId;
    }
    await stopTrackedContainer(environment.id, existing);
  }
  const pending = pendingStarts.get(environment.id);
  if (pending) {
    await pending;
    return ensureEnvironmentContainer(environment);
  }
  const tmpPath = resolveEnvironmentTmpDirPath(environment);
  const starting = createEnvironmentContainer(environment, identity, knowledge)
    .then((containerId) => {
      containers.set(environment.id, { containerId, lastUsedAt: Date.now(), signature, tmpPath });
      if (!reaper) (reaper = setInterval(() => void reapIdleContainers(), 60_000)).unref?.();
      return containerId;
    })
    .finally(() => pendingStarts.delete(environment.id));
  pendingStarts.set(environment.id, starting);
  return starting;
}

export function containerSignature(
  env: EnvironmentRecord,
  identity?: SandboxIdentity,
  knowledge?: KnowledgeShellResources,
) {
  return JSON.stringify({
    binds: buildBinds(
      toHostPath(resolveEnvironmentWorkspacePath(env)),
      containerWorkspace,
      toHostPath(resolveEnvironmentTmpDirPath(env)),
      toHostPath(resolveEnvironmentHomeDirPath(env)),
      env.mounts,
    ),
    network: env.network,
    identity,
    knowledge,
  });
}

export async function openSandboxJsonLines(
  environment: EnvironmentRecord,
  spec: ExecSpec,
  handlers: SandboxJsonLineHandlers,
): Promise<JsonLineChannel> {
  const containerId = await ensureEnvironmentContainer(environment);
  handlers.signal?.throwIfAborted();
  if (handlers.isCancelled?.()) throw new Error("Sandbox stream was cancelled.");
  holdEnvironmentContainer(environment.id);
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      releaseEnvironmentContainer(environment.id);
    }
  };
  try {
    const { socket } = await attachExecStdio(containerId, spec, handlers.signal);
    if (handlers.signal?.aborted || handlers.isCancelled?.()) {
      socket.end();
      socket.destroy();
      release();
      throw new Error("Sandbox stream was cancelled.");
    }
    return bridgeMuxJsonLines(socket, { ...handlers, onDispose: release });
  } catch (error) {
    release();
    throw error;
  }
}

export async function killEnvironmentContainer(id: string) {
  await pendingStarts.get(id)?.catch(() => {});
  const entry = containers.get(id);
  if (entry) await stopTrackedContainer(id, entry);
}

function stopTrackedContainer(id: string, entry: ContainerEntry): Promise<void> {
  const pending = pendingStops.get(id);
  if (pending) return pending;
  const stopping = (async () => {
    if (!(await removeContainer(entry.containerId)))
      throw new Error(
        `Could not remove sandbox ${entry.containerId}; refusing to reuse its browser profile.`,
      );
    if (containers.get(id) === entry) {
      clearTmp(entry.tmpPath);
      containers.delete(id);
    }
  })().finally(() => pendingStops.delete(id));
  pendingStops.set(id, stopping);
  return stopping;
}

export async function discardEnvironmentContainer(env: EnvironmentRecord) {
  await killEnvironmentContainer(env.id);
  if (!hasRunner(env.id)) clearTmp(resolveEnvironmentTmpDirPath(env));
}

export function resolveAgentWorkspace(
  agent: { id: string; workingDir: string },
  env: EnvironmentRecord,
): AgentWorkspace {
  const mounted = agent.workingDir ? mountedFolder(env.mounts, agent.workingDir) : undefined;
  if (mounted) return { ...mounted, mounted: true };
  const folder = agentFolderName(agent.id);
  return {
    hostPath: resolve(resolveEnvironmentWorkspacePath(env), folder),
    containerPath: posix.join(containerWorkspace, folder),
    mounted: false,
  };
}

export function mountedFolder(mounts: AgentMount[], containerPath: string) {
  if (!posix.isAbsolute(containerPath)) return undefined;
  const target = posix.resolve(containerPath);
  for (const m of normalizeMountEntries(mounts)
    .map((x) => ({ source: resolve(x.source), target: posix.resolve(x.target) }))
    .sort((a, b) => b.target.length - a.target.length)) {
    const rel = relativeInside(m.target, target, "posix");
    if (rel !== undefined) return { hostPath: resolve(m.source, rel), containerPath: target };
  }
  return undefined;
}

export function toContainerWorkdir(env: EnvironmentRecord, cwd: string) {
  const mappings = buildEnvironmentMounts(
    resolveEnvironmentWorkspacePath(env),
    resolveEnvironmentTmpDirPath(env),
    resolveEnvironmentHomeDirPath(env),
    env.mounts,
  ).sort((a, b) => b.hostPath.length - a.hostPath.length);
  for (const { hostPath, containerPath } of mappings)
    if (relativeInside(hostPath, cwd) !== undefined)
      return containerWorkdir(hostPath, cwd, containerPath);
  return containerWorkspace;
}

export function containerWorkdir(workspaceRoot: string, cwd: string, mountPath: string) {
  const rel = relativeInside(workspaceRoot, cwd);
  return rel ? posix.join(mountPath, rel.split(/[\\/]/).join("/")) : mountPath;
}

export function buildBinds(
  ws: string,
  mountPath: string,
  tmp: string,
  home: string,
  mounts: AgentMount[],
) {
  const z = config.selinuxRelabel ? ",z" : "";
  return [
    `${ws}:${mountPath}:rw${z}`,
    `${tmp}:/tmp:rw${z}`,
    `${home}:${containerHome}:rw${z}`,
    ...normalizeMountEntries(mounts).map(
      ({ source, target, readOnly }) => `${source}:${target}:${readOnly ? "ro" : "rw"}${z}`,
    ),
  ];
}

export async function reapManagedContainers() {
  if (!isSandboxConfigured()) return;
  const stale = await listManagedContainers(`${managedLabel}=1`);
  await removeUntrackedRunners(stale, stale);
  for (const env of db.select().from(environments).all())
    if (!hasRunner(env.id)) clearTmp(resolveEnvironmentTmpDirPath(env));
}

async function removeUntrackedRunners(managed: ManagedContainer[], stale: ManagedContainer[]) {
  const removed = new Set<string>();
  const results = await Promise.allSettled(
    stale.map(async (c) => {
      if (!(await removeContainer(c.Id)))
        throw new Error(`Could not remove sandbox ${c.Id}; refusing to reuse its browser profile.`);
      removed.add(c.Id);
    }),
  );
  for (const envId of new Set(
    stale.map((c) => c.Labels?.[environmentLabel]).filter((id): id is string => Boolean(id)),
  )) {
    if (
      hasRunner(envId) ||
      managed.some((c) => c.Labels?.[environmentLabel] === envId && !removed.has(c.Id))
    )
      continue;
    const env = db.select().from(environments).where(eq(environments.id, envId)).get();
    if (env) clearTmp(resolveEnvironmentTmpDirPath(env));
  }
  const failed = results.find((r) => r.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}

export async function shutdownContainerManager() {
  if (reaper) clearInterval(reaper);
  reaper = undefined;
  await Promise.all([...containers].map(([id, entry]) => stopTrackedContainer(id, entry)));
}

async function createEnvironmentContainer(
  env: EnvironmentRecord,
  identity: SandboxIdentity,
  knowledge: KnowledgeShellResources,
) {
  await (imageReady ??= (async () => {
    if (await imageExists(config.image)) return;
    if (config.image.startsWith("localhost/"))
      throw new Error(
        `The bash sandbox image "${config.image}" is not built. Build it with ` +
          `\`podman build -f Dockerfile.runner -t carmel-agent-runner:latest .\` or set CARMEL_BASH_IMAGE to a pullable image.`,
      );
    await pullImage(config.image);
  })().catch((e) => {
    imageReady = undefined;
    throw e;
  }));

  const workspacePath = resolveEnvironmentWorkspacePath(env);
  const tmpPath = resolveEnvironmentTmpDirPath(env);
  const homePath = resolveEnvironmentHomeDirPath(env);
  ensureDir(workspacePath);
  ensureDir(tmpPath);
  ensureDir(homePath);

  const normalizedMounts = normalizeMountEntries(env.mounts);
  const knowledgeMounts = knowledge.mounts.map((m) => ({ ...m, source: toHostPath(m.source) }));
  for (const mount of normalizedMounts) {
    const target = resolve(mount.target);
    if (
      knowledgeMounts.some(
        (s) =>
          relativeInside(target, s.target, "posix") !== undefined ||
          relativeInside(s.target, target, "posix") !== undefined,
      )
    )
      throw new Error(`Environment mount overlaps the shared qmd model mount: ${target}`);
  }
  prepareNestedMountpoints([
    { source: workspacePath, target: containerWorkspace },
    { source: tmpPath, target: "/tmp" },
    { source: homePath, target: containerHome },
    ...normalizedMounts.map((m) => ({
      source: toServerPath(m.source),
      target: m.target,
      readOnly: m.readOnly,
    })),
    ...knowledge.mounts,
  ]);

  const containerId = await createContainer(
    `carmel-bash-${env.id.replace(/[^a-zA-Z0-9_.-]/g, "_")}-${Date.now().toString(36)}`,
    {
      Image: config.image,
      User: identity.user,
      Entrypoint: [],
      Cmd: ["sleep", "infinity"],
      WorkingDir: containerWorkspace,
      Labels: { [managedLabel]: "1", [environmentLabel]: env.id },
      Env: Object.entries({ ...runnerEnvironment, ...knowledge.env }).map(([k, v]) => `${k}=${v}`),
      HostConfig: {
        Init: true,
        UsernsMode: identity.usernsMode,
        Binds: buildBinds(
          toHostPath(workspacePath),
          containerWorkspace,
          toHostPath(tmpPath),
          toHostPath(homePath),
          [...env.mounts, ...knowledgeMounts],
        ),
        Memory: config.memoryBytes,
        NanoCpus: config.nanoCpus,
        PidsLimit: config.pidsLimit,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges"],
        ...(env.network ? {} : { NetworkMode: "none" }),
        ...(config.gpuDevices.length
          ? { DeviceRequests: [{ Driver: "cdi", DeviceIDs: config.gpuDevices }] }
          : {}),
      },
    },
  );
  try {
    await startContainer(containerId);
    let setupError = "";
    const init = await execInContainer(
      containerId,
      {
        cmd: [
          "node",
          "-e",
          prepareRunnerScript,
          String(identity.uid),
          String(identity.gid),
          containerWorkspace,
        ],
        workingDir: containerWorkspace,
        env: [],
      },
      {
        onStdout: () => {},
        onStderr: (c) => void (setupError = (setupError + c.toString()).slice(-4000)),
        signal: AbortSignal.timeout(60000),
      },
    );
    if (init.exitCode !== 0)
      throw new Error(
        `Unable to initialize the non-root sandbox: ${setupError || "check runner image, host ownership, and UID/GID configuration"}`,
      );
    return containerId;
  } catch (error) {
    if (await removeContainer(containerId)) clearTmp(tmpPath);
    throw error;
  }
}

async function reapIdleContainers() {
  const cutoff = Date.now() - config.idleTtlMs;
  await Promise.all(
    [...containers]
      .filter(([id, entry]) => !containerHolds.has(id) && entry.lastUsedAt <= cutoff)
      .map(([id, entry]) =>
        stopTrackedContainer(id, entry).catch((e) =>
          console.warn("Failed to reap sandbox container:", errorMessage(e)),
        ),
      ),
  );
  try {
    const managed = await listManagedContainers(`${managedLabel}=1`);
    const tracked = new Set([...containers.values()].map((e) => e.containerId));
    const untracked = managed.filter(
      (c) => !tracked.has(c.Id) && c.Created < (Date.now() - config.idleTtlMs) / 1000,
    );
    if (untracked.length) await removeUntrackedRunners(managed, untracked);
  } catch (error) {
    console.warn("Failed to reap untracked sandbox containers:", errorMessage(error));
  }
}

const toHostPath = (p: string) => {
  const dir = process.env.CARMEL_HOST_DATA_DIR?.trim();
  const rel = dir ? relativeInside(dataDir, p) : undefined;
  return rel === undefined ? p : posix.join(dir!.replace(/\/+$/, ""), rel.split(/[\\/]/).join("/"));
};
const toServerPath = (p: string) => {
  const dir = process.env.CARMEL_HOST_DATA_DIR?.trim();
  const rel = dir ? relativeInside(dir, p) : undefined;
  return rel === undefined ? p : resolve(dataDir, rel);
};
