import type { StateTopic } from "@carmel-agent/shared";
import { createResourceLoader } from "./resource-loader.ts";
import { updateConnection } from "./update-connection.ts";

export type ResourceSnapshot<T> = { data?: T; error?: string };

type CacheEntry<T = unknown> = {
  key: string;
  snapshot: ResourceSnapshot<T>;
  listeners: Set<() => void>;
  loader?: ReturnType<typeof createResourceLoader<T>>;
  load?: (signal: AbortSignal) => Promise<T>;
  formatError?: (error: unknown) => string;
  unsubscribeTopics?: () => void;
  topicKey: string;
  topics: readonly StateTopic[];
  lastTouched: number;
};

const MAX_UNMOUNTED = 120;
const EMPTY: ResourceSnapshot<never> = {};
const entries = new Map<string, CacheEntry>();

updateConnection.observeInvalidations((topics) => {
  for (const [key, entry] of entries) {
    if (!entry.listeners.size && entry.topics.some((t) => topics.includes(t))) entries.delete(key);
  }
});

function getOrCreate<T>(key: string): CacheEntry<T> {
  let entry = entries.get(key) as CacheEntry<T> | undefined;
  if (!entry) {
    entry = {
      key,
      snapshot: EMPTY,
      listeners: new Set(),
      topicKey: "",
      topics: [],
      lastTouched: Date.now(),
    };
    entries.set(key, entry as CacheEntry);
  }
  entry.lastTouched = Date.now();
  return entry;
}

const notify = (entry: CacheEntry) => {
  for (const listener of entry.listeners) listener();
};

function pruneUnmounted() {
  if (entries.size <= MAX_UNMOUNTED) return;
  const idle = [...entries.values()]
    .filter((e) => !e.listeners.size)
    .sort((a, b) => a.lastTouched - b.lastTouched);
  for (const entry of idle.slice(0, entries.size - MAX_UNMOUNTED)) entries.delete(entry.key);
}

export const getResourceSnapshot = <T>(key: string): ResourceSnapshot<T> =>
  (entries.get(key)?.snapshot as ResourceSnapshot<T> | undefined) ?? EMPTY;

export function setResourceData<T>(key: string, updater: (current: T | undefined) => T) {
  const entry = getOrCreate<T>(key);
  entry.snapshot = { data: updater(entry.snapshot.data) };
  notify(entry as CacheEntry);
}

export const invalidateResource = (key: string) => entries.get(key)?.loader?.invalidate();

export function clearResourceCache() {
  for (const entry of entries.values()) {
    entry.unsubscribeTopics?.();
    entry.loader?.dispose();
  }
  entries.clear();
}

export function retainResource<T>(options: {
  key: string;
  load: (signal: AbortSignal) => Promise<T>;
  formatError: (error: unknown) => string;
  topicKey: string;
  onChange: () => void;
}) {
  const entry = getOrCreate<T>(options.key);
  entry.load = options.load;
  entry.formatError = options.formatError;
  entry.listeners.add(options.onChange);

  entry.loader ??= createResourceLoader<T>(
    (signal) => entry.load!(signal),
    (result) => {
      entry.snapshot =
        "error" in result
          ? {
              data: entry.snapshot.data,
              error: entry.formatError?.(result.error) ?? String(result.error),
            }
          : { data: result.data };
      entry.lastTouched = Date.now();
      notify(entry as CacheEntry);
    },
  );

  const topics = options.topicKey ? (options.topicKey.split(",") as StateTopic[]) : [];
  entry.topics = topics;
  if (entry.topicKey !== options.topicKey || !entry.unsubscribeTopics) {
    entry.unsubscribeTopics?.();
    entry.topicKey = options.topicKey;
    entry.unsubscribeTopics =
      topics.length && entry.listeners.size
        ? updateConnection.subscribe(topics, () => entry.loader?.invalidate())
        : undefined;
  }

  void entry.loader.refresh();
  const reconnect = () => {
    if (!document.hidden) void entry.loader?.refresh(true);
  };
  window.addEventListener("online", reconnect);
  document.addEventListener("visibilitychange", reconnect);

  return {
    refresh: () => entry.loader?.refresh(true) ?? Promise.resolve(undefined),
    release() {
      window.removeEventListener("online", reconnect);
      document.removeEventListener("visibilitychange", reconnect);
      entry.listeners.delete(options.onChange);
      if (!entry.listeners.size) {
        entry.unsubscribeTopics?.();
        entry.unsubscribeTopics = undefined;
        entry.topicKey = "";
        entry.loader?.dispose();
        entry.loader = undefined;
        entry.lastTouched = Date.now();
        pruneUnmounted();
      }
    },
  };
}
