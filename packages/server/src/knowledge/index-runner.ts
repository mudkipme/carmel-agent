import { mkdir, realpath, rm, stat } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import type { KnowledgeStatus, StateTopic } from "@carmel-agent/shared";
import { HttpError } from "../errors.ts";
import { dataDir } from "../paths.ts";
import { startWakeLoop, type WakeLoop } from "../wake-loop.ts";
import {
  callKnowledgeWorker,
  knowledgeLock,
  knowledgeWorkerSearchSchema,
  knowledgeWorkerStatusSchema,
  stopKnowledgeWorker,
  type KnowledgeWorkerPlan,
} from "./worker-client.ts";

export { knowledgeLock };

export const DEFAULT_EMBEDDING_MODEL =
  "hf:ggml-org/embeddinggemma-300M-GGUF/embeddinggemma-300M-Q8_0.gguf";
export const knowledgeEmbeddingModel = () =>
  process.env.CARMEL_KNOWLEDGE_EMBED_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL;

export async function knowledgeModelPlan() {
  const embeddingModel = knowledgeEmbeddingModel();
  const modelCacheDir = resolve(dataDir, "knowledge-models");
  await mkdir(modelCacheDir, { recursive: true });
  if (embeddingModel.startsWith("hf:")) return { embeddingModel, modelCacheDir };
  if (!isAbsolute(embeddingModel) || !embeddingModel.endsWith(".gguf"))
    throw new Error(
      "CARMEL_KNOWLEDGE_EMBED_MODEL must be an hf: URI or an absolute GGUF file path.",
    );
  const hostPath = await realpath(embeddingModel).catch(() => {
    throw new Error(
      "The GGUF file configured by CARMEL_KNOWLEDGE_EMBED_MODEL is unavailable to the server.",
    );
  });
  const info = await stat(hostPath);
  if (!info.isFile()) throw new Error("CARMEL_KNOWLEDGE_EMBED_MODEL must identify a GGUF file.");
  return {
    embeddingModel,
    modelCacheDir,
    model: {
      hostPath,
      containerPath: `/models/local/${basename(embeddingModel)}`,
      revision: `${info.size}:${info.mtimeMs}:${info.ctimeMs}`,
    },
  };
}

export const EMPTY_INDEX_STATUS: KnowledgeStatus = {
  state: "idle",
  lastUpdatedAt: null,
  documents: 0,
  needsEmbedding: 0,
  error: null,
  backend: null,
  devices: [],
};

export type WorkerCall = typeof callKnowledgeWorker;
export type WorkerStatus = ReturnType<typeof knowledgeWorkerStatusSchema.parse>;
export type WorkerSearchResponse = ReturnType<typeof knowledgeWorkerSearchSchema.parse>;

export async function prepareWorkerStateDirs(stateDir: string, mode?: number) {
  await Promise.all(
    ["notes", "home", "cache", "config"].map((name) =>
      mkdir(resolve(stateDir, name), { recursive: true, ...(mode ? { mode } : {}) }),
    ),
  );
}

export async function executeWorkerSearch(
  plan: KnowledgeWorkerPlan,
  request: {
    query: string;
    mode: "fast" | "semantic" | "deep";
    collections: string[];
    limit: number;
  },
  signal?: AbortSignal,
  worker: WorkerCall = callKnowledgeWorker,
): Promise<WorkerSearchResponse> {
  const payload = { op: "search", ...request };
  const raw =
    request.mode === "fast"
      ? await worker(plan, payload, signal)
      : await knowledgeLock("$gpu", () => worker(plan, payload, signal), signal);
  return knowledgeWorkerSearchSchema.parse(raw);
}

export async function runWorkerMaintenance(
  plan: KnowledgeWorkerPlan,
  options: { embed?: boolean; deep?: boolean; gpuPrepare?: boolean },
  callbacks: {
    onUpdated?: (status: WorkerStatus) => void;
    onStage?: (state: "updating" | "embedding") => void;
  },
  signal: AbortSignal,
  worker: WorkerCall = callKnowledgeWorker,
): Promise<WorkerStatus> {
  let status = knowledgeWorkerStatusSchema.parse(await worker(plan, { op: "update" }, signal));
  callbacks.onUpdated?.(status);
  if (options.deep) {
    callbacks.onStage?.("embedding");
    const runPrepare = () => worker(plan, { op: "prepare" }, signal);
    await (options.gpuPrepare ? knowledgeLock("$gpu", runPrepare) : runPrepare());
  }
  if (options.embed) {
    callbacks.onStage?.("embedding");
    status = knowledgeWorkerStatusSchema.parse(
      await knowledgeLock("$gpu", () => worker(plan, { op: "embed" }, signal)),
    );
  }
  return status;
}

export async function purgeWorkerIndex(key: string, dirPath: string, onPurged?: () => void) {
  await stopKnowledgeWorker(key);
  await rm(dirPath, { recursive: true, force: true });
  onPurged?.();
}

export function createIndexRunner(options: {
  alreadyRunningMessage: string;
  topics: readonly StateTopic[];
  sweepMs: number;
  debounceMs?: number;
  runOnStart?: boolean;
  label: string;
  tick: (helpers: {
    aborted: boolean;
    busy: boolean;
    retries: Map<string, number>;
  }) => Promise<number | undefined | void>;
  onStart?: () => void;
}) {
  const jobs = new Map<string, Promise<void>>();
  const retries = new Map<string, number>();
  let controller = new AbortController();
  let loop: WakeLoop | undefined;
  return {
    get signal() {
      return controller.signal;
    },
    enqueue(key: string, task: (signal: AbortSignal) => Promise<void>) {
      if (jobs.has(key)) throw new HttpError(options.alreadyRunningMessage, 409);
      const job = knowledgeLock(key, () => task(controller.signal));
      jobs.set(key, job);
      void job
        .finally(() => {
          jobs.delete(key);
          if (jobs.size === 0) loop?.wake();
        })
        .catch(() => {});
    },
    wait: async (key: string) => {
      await jobs.get(key);
    },
    tick: () => options.tick({ aborted: controller.signal.aborted, busy: jobs.size > 0, retries }),
    start() {
      if (loop) return;
      controller = new AbortController();
      options.onStart?.();
      loop = startWakeLoop({
        topics: options.topics,
        sweepMs: options.sweepMs,
        debounceMs: options.debounceMs,
        runOnStart: options.runOnStart,
        run: () => this.tick(),
        onError: (e) => console.error(`${options.label} failed`, e),
      });
    },
    async stop() {
      loop?.stop();
      loop = undefined;
      controller.abort();
      await Promise.allSettled(jobs.values());
    },
  };
}
