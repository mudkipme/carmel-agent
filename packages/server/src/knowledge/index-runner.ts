import type { KnowledgeStatus, StateTopic } from "@carmel-agent/shared";
import { HttpError } from "../errors.ts";
import { startWakeLoop, type WakeLoop } from "../wake-loop.ts";

export const EMPTY_INDEX_STATUS: KnowledgeStatus = {
  state: "idle",
  lastUpdatedAt: null,
  documents: 0,
  needsEmbedding: 0,
  error: null,
};

/** Runs at most one indexing job per key, and different keys side by side. */
export function createIndexRunner(options: {
  alreadyRunningMessage: string;
  topics: readonly StateTopic[];
  sweepMs: number;
  debounceMs?: number;
  runOnStart?: boolean;
  label: string;
  tick: () => number | undefined | void;
  onStart?: () => void | Promise<void>;
}) {
  const jobs = new Map<string, { done: Promise<void>; controller: AbortController }>();
  let loop: WakeLoop | undefined;
  return {
    isRunning: (key: string) => jobs.has(key),
    enqueue(key: string, task: (signal: AbortSignal) => Promise<void>) {
      if (jobs.has(key)) throw new HttpError(options.alreadyRunningMessage, 409);
      const controller = new AbortController();
      const done = task(controller.signal)
        .catch((error: unknown) => {
          if (!controller.signal.aborted) console.error(`${options.label} failed`, error);
        })
        .finally(() => {
          jobs.delete(key);
          loop?.wake();
        });
      jobs.set(key, { done, controller });
    },
    /** Stops the key's job. Finished work is kept, and the next job continues from there. */
    async cancel(key: string) {
      const job = jobs.get(key);
      job?.controller.abort();
      await job?.done;
    },
    wait: async (key: string) => {
      await jobs.get(key)?.done;
    },
    tick: options.tick,
    async start() {
      if (loop) return;
      await options.onStart?.();
      loop = startWakeLoop({
        topics: options.topics,
        sweepMs: options.sweepMs,
        debounceMs: options.debounceMs,
        runOnStart: options.runOnStart,
        run: options.tick,
        onError: (e) => console.error(`${options.label} failed`, e),
      });
    },
    async stop() {
      loop?.stop();
      loop = undefined;
      for (const { controller } of jobs.values()) controller.abort();
      await Promise.all([...jobs.values()].map(({ done }) => done));
    },
  };
}
