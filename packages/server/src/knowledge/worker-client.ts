import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import type { Duplex } from "node:stream";
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import type { KnowledgeSettings } from "@carmel-agent/shared";
import { dataDir } from "../paths.ts";
import {
  attachExecStdio,
  createContainer,
  createStreamDemuxer,
  imageExists,
  instanceLabel,
  isSandboxConfigured,
  listManagedContainers,
  removeContainer,
  sandboxUnavailableMessage,
  startContainer,
} from "../runtime/sandbox/runtime-client.ts";
import {
  resolveSandboxIdentity,
  type SandboxIdentity,
} from "../runtime/sandbox/runtime-identity.ts";

const queues = new Map<string, Promise<unknown>>();

export async function knowledgeLock<T>(
  key: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const current = (queues.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(() => {
      signal?.throwIfAborted();
      return operation();
    });
  queues.set(key, current);
  const result = current.finally(() => {
    if (queues.get(key) === current) queues.delete(key);
  });
  if (!signal) return result;
  return new Promise<T>((res, rej) => {
    const abort = () => rej(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    result.finally(() => signal.removeEventListener("abort", abort)).then(res, rej);
  });
}

export type KnowledgeWorkerPlan = {
  agentId: string;
  scopeKey?: string;
  stateDir: string;
  settings: KnowledgeSettings;
  embeddingModel: string;
  modelCacheDir: string;
  network: boolean;
  sources: Array<{ id: string; hostPath: string; description: string; ignorePatterns?: string[] }>;
  model?: { hostPath: string; containerPath: string; revision?: string };
};

export const knowledgeWorkerStatusSchema = z.object({
  documents: z.number().int().nonnegative(),
  needsEmbedding: z.number().int().nonnegative(),
  backend: z.string().nullable(),
  devices: z.array(z.string()),
});

export const knowledgeWorkerSearchSchema = knowledgeWorkerStatusSchema.extend({
  hits: z
    .array(
      z.object({
        sourceId: z.string(),
        path: z.string(),
        hash: z.string(),
        score: z.number(),
        match: z
          .object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() })
          .optional(),
      }),
    )
    .max(40),
});

const code = readFileSync(new URL("./worker.mjs", import.meta.url), "utf8");
const label = instanceLabel("carmel.knowledge");
const workers = new Map<string, { signature: string; client: WorkerClient; lastUsed: number }>();
let reaper: ReturnType<typeof setInterval> | undefined;
const MAX_RESPONSE = 512 * 1024;
export const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");
const positive = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const withoutDrive = (path: string) =>
  process.platform === "win32" ? path.replace(/^[A-Za-z]:/, "") : path;

function hostPath(path: string) {
  const rel = relative(dataDir, path);
  return process.env.CARMEL_HOST_DATA_DIR && !rel.startsWith("..") && !isAbsolute(rel)
    ? resolve(process.env.CARMEL_HOST_DATA_DIR, rel)
    : path;
}

export function knowledgeContainerSpec(plan: KnowledgeWorkerPlan, identity: SandboxIdentity) {
  const gpu = (process.env.CARMEL_KNOWLEDGE_GPU ?? process.env.CARMEL_BASH_GPU ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const backend = plan.settings.acceleration === "cpu" ? "false" : plan.settings.acceleration;
  const relabel = process.env.CARMEL_BASH_SELINUX_RELABEL !== "false" ? ",z" : "";
  const binds = [
    `${hostPath(plan.stateDir)}:/state:rw${relabel}`,
    `${hostPath(plan.modelCacheDir)}:/models/cache:${plan.network ? "rw" : "ro"}${relabel}`,
    ...plan.sources.map((s) => `${hostPath(s.hostPath)}:/sources/${s.id}:ro${relabel}`),
    ...(plan.model
      ? [`${hostPath(plan.model.hostPath)}:${plan.model.containerPath}:ro${relabel}`]
      : []),
  ];
  if (binds.some((b) => withoutDrive(b).split(":").length !== 3))
    throw new Error("Knowledge mount paths cannot contain colons.");
  return {
    Image:
      process.env.CARMEL_KNOWLEDGE_IMAGE ||
      process.env.CARMEL_BASH_IMAGE ||
      "ghcr.io/mudkipme/carmel-agent-runner:latest",
    User: identity.user,
    Entrypoint: [],
    Cmd: ["sleep", "infinity"],
    WorkingDir: "/state",
    Labels: {
      [label]: "1",
      "carmel.knowledge.agent": plan.agentId,
      "carmel.retrieval.scope": plan.scopeKey ?? plan.agentId,
    },
    Env: [
      "HOME=/state/home",
      "XDG_CACHE_HOME=/state/cache",
      "XDG_CONFIG_HOME=/state/config",
      `QMD_LLAMA_GPU=${backend}`,
      `NODE_LLAMA_CPP_GPU=${backend}`,
    ],
    HostConfig: {
      Init: true,
      UsernsMode: identity.usernsMode,
      Binds: binds,
      ReadonlyRootfs: true,
      Tmpfs: { "/tmp": "rw,nosuid,nodev,size=256m" },
      Memory: positive(process.env.CARMEL_KNOWLEDGE_MEMORY_MB, 4096) * 1024 * 1024,
      NanoCpus: positive(process.env.CARMEL_KNOWLEDGE_CPUS, 2) * 1e9,
      PidsLimit: 128,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
      ...(plan.network ? {} : { NetworkMode: "none" }),
      ...(gpu.length && backend !== "false"
        ? { DeviceRequests: [{ Driver: "cdi", DeviceIDs: gpu }] }
        : {}),
    },
  };
}

const WORKER_TIMEOUTS: Record<string, { env?: string; fallback: number }> = {
  update: { env: "CARMEL_KNOWLEDGE_UPDATE_TIMEOUT_MS", fallback: 15 * 60_000 },
  embed: { env: "CARMEL_KNOWLEDGE_EMBED_TIMEOUT_MS", fallback: 6 * 60 * 60_000 },
  prepare: { fallback: 15 * 60_000 },
};

export function knowledgeWorkerTimeoutMs(operation: unknown) {
  const cfg = typeof operation === "string" ? WORKER_TIMEOUTS[operation] : undefined;
  if (!cfg) return 60_000;
  const configured = cfg.env ? Number(process.env[cfg.env]) : NaN;
  return Number.isInteger(configured) && configured > 0 && configured <= 2_147_483_647
    ? configured
    : cfg.fallback;
}

export async function callKnowledgeWorker(
  plan: KnowledgeWorkerPlan,
  request: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const run = () => callWorker(plan, request, signal);
  return plan.network ? knowledgeLock("$model-downloads", run) : run();
}

async function callWorker(
  plan: KnowledgeWorkerPlan,
  request: Record<string, unknown>,
  signal?: AbortSignal,
) {
  if (!isSandboxConfigured())
    throw new Error(`Knowledge runner unavailable. ${sandboxUnavailableMessage()}`);
  signal?.throwIfAborted();
  const key = plan.scopeKey ?? plan.agentId;
  const signature = sha256(JSON.stringify(plan));
  let entry = workers.get(key);
  if (entry && (entry.signature !== signature || entry.client.closed)) {
    await stopKnowledgeWorker(key);
    entry = undefined;
  }
  if (!entry) {
    const spec = knowledgeContainerSpec(plan, await resolveSandboxIdentity());
    if (!(await imageExists(spec.Image)))
      throw new Error(
        `Knowledge runner image is unavailable: ${spec.Image}. Pull it before enabling knowledge.`,
      );
    const containerId = await createContainer(`carmel-knowledge-${randomUUID()}`, spec);
    try {
      await startContainer(containerId);
      const entrypoint = `import(${JSON.stringify(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`)}).catch(error => { console.error(error.message); process.exitCode = 1; })`;
      const { socket } = await attachExecStdio(
        containerId,
        { cmd: ["node", "-e", entrypoint], workingDir: "/state", env: [] },
        AbortSignal.timeout(30_000),
      );
      const client = new WorkerClient(containerId, socket);
      entry = { signature, client, lastUsed: Date.now() };
      workers.set(key, entry);
      const config = {
        collections: Object.fromEntries(
          plan.sources.map((s) => [
            s.id,
            {
              path: `/sources/${s.id}`,
              pattern: "**/*.md",
              ...(s.ignorePatterns?.length ? { ignore: s.ignorePatterns } : {}),
              context: { "": s.description },
            },
          ]),
        ),
        models: { embed: plan.model?.containerPath || plan.embeddingModel || undefined },
      };
      await client.request(
        {
          op: "init",
          config,
          generation: sha256(JSON.stringify({ config, model: plan.model })).slice(0, 24),
          acceleration: plan.settings.acceleration,
          allowDownloads: plan.network,
        },
        30_000,
        signal,
      );
      if (!reaper) {
        reaper = setInterval(() => {
          for (const [id, worker] of workers)
            if (!worker.client.busy && Date.now() - worker.lastUsed > 5 * 60_000)
              void stopKnowledgeWorker(id).catch((e) =>
                console.error("Knowledge runner cleanup failed", e),
              );
        }, 60_000);
        reaper.unref();
      }
    } catch (error) {
      entry?.client.close();
      if ((await removeContainer(containerId)) && workers.get(key) === entry) workers.delete(key);
      throw error;
    }
  }
  entry.lastUsed = Date.now();
  try {
    const timeout = knowledgeWorkerTimeoutMs(request.op);
    return await entry.client.request(
      request.op === "embed" ? { ...request, maxDurationMs: timeout } : request,
      timeout,
      signal,
    );
  } catch (error) {
    if (entry.client.closed) await stopKnowledgeWorker(key);
    throw error;
  } finally {
    entry.lastUsed = Date.now();
  }
}

export async function stopKnowledgeWorker(agentId: string) {
  const entry = workers.get(agentId);
  if (!entry) return;
  entry.client.close();
  if (!(await removeContainer(entry.client.containerId)))
    throw new Error("Unable to stop knowledge runner.");
  if (workers.get(agentId) === entry) workers.delete(agentId);
}

export async function shutdownKnowledgeWorkers() {
  if (reaper) clearInterval(reaper);
  reaper = undefined;
  await Promise.allSettled([...workers.keys()].map(stopKnowledgeWorker));
}

export async function reapKnowledgeWorkers() {
  if (!isSandboxConfigured()) return;
  for (const worker of await listManagedContainers(`${label}=1`))
    if (!(await removeContainer(worker.Id)))
      throw new Error("Unable to remove an old knowledge runner.");
}

const TIMEOUT_HINTS: Record<string, string> = {
  update:
    " Refresh index to resume. For larger sources, increase CARMEL_KNOWLEDGE_UPDATE_TIMEOUT_MS on the server.",
  embed:
    " Completed embeddings were retained. Retry Build embeddings to continue, or increase CARMEL_KNOWLEDGE_EMBED_TIMEOUT_MS on the server.",
};

export class WorkerClient {
  closed = false;
  get busy() {
    return Boolean(this.pending);
  }
  private pending?: {
    id: string;
    resolve: (result: unknown) => void;
    reject: (error: Error) => void;
  };
  private stderr = "";
  constructor(
    readonly containerId: string,
    private socket: Duplex,
  ) {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    const demux = createStreamDemuxer((stream, chunk) => {
      if (stream === 2) {
        this.stderr = (this.stderr + chunk.toString()).slice(-1500);
        return;
      }
      if (stream !== 1) return;
      buffer += decoder.write(chunk);
      if (Buffer.byteLength(buffer) > MAX_RESPONSE)
        throw new Error("Knowledge runner response exceeded its limit.");
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const msg = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (!this.pending || msg.id !== this.pending.id)
          throw new Error("Unexpected knowledge runner response.");
        const pending = this.takePending()!;
        if (typeof msg.error === "string") pending.reject(new Error(msg.error));
        else pending.resolve(msg.result);
      }
    }, MAX_RESPONSE);
    socket.on("data", (chunk) => {
      try {
        demux(chunk);
      } catch {
        this.close(new Error("Invalid knowledge runner response."));
      }
    });
    socket.on("error", () => this.close(new Error("Knowledge runner connection failed.")));
    socket.on("close", () => this.close(new Error(`Knowledge runner stopped. ${this.stderr}`)));
  }
  async request(payload: Record<string, unknown>, timeout: number, signal?: AbortSignal) {
    if (this.closed || this.pending) throw new Error("Knowledge runner is unavailable or busy.");
    signal?.throwIfAborted();
    const abort = () => this.close(new Error("Knowledge runner operation cancelled."));
    const op = String(payload.op ?? "operation");
    const timer = setTimeout(
      () =>
        this.close(
          new Error(
            `Knowledge runner ${op} timed out after ${Math.ceil(timeout / 1000)}s.${TIMEOUT_HINTS[op] ?? ""}`,
          ),
        ),
      timeout,
    );
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await new Promise<unknown>((res, rej) => {
        const id = randomUUID();
        this.pending = { id, resolve: res, reject: rej };
        this.socket.write(`${JSON.stringify({ ...payload, id })}\n`, (e) => {
          if (e) this.close(e);
        });
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }
  private takePending() {
    const pending = this.pending;
    this.pending = undefined;
    return pending;
  }
  close(error = new Error("Knowledge runner closed.")) {
    this.closed = true;
    this.takePending()?.reject(error);
    this.socket.destroy();
  }
}
