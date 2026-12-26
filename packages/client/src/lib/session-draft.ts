import { clientHost } from "./client-host.ts";

const memoryDrafts = new Map<string, unknown>();

export const draftStorageKey = (userId: string, ...parts: string[]) =>
  `carmel-draft:${[clientHost.storageScope, userId, ...parts]
    .filter((part) => part !== undefined)
    .map(encodeURIComponent)
    .join(":")}`;

export function readSessionDraft<T>(
  key: string | undefined,
  initial: T,
  valid: (value: unknown) => value is T,
): T {
  if (!key) return initial;
  const cached = memoryDrafts.get(key);
  if (valid(cached)) return cached;
  try {
    const stored: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? "null");
    return valid(stored) ? stored : initial;
  } catch {
    return initial;
  }
}

export function writeSessionDraft(key: string | undefined, value: unknown) {
  if (!key) return;
  memoryDrafts.set(key, value);
  try {
    window.sessionStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

export function clearSessionDraft(key: string | undefined) {
  if (!key) return;
  memoryDrafts.delete(key);
  try {
    window.sessionStorage.removeItem(key);
  } catch {}
}
