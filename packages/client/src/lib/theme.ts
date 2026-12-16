import { useSyncExternalStore } from "react";

export type ThemePreference = "system" | "light" | "dark";

const STORAGE_KEY = "carmel-agent-theme";
const listeners = new Set<() => void>();
const isTheme = (v: unknown): v is ThemePreference =>
  v === "system" || v === "light" || v === "dark";

let current: ThemePreference = (() => {
  try {
    const stored = typeof window === "undefined" ? null : window.localStorage.getItem(STORAGE_KEY);
    return isTheme(stored) ? stored : "system";
  } catch {
    return "system";
  }
})();
let mediaQuery: MediaQueryList | undefined;

function ensureSystemListener() {
  if (mediaQuery || typeof window === "undefined" || !window.matchMedia) return;
  mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
  mediaQuery.addEventListener("change", () => {
    if (current !== "system") return;
    applyThemePreference();
    for (const listener of listeners) listener();
  });
}

const resolveTheme = () =>
  current !== "system"
    ? current
    : typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";

export function applyThemePreference() {
  if (typeof document === "undefined") return;
  ensureSystemListener();
  const resolved = resolveTheme();
  const root = document.documentElement;
  root.classList.toggle("dark", resolved === "dark");
  root.dataset.theme = resolved;
  root.dataset.themePreference = current;
  root.style.colorScheme = resolved;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  const bg = meta ? getComputedStyle(root).getPropertyValue("--bg1").trim() : "";
  if (meta && bg) meta.content = bg;
}

export function setThemePreference(next: ThemePreference) {
  current = next;
  try {
    if (typeof window !== "undefined") window.localStorage.setItem(STORAGE_KEY, next);
  } catch {}
  applyThemePreference();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  ensureSystemListener();
  return () => listeners.delete(listener);
}

export const useThemePreference = () =>
  useSyncExternalStore(
    subscribe,
    () => current,
    () => current,
  );

export const useResolvedTheme = () => useSyncExternalStore(subscribe, resolveTheme, resolveTheme);
